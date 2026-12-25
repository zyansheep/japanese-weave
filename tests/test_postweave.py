"""Post-hoc chat weaving (scripts/postweave.py) and collector /v1/weave & /v1/thread endpoints."""
import http.client
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'scripts'))

import chatweave  # noqa: E402
import collector  # noqa: E402
import feedback  # noqa: E402
import fwlib  # noqa: E402
import intensity  # noqa: E402
import postweave  # noqa: E402
import twins  # noqa: E402

RUNTIME = chatweave.runtime()


def _make_home():
    tmp = tempfile.TemporaryDirectory()
    home = Path(tmp.name)
    state = fwlib.new_state(known_top=120)
    with fwlib.using_home(home):
        fwlib.save_state(state)
    return tmp, home, state


class MaskingTests(unittest.TestCase):
    def test_mask_and_unmask_preserves_code_and_display_math(self):
        src = (
            'Before code.\n\n'
            '```python\n'
            'problem = 1\n'
            '```\n\n'
            'Middle prose with $5 and $10.\n\n'
            '$$\n'
            'x + y = z\n'
            '$$\n\n'
            'After math.'
        )
        masked, blocks = postweave.mask_code(src)
        self.assertEqual(len(blocks), 2)
        self.assertIn('[[JW_CODE_0]]', masked)
        self.assertIn('[[JW_CODE_1]]', masked)
        self.assertNotIn('problem = 1', masked)
        self.assertNotIn('x + y = z', masked)
        self.assertEqual(postweave.unmask_code(masked, blocks), src)
        # Missing placeholder must reject cleanly.
        self.assertIsNone(postweave.unmask_code(masked.replace('[[JW_CODE_1]]', ''), blocks))
        # Duplicated placeholder must reject cleanly.
        self.assertIsNone(postweave.unmask_code(masked + ' [[JW_CODE_0]]', blocks))


