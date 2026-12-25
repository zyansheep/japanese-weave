"""Post-hoc chat weaving for chat clients such as Z3 Code (POST /v1/weave).

Runs outside the working model so replies stay clean English in provider transcripts while desktop, web and mobile
render leveled Japanese markup (<abbr data-on data-p> and <span data-jw data-on data-p>).

Two phases:
  - fast: code-only sure inline word swaps (chatweave.mjs + fit_verbs + offers + check_reply.finish), <50 ms, no LLM.
  - full: sidecar LLM settles unsure swaps and writes short <ja> twins within the reader's grammar and length limits,
    then check_reply.finish validates, mends, assigns thresholds/propensities, and writes the leveled markup.

Sidecar backend priority: Anthropic API key (anthropic_key / ANTHROPIC_API_KEY), Gemini API key (gemini_key /
GEMINI_API_KEY), then the local `claude -p --model haiku` CLI (with JAPANESE_WEAVE_OFF=1 and no session persistence).
When no backend is available or a call fails, full falls back cleanly to the validated sure-swap output.

Results are cached in weave-cache.sqlite (keyed by sha256 of the source text) with in-flight deduplication, and newly
woven full replies record exposure, reading counts and sentence records directly on the collector. Python 3.9+ stdlib.
"""
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

import chatweave
import check_reply
import fwlib
import grammar
import hub
import intensity
import knowledge
import reading
import threads
import twins

CACHE_DB = 'weave-cache.sqlite'
CACHE_MAX = 5000
MAX_TEXT = 100_000
MAX_LLM_CHARS = 12_000
MIN_LLM_WORDS = 12
LLM_TIMEOUT = 45
ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages'
ANTHROPIC_VERSION = '2023-06-01'
ANTHROPIC_MODEL = 'claude-haiku-5-5'
GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/'
GEMINI_MODEL = 'gemini-3.8-flash'
CLAUDE_CLI_MODEL = 'haiku'

ALREADY_WOVEN = re.compile(r'<abbr\b|\sdata-(?:on|jw)=', re.I)
FENCE_LINE = re.compile(r'^([ \t]*)(`{3,}|~{3,})(.*)$')
MATH_BLOCK_LINE = re.compile(r'^[ \t]*\$\$[ \t]*$')
CODE_TOKEN = re.compile(r'\[\[JW_CODE_(\d+)\]\]')
PROSE_WORD = re.compile(r"[A-Za-z][A-Za-z'-]*")

SIDECAR_SYSTEM = (
    'You edit an English chat reply that has already been pre-woven with candidate Japanese word swaps for a passive '
    'Japanese learner. Your input starts with a "jw-weave:" header line, a "-----" separator line, and the draft.\n\n'
    'Output ONLY the edited reply text (nothing before or after it, no header, no "-----", no outer code fences).\n\n'
    'Rules:\n'
    '1. Keep the English prose, facts, tone, markdown structure, lists, headings, links, inline code, paths, and every '
    '[[JW_CODE_N]] placeholder exact and verbatim. Never drop, reorder, or alter any [[JW_CODE_N]] placeholder.\n'
    '2. For each {{English\u2192TAG}} marker (where code was unsure of the sense): keep TAG if its meaning fits roughly in '
    'context; otherwise replace the whole marker with {{English}}.\n'
    '3. Keep sure <abbr ...>...</abbr> swaps unless a swap clearly changes the sentence into the wrong sense; if wrong, '
    'replace it with {{original English}}.\n'
    '4. Where the jw-weave header asks for twins, append <ja>...</ja> immediately after suitable English sentences on '
    'the same line, following the header character limit and allowed grammar patterns (plus at most one learning '
    'pattern). Wrap each content word inside <ja>...</ja> in <abbr title="reading · meaning">WORD</abbr> (kana-only '
    'words: just the meaning), leave structural particles and polite copula bare, and end each Japanese sentence with '
    'a bare closing sentence mark. Say the whole English sentence (technical nouns may stay English); do not '
    'summarize. Never add a twin inside a markdown table, task list, link, or open formatting span.\n'
    '5. If the reply is about health, medication, legal, financial, safety, emergency, or driving advice, remove all '
    'Japanese swaps (restore plain English) and write no twins.'
)

_LOCK = threading.Lock()
_INFLIGHT = {}  # (home_str, key, mode) -> {'event': Event, 'result': dict|None, 'error': Exception|None}


# ---- code & display-math masking ----