class BackendPriorityTests(unittest.TestCase):
    def test_priority_anthropic_then_gemini_then_claude_cli(self):
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            (home / 'anthropic_key').write_text('sk-ant-test', encoding='utf-8')
            (home / 'gemini_key').write_text('gm-test', encoding='utf-8')
            calls = []

            def fake_ant(key, sys_p, usr_p, timeout=45):
                calls.append(('anthropic', key))
                raise RuntimeError('rate limit')

            def fake_gem(key, sys_p, usr_p, timeout=45):
                calls.append(('gemini', key))
                return 'edited text', 'gemini-3.8-flash'

            def fake_cli(binary, sys_p, usr_p, timeout=45):
                calls.append(('cli', binary))
                return 'cli text', 'claude-cli:haiku'

            with fwlib.using_home(home), \
                    mock.patch.object(postweave, '_call_anthropic', side_effect=fake_ant), \
                    mock.patch.object(postweave, '_call_gemini', side_effect=fake_gem), \
                    mock.patch.object(postweave, '_find_claude_cli', return_value='/usr/bin/claude'), \
                    mock.patch.object(postweave, '_call_claude_cli', side_effect=fake_cli):
                out, model = postweave.call_sidecar('sys', 'usr')
            self.assertEqual((out, model), ('edited text', 'gemini-3.8-flash'))
            self.assertEqual([c[0] for c in calls], ['anthropic', 'gemini'])

    def test_falls_back_to_claude_cli_when_no_api_keys(self):
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            seen_env = {}

            def fake_run(cmd, input=None, capture_output=True, text=True, timeout=45, env=None):
                seen_env['off'] = env.get('JAPANESE_WEAVE_OFF')
                seen_env['force'] = env.get('JAPANESE_WEAVE_FORCE')
                seen_env['cmd'] = cmd
                return mock.Mock(returncode=0, stdout='cli reply')

            clean_env = {k: v for k, v in os.environ.items()
                         if k not in ('ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'JAPANESE_WEAVE_CLI')}
            clean_env['JAPANESE_WEAVE_FORCE'] = '1'
            with fwlib.using_home(home), \
                    mock.patch.dict(os.environ, clean_env, clear=True), \
                    mock.patch.object(postweave, '_find_claude_cli', return_value='/bin/claude'), \
                    mock.patch.object(postweave.subprocess, 'run', side_effect=fake_run):
                out, model = postweave.call_sidecar('sys prompt', 'user prompt')
            self.assertEqual((out, model), ('cli reply', 'claude-cli:haiku'))
            self.assertEqual(seen_env['off'], '1')
            self.assertIsNone(seen_env['force'])
            self.assertIn('--no-session-persistence', seen_env['cmd'])


@unittest.skipUnless(RUNTIME, 'no node or bun')
class PostWeavePipelineTests(unittest.TestCase):
    def test_fast_mode_and_math_protection(self):
        tmp, home, _state = _make_home()
        self.addCleanup(tmp.cleanup)
        draft = (
            'The problem is easy to fix today. '
            'The formula $problem + time$ stays raw, while the price is $5 and $10 for this problem.\n\n'
            '```js\n'
            'const problem = "easy";\n'
            '```\n\n'
            'Read the information carefully before making another change.'
        )
        with fwlib.using_home(home):
            res = postweave.weave_message(draft, mode='fast')
        self.assertEqual(res['phase'], 'sure')
        self.assertTrue(res['woven'])
        self.assertIsNone(res['model'])
        self.assertIn('data-on=', res['text'])
        self.assertIn('$problem + time$', res['text'])
        self.assertIn('const problem = "easy";', res['text'])
        # Rendering at OFF restores plain English cleanly.
        self.assertNotIn('data-on=', twins.render(res['text'], intensity.OFF))

        # Already-woven replies pass straight through untouched.
        with fwlib.using_home(home):
            again = postweave.weave_message(res['text'], mode='full')
        self.assertEqual(again['phase'], 'existing')
        self.assertFalse(again['woven'])
        self.assertEqual(again['text'], res['text'])

    def test_full_mode_uses_sidecar_caches_dedupes_and_records(self):
        tmp, home, _state = _make_home()
        self.addCleanup(tmp.cleanup)
        db = str(home / 'interactions.sqlite')
        feedback.connect(db).close()
        draft = (
            'The problem is easy to solve today. Check the time and the place before we start.\n\n'
            '```sh\n'
            'echo problem time\n'
            '```\n\n'
            'After that, the work is ready and the result is clear.'
        )
        calls = []
        gate = threading.Event()
        started = threading.Event()

        def fake_llm(system, user):
            calls.append((system, user))
            started.set()
            gate.wait(timeout=5)
            # Echo back the draft portion with a valid twin using lexicon words.
            body = user.split('\n-----\n', 1)[1]
            # Keep the pre-woven body verbatim (tests sidecar acceptance, code restoration & recording).
            return body, 'fake-haiku'

        results = []

        def worker():
            with fwlib.using_home(home):
                results.append(postweave.weave_message(draft, mode='full', db=db, llm=fake_llm))

        t1 = threading.Thread(target=worker)
        t2 = threading.Thread(target=worker)
        t1.start()
        self.assertTrue(started.wait(timeout=5))
        t2.start()
        gate.set()
        t1.join(timeout=15)
        t2.join(timeout=15)

        self.assertEqual(len(results), 2)
        self.assertEqual(len(calls), 1)  # in-flight dedupe ran sidecar only once
        self.assertTrue(all(r['phase'] == 'full' and r['woven'] for r in results))
        self.assertTrue(any(r['cached'] for r in results))
        self.assertTrue(all('echo problem time' in r['text'] for r in results))

        # Subsequent call hits SQLite cache without invoking LLM.
        with fwlib.using_home(home):
            cached = postweave.weave_message(draft, mode='full', db=db, llm=fake_llm)
        self.assertTrue(cached['cached'])
        self.assertEqual(len(calls), 1)
        self.assertEqual(cached['text'], results[0]['text'])

        # Exposure op was recorded directly in the collector DB.
        con = feedback.connect(db)
        try:
            ops = [r[0] for r in con.execute('SELECT kind FROM ops').fetchall()]
        finally:
            con.close()
        self.assertIn('exposure', ops)

    def test_full_mode_accepts_sidecar_twin_and_records_sentences_op(self):
        tmp, home, state = _make_home()
        self.addCleanup(tmp.cleanup)
        db = str(home / 'interactions.sqlite')
        feedback.connect(db).close()
        prob = next(w for w in state['words'] if 'problem' in [g.strip().lower() for g in w['en'].split('/')])
        draft = (
            'This is a problem. '
            'We have plenty of time to verify the result carefully before shipping any update.'
        )
        # Build a valid twin dynamically using lexicon entry + unicode escapes (no raw Japanese literals in test file).
        twin_tag = (
            f'<ja><abbr title="this">\u3053\u308c</abbr>\u306f'
            f'<abbr title="{prob["kana"]} \u00b7 problem">{prob["ja"]}</abbr>'
            f'\u3067\u3059\u3002</ja>'
        )

        def fake_llm(_system, user):
            body = user.split('\n-----\n', 1)[1]
            # Append twin right after the first sentence.
            first, rest = body.split('. ', 1)
            return f'{first}.{twin_tag} {rest}', 'fake-haiku'

        with fwlib.using_home(home):
            res = postweave.weave_message(draft, mode='full', db=db, llm=fake_llm, use_cache=False)
        self.assertEqual(res['phase'], 'full')
        self.assertEqual(res['model'], 'fake-haiku')
        self.assertTrue(res['woven'])
        self.assertIn('data-jw="ja"', res['text'])
        self.assertIn('data-jw="en"', res['text'])

        con = feedback.connect(db)
        try:
            ops = [r[0] for r in con.execute('SELECT kind FROM ops').fetchall()]
        finally:
            con.close()
        self.assertIn('sentences', ops)

    def test_sidecar_bad_output_falls_back_to_sure_swaps(self):
        tmp, home, _state = _make_home()
        self.addCleanup(tmp.cleanup)
        draft = (
            'The problem is easy to fix today, and the time is right for a clean change.\n\n'
            '```py\n'
            'print("keep me")\n'
            '```\n\n'
            'Check the result and the work before finishing.'
        )

        # Sidecar drops the code placeholder -> must reject and fall back to sure swaps.
        def bad_llm(_sys, _usr):
            return 'Truncated output without code block.', 'broken-model'

        with fwlib.using_home(home):
            res = postweave.weave_message(draft, mode='full', llm=bad_llm, use_cache=False)
        self.assertEqual(res['phase'], 'full')
        self.assertIsNone(res['model'])
        self.assertTrue(res['woven'])
        self.assertIn('print("keep me")', res['text'])
        self.assertIn('data-on=', res['text'])

    def test_collector_http_weave_and_thread_toggle(self):
        tmp, home, _state = _make_home()
        self.addCleanup(tmp.cleanup)
        db = str(home / 'interactions.sqlite')
        feedback.connect(db).close()

        class TestHandler(collector.Handler):
            pass

        TestHandler.db = db
        TestHandler.home = home
        server = collector.ThreadingHTTPServer(('127.0.0.1', 0), TestHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close()))

        def req(method, path, body=None):
            conn = http.client.HTTPConnection('127.0.0.1', port, timeout=15)
            try:
                headers = {'Host': f'127.0.0.1:{port}'}
                data = None
                if body is not None:
                    headers['Content-Type'] = 'application/json'
                    data = json.dumps(body).encode('utf-8')
                conn.request(method, path, body=data, headers=headers)
                resp = conn.getresponse()
                return resp.status, json.loads(resp.read().decode('utf-8'))
            finally:
                conn.close()

        draft = 'The problem is easy to fix today, and we have enough time to check every detail.'
        status, data = req('POST', '/v1/weave', {'text': draft, 'mode': 'fast', 'session': 'thread-abc'})
        self.assertEqual(status, 200)
        self.assertTrue(data['ok'])
        self.assertTrue(data['woven'])
        self.assertIn('data-on=', data['text'])

        # Turn Japanese off for this thread via POST /v1/thread.
        status, tdata = req('POST', '/v1/thread', {'session': 'thread-abc', 'off': True, 'source': 't3'})
        self.assertEqual(status, 200)
        self.assertTrue(tdata['ok'])
        self.assertTrue(tdata['thread']['off'])

        # GET /v1/intensity reflects thread off.
        status, idata = req('GET', '/v1/intensity?surface=chat&session=thread-abc')
        self.assertEqual(status, 200)
        self.assertTrue(idata['thread']['off'])

        # POST /v1/weave respects thread off and returns original text unchanged.
        status, off_data = req('POST', '/v1/weave', {'text': draft, 'mode': 'fast', 'session': 'thread-abc'})
        self.assertEqual(status, 200)
        self.assertEqual(off_data['phase'], 'off')
        self.assertFalse(off_data['woven'])
        self.assertEqual(off_data['text'], draft)

        # Turning thread back on resumes weaving.
        status, _ = req('POST', '/v1/thread', {'session': 'thread-abc', 'off': False, 'source': 't3'})
        self.assertEqual(status, 200)
        status, on_data = req('POST', '/v1/weave', {'text': draft, 'mode': 'fast', 'session': 'thread-abc'})
        self.assertEqual(status, 200)
        self.assertTrue(on_data['woven'])

        # Invalid requests return 400.
        status, _ = req('POST', '/v1/weave', {'text': '', 'mode': 'fast'})
        self.assertEqual(status, 400)
        status, _ = req('POST', '/v1/thread', {'session': 'bad session!', 'off': True})
        self.assertEqual(status, 400)


if __name__ == '__main__':
    unittest.main()