def mask_code(text):
    """Replaces fenced code blocks and display math blocks ($$...$$) with [[JW_CODE_N]] placeholders."""
    lines = str(text).split('\n')
    out, blocks = [], []
    buf = None
    closer = None  # ('fence', char, length) or ('math', None, 0)
    for line in lines:
        if buf is not None:
            buf.append(line)
            if closer[0] == 'fence':
                stripped = line.strip()
                if stripped and stripped == closer[1] * len(stripped) and len(stripped) >= closer[2]:
                    out.append(f'[[JW_CODE_{len(blocks)}]]')
                    blocks.append('\n'.join(buf))
                    buf = closer = None
            elif MATH_BLOCK_LINE.match(line):
                out.append(f'[[JW_CODE_{len(blocks)}]]')
                blocks.append('\n'.join(buf))
                buf = closer = None
            continue
        fence = FENCE_LINE.match(line)
        if fence and not (fence.group(2)[0] == '`' and '`' in fence.group(3)):
            buf = [line]
            closer = ('fence', fence.group(2)[0], len(fence.group(2)))
            continue
        if MATH_BLOCK_LINE.match(line):
            buf = [line]
            closer = ('math', None, 0)
            continue
        out.append(line)
    if buf is not None:
        out.append(f'[[JW_CODE_{len(blocks)}]]')
        blocks.append('\n'.join(buf))
    return '\n'.join(out), blocks


def unmask_code(text, blocks):
    """Restores every [[JW_CODE_N]] placeholder verbatim, or returns None if any placeholder was lost or duplicated."""
    if not blocks:
        return text
    found = [int(m.group(1)) for m in CODE_TOKEN.finditer(text)]
    if sorted(found) != list(range(len(blocks))):
        return None
    return CODE_TOKEN.sub(lambda m: blocks[int(m.group(1))], text)


def _strip_wrapper(raw):
    """Strips an accidental header/separator or outer fence if a sidecar model includes one."""
    text = str(raw or '').strip()
    if text.startswith('jw-weave:') and '\n-----\n' in text:
        text = text.split('\n-----\n', 1)[1].strip()
    if text.startswith('```') and text.endswith('```'):
        first_nl = text.find('\n')
        if first_nl != -1 and not CODE_TOKEN.search(text[:first_nl]):
            inner = text[first_nl + 1:-3].strip('\n')
            if inner:
                text = inner
    return text


def _prose_count(text):
    return len(PROSE_WORD.findall(fwlib.strip_code(text)))


def _prose_preserved(original_masked, final_masked):
    """True when the English-only view of the final markup stays close in word count to the original draft."""
    orig = _prose_count(original_masked)
    if orig < 5:
        return True
    rendered = twins.render(final_masked, intensity.OFF)
    got = _prose_count(rendered)
    return 0.75 * orig <= got <= 1.30 * orig


# ---- cache ----

def _cache_path():
    return fwlib.home() / CACHE_DB


def _cache_connect():
    path = _cache_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=5)
    conn.execute(
        'CREATE TABLE IF NOT EXISTS weaves ('
        'key TEXT PRIMARY KEY, '
        'phase TEXT NOT NULL, '
        'woven INTEGER NOT NULL, '
        'model TEXT, '
        'text TEXT NOT NULL, '
        'updated_at INTEGER NOT NULL)'
    )
    return conn


def cache_get(key, mode='full'):
    """Cached result for key satisfying mode ('fast' accepts 'sure' or 'full'; 'full' requires 'full'), or None."""
    if not _cache_path().exists():
        return None
    try:
        with contextlib.closing(_cache_connect()) as conn:
            row = conn.execute('SELECT phase, woven, model, text FROM weaves WHERE key = ?', (key,)).fetchone()
        if not row:
            return None
        phase, woven, model, text = row
        if mode == 'full' and phase != 'full':
            return None
        return {'text': text, 'woven': bool(woven), 'phase': phase, 'model': model, 'cached': True}
    except sqlite3.Error:
        return None


def cache_put(key, result):
    """Stores a woven result and prunes oldest entries past CACHE_MAX."""
    try:
        now = int(time.time() * 1000)
        with contextlib.closing(_cache_connect()) as conn:
            with conn:
                existing = conn.execute('SELECT phase FROM weaves WHERE key = ?', (key,)).fetchone()
                if existing and existing[0] == 'full' and result['phase'] != 'full':
                    return
                conn.execute(
                    'INSERT INTO weaves(key, phase, woven, model, text, updated_at) VALUES (?, ?, ?, ?, ?, ?) '
                    'ON CONFLICT(key) DO UPDATE SET phase=excluded.phase, woven=excluded.woven, '
                    'model=excluded.model, text=excluded.text, updated_at=excluded.updated_at',
                    (key, result['phase'], int(bool(result['woven'])), result.get('model'), result['text'], now),
                )
                count = conn.execute('SELECT COUNT(*) FROM weaves').fetchone()[0]
                if count > CACHE_MAX:
                    conn.execute(
                        'DELETE FROM weaves WHERE key IN ('
                        'SELECT key FROM weaves ORDER BY updated_at ASC LIMIT ?)',
                        (count - CACHE_MAX,),
                    )
    except sqlite3.Error:
        pass


# ---- sidecar LLM backends ----

def _read_key(filename, env_name):
    path = fwlib.home() / filename
    try:
        if path.exists():
            val = path.read_text(encoding='utf-8').strip()
            if val:
                return val
    except OSError:
        pass
    val = (os.environ.get(env_name) or '').strip()
    return val or None


def _call_anthropic(api_key, system, user, timeout=LLM_TIMEOUT):
    override = (os.environ.get('JAPANESE_WEAVE_MODEL') or '').strip()
    model = override if override.startswith('claude-') else ANTHROPIC_MODEL
    payload = {
        'model': model,
        'max_tokens': 8192,
        'system': [{'type': 'text', 'text': system, 'cache_control': {'type': 'ephemeral'}}],
        'messages': [{'role': 'user', 'content': user}],
        'thinking': {'type': 'adaptive'},
        'output_config': {'effort': 'low'},
    }
    req = urllib.request.Request(
        ANTHROPIC_URL,
        data=json.dumps(payload, ensure_ascii=False).encode('utf-8'),
        headers={
            'Content-Type': 'application/json',
            'x-api-key': api_key,
            'anthropic-version': ANTHROPIC_VERSION,
        },
        method='POST',
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode('utf-8'))
    if data.get('stop_reason') in ('refusal', 'max_tokens'):
        raise RuntimeError(f'anthropic stop_reason={data.get("stop_reason")}')
    text = ''.join(b.get('text', '') for b in data.get('content') or () if b.get('type') == 'text')
    return text, model


def _call_gemini(api_key, system, user, timeout=LLM_TIMEOUT):
    override = (os.environ.get('JAPANESE_WEAVE_MODEL') or '').strip()
    model = override if override.startswith('gemini-') else GEMINI_MODEL
    payload = {
        'systemInstruction': {'parts': [{'text': system}]},
        'contents': [{'role': 'user', 'parts': [{'text': user}]}],
        'generationConfig': {'thinkingConfig': {'thinkingLevel': 'low'}},
    }
    req = urllib.request.Request(
        f'{GEMINI_BASE}{model}:generateContent',
        data=json.dumps(payload, ensure_ascii=False).encode('utf-8'),
        headers={'Content-Type': 'application/json', 'x-goog-api-key': api_key},
        method='POST',
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode('utf-8'))
    parts = ((data.get('candidates') or [{}])[0].get('content') or {}).get('parts') or ()
    text = ''.join(p.get('text', '') for p in parts if not p.get('thought'))
    return text, model


def _find_claude_cli():
    if os.environ.get('JAPANESE_WEAVE_CLI') == '0':
        return None
    found = shutil.which('claude')
    if found:
        return found
    local = Path.home() / '.local' / 'bin' / 'claude'
    if local.is_file() and os.access(local, os.X_OK):
        return str(local)
    return None


def _call_claude_cli(binary, system, user, timeout=LLM_TIMEOUT):
    model = (os.environ.get('JAPANESE_WEAVE_CLI_MODEL') or CLAUDE_CLI_MODEL).strip() or CLAUDE_CLI_MODEL
    env = dict(os.environ, JAPANESE_WEAVE_OFF='1')
    env.pop('JAPANESE_WEAVE_FORCE', None)
    run = subprocess.run(
        [binary, '-p', '--model', model, '--no-session-persistence', '--setting-sources', '',
         '--tools', '', '--system-prompt', system],
        input=user, capture_output=True, text=True, timeout=timeout, env=env,
    )
    if run.returncode != 0 or not run.stdout.strip():
        raise RuntimeError(f'claude cli exited {run.returncode}')
    return run.stdout, f'claude-cli:{model}'


def call_sidecar(system, user, timeout=LLM_TIMEOUT):
    """Tries Anthropic API, Gemini API, then local claude CLI; returns (text, model) or (None, None)."""
    attempts = []
    ak = _read_key('anthropic_key', 'ANTHROPIC_API_KEY')
    if ak:
        attempts.append(('anthropic', lambda: _call_anthropic(ak, system, user, timeout=timeout)))
    gk = _read_key('gemini_key', 'GEMINI_API_KEY')
    if gk:
        attempts.append(('gemini', lambda: _call_gemini(gk, system, user, timeout=timeout)))
    cli = _find_claude_cli()
    if cli:
        attempts.append(('claude-cli', lambda: _call_claude_cli(cli, system, user, timeout=timeout)))
    for name, fn in attempts:
        try:
            text, model = fn()
            if text and text.strip():
                return text, model
        except Exception as error:
            print(f'postweave {name} failed: {error.__class__.__name__}', file=sys.stderr, flush=True)
    return None, None


# ---- recording exposure & sentence records ----

def record_woven(final, state, level, sentences_level, db=None):
    """Records exposure, reading counts, and sentence records for a post-hoc woven reply directly on the collector."""
    try:
        day = fwlib.today()
        plans = twins.plans_now()
        shown = twins.view(final, (level, sentences_level), plans) if twins.has_levels(final) else final
        prose = fwlib.norm(fwlib.CODE.sub(' ', shown))
        words = state.get('words') or []
        used = []
        for w in words:
            forms = fwlib.forms(w['ja'], w.get('kana', ''))
            if any(f in prose for f in forms) and fwlib.pattern(w['ja'], w.get('kana', '')).search(prose):
                used.append(w['ja'])
        entries = {}
        try:
            entries = reading.Tally().count(shown, used)
        except Exception:
            entries = {}
        if used or entries:
            reply = {'d': hashlib.sha1(final.encode('utf-8')).hexdigest()[:16], 'day': day, 'words': used}
            if entries:
                reply['entries'] = entries
            hub.run(hub.stamp({'kind': 'exposure', 'replies': [reply]}), db)
        rec = grammar.record_levels(final, day, plans=plans) if twins.has_levels(final) else None
        if rec:
            hub.run(hub.stamp({'kind': 'sentences', 'replies': [rec]}), db)
    except Exception as error:
        print(f'postweave record failed: {error.__class__.__name__}: {error}', file=sys.stderr, flush=True)


# ---- core entry point ----

def _render_sure(woven, inline):
    """Renders only sure inline swaps into <abbr> tags, keeping unsure swaps and twin-only words in English."""
    out = []
    for x in woven.get('parts') or ():
        if isinstance(x, str):
            out.append(x)
            continue
        s = woven['swaps'][x]
        if inline[x] and not s.get('unsure'):
            out.append(f'<abbr title="{s["title"]}">{s["ja"]}</abbr>')
        else:
            out.append(s['en'])
    return ''.join(out)


def _check_plan(state, know, swaps, level, sentences_level, words, recency):
    model = know.get('grammar') if isinstance(know.get('grammar'), dict) else None
    learning = grammar.learning(state)[0]
    return check_reply.Plan(
        grammar.statuses(state), model, level, knowledge.challenge_of(state) or None, know, swaps,
        intensity.sentence_price(know), learning.id if learning else None, level, words, recency,
        sentences_level, fwlib.sentence_steps(state),
    )


def _compute(text, session, mode, db, state, llm, now_ms):
    state = state if state is not None else fwlib.load_state()
    if state.get('paused'):
        return {'text': text, 'woven': False, 'phase': 'off', 'model': None, 'cached': False}
    if session and threads.is_off(threads.entry(state, session)):
        return {'text': text, 'woven': False, 'phase': 'off', 'model': None, 'cached': False}
    prefs = state.get('prefs') or {}
    live = intensity.current(prefs, intensity.WORDS)['level']
    sent = intensity.current(prefs, intensity.SENTENCES)['level']
    if intensity.is_off(live) and intensity.is_off(sent):
        return {'text': text, 'woven': False, 'phase': 'off', 'model': None, 'cached': False}

    know = knowledge.load()
    masked, blocks = mask_code(text)
    woven, inline, words, adaptive = chatweave.run_js(masked, state, know)
    all_swaps = [s if here else dict(s, twin=True) for s, here in zip(woven['swaps'], inline)]
    plan = _check_plan(state, know, all_swaps, live, sent, words, adaptive.get('recency'))

    twins_off = intensity.is_off(sent)
    has_unsure = any(here and s.get('unsure') for s, here in zip(woven['swaps'], inline))
    want_llm = (
        mode == 'full'
        and len(masked) <= MAX_LLM_CHARS
        and woven['words'] >= MIN_LLM_WORDS
        and (has_unsure or not twins_off)
    )

    sure_authored = unmask_code(_render_sure(woven, inline), blocks)
    final = None
    model_used = None
    if want_llm:
        price = intensity.sentence_price(know)
        cap, heaviest = chatweave.twin_cap(woven['words'], knowledge.challenge_of(state) or None, price)
        header = chatweave.first_line(
            woven, chatweave.sentence_plan(state, know), cap, heaviest, inline,
            chatweave.twin_least(woven['words'], cap), twins_off=twins_off,
        )
        prompt = header + '\n-----\n' + chatweave.render(woven, inline)
        caller = llm or call_sidecar
        raw, model_used = caller(SIDECAR_SYSTEM, prompt)
        if raw:
            cleaned = _strip_wrapper(raw)
            restored = unmask_code(cleaned, blocks)
            if restored is not None:
                checked = check_reply.finish(restored, plan, remember=False, now_ms=now_ms)
                if checked.final is not None and _prose_preserved(text, checked.final):
                    checked = check_reply.finish(restored, plan, remember=True, now_ms=now_ms)
                    final = checked.final
                else:
                    model_used = None
            else:
                model_used = None

    if final is None:
        sure_checked = check_reply.finish(sure_authored, plan, remember=(mode == 'full'), now_ms=now_ms)
        final = sure_checked.final if sure_checked.final is not None else text

    phase = 'full' if mode == 'full' else 'sure'
    woven_flag = final != text and bool(ALREADY_WOVEN.search(final))
    if phase == 'full' and woven_flag:
        record_woven(final, state, live, sent, db=db)
    return {'text': final, 'woven': woven_flag, 'phase': phase, 'model': model_used, 'cached': False}


def weave_message(text, *, session=None, mode='full', db=None, state=None, llm=None, now_ms=None, use_cache=True):
    """Weaves plain English markdown into leveled Japanese markup with caching and in-flight deduplication."""
    if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT:
        return {'text': text if isinstance(text, str) else '', 'woven': False, 'phase': 'off', 'model': None,
                'cached': False}
    if ALREADY_WOVEN.search(text):
        return {'text': text, 'woven': False, 'phase': 'existing', 'model': None, 'cached': False}
    mode = 'fast' if mode == 'fast' else 'full'
    key = hashlib.sha256(text.encode('utf-8')).hexdigest()

    # Check paused / thread-off / both-dials-off before returning cached markup only if caller passes a session.
    if use_cache:
        st = state if state is not None else (fwlib.load_state() if (fwlib.home() / 'state.json').exists() else None)
        if st is not None:
            prefs = st.get('prefs') or {}
            if st.get('paused') or (session and threads.is_off(threads.entry(st, session))):
                return {'text': text, 'woven': False, 'phase': 'off', 'model': None, 'cached': False}
            if intensity.is_off(intensity.current(prefs, intensity.WORDS)['level']) and intensity.is_off(
                    intensity.current(prefs, intensity.SENTENCES)['level']):
                return {'text': text, 'woven': False, 'phase': 'off', 'model': None, 'cached': False}
        hit = cache_get(key, mode)
        if hit is not None:
            return hit

    flight_key = (str(fwlib.home()), key, mode)
    with _LOCK:
        existing = _INFLIGHT.get(flight_key)
        if existing is None:
            slot = {'event': threading.Event(), 'result': None, 'error': None}
            _INFLIGHT[flight_key] = slot
            leader = True
        else:
            slot = existing
            leader = False
    if not leader:
        slot['event'].wait(timeout=LLM_TIMEOUT + 15)
        if slot['error'] is not None:
            raise slot['error']
        if slot['result'] is not None:
            return dict(slot['result'], cached=True)
        return {'text': text, 'woven': False, 'phase': 'off', 'model': None, 'cached': False}
    try:
        result = _compute(text, session, mode, db, state, llm, now_ms)
        if use_cache and result['phase'] in ('sure', 'full'):
            cache_put(key, result)
        slot['result'] = result
        return result
    except Exception as error:
        slot['error'] = error
        raise
    finally:
        slot['event'].set()
        with _LOCK:
            _INFLIGHT.pop(flight_key, None)


def request_error(body):
    """Validation error for POST /v1/weave body, or None."""
    if not isinstance(body, dict) or not isinstance(body.get('text'), str) or not body['text']:
        return 'need {"text": "...", "mode"?: "fast"|"full", "session"?: "..."}'
    if len(body['text']) > MAX_TEXT:
        return f'text exceeds {MAX_TEXT} characters'
    mode = body.get('mode', 'full')
    if mode not in ('fast', 'full'):
        return 'mode must be "fast" or "full"'
    session = body.get('session')
    if session is not None and not threads.valid_session(session):
        return 'invalid session id'
    return None
