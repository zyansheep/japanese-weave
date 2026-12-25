// Content script: watch readable text (tweets on X, prose elsewhere), ask the background for swaps, paint them,
// handle the delayed gloss, click/Enter flip and seen/peek/flip events, and log clicks and selections in passages with
// glossed words, and when passages are shown and their on-screen time, also for planned passages left without Japanese
// (blank); a passage read (a stay long enough to log) goes to the background once, for the reading counts. Once the
// page settles it tells the background whether it found anything to weave, for the toolbar icon. Every async reply
// belongs to one config generation.
//
// Two paintings at most (docs/swap-prompt.md, "The web pipeline"). The swaps code is sure of come at once; a passage
// whose model check is still on its way is awaiting, and the page asks again for what the answer adds. When it comes,
// a passage the reader has not had on screen yet is painted afresh from the full plan, as if the answer had come
// first; one on screen, or seen only in part, keeps every swap it shows, as it is, and only gains the rest (the plan
// redone around them); one whose Japanese the reader saw and then left keeps that painting for this view. So Japanese
// the reader saw never moves or turns back into English. A passage with nothing to show yet is painted when the answer
// comes. A passage's shown record and stays are those of its last painting: while it awaits they wait (its peeks and
// flips are logged as they happen), and they go out, with the time it was first seen, if the painting they saw is the
// last; else they are dropped.
import { flatten, applySwaps, revert, toggle, isSwap, swapWord, swapOf, showsEnglish, SWAP_CLASS } from './text.js';
import { hashKey } from './hash.js';
import { offReason } from './settings.js';
import { selector, readable, skipped, revealing } from './page.js';
import { wordCount, intensityLabel, isSentenceMark, isZeroJapanese, INTENSITY_LEVELS, INTENSITY_OFF } from './levels.js';
import { MAX_BATCH } from './models.js';
import { readingState, account, newStay, paused } from './attention.js';
import { createTooltip } from './tooltip.js';
// Firefox has the same API as a promise-based `browser`; Chrome only has `chrome`.
const chrome = globalThis.browser ?? globalThis.chrome;

let config = null;
let observer = null;
let near = null;
let visible = null;
let timer = null;
let generation = 0;
const memo = new Map();
const plans = new Map(); // text key -> how its amount was chosen (levels.js planSwaps), for its shown record
const keys = new WeakMap(); // element -> revision:text hash, kept off the DOM so pages can't read it
const sizes = new WeakMap(); // element -> its word count, for shown records
const texts = new WeakMap(); // element -> its text, for the reading counts
const awaiting = new Set(); // text keys painted with the sure swaps while the model's answer is on its way
const seenAwaiting = new Map(); // awaiting text key -> when its Japanese first came on screen
const held = new Map(); // passage -> its stays logged while it awaited, sent if that painting is its last
let sighted = new WeakSet(); // passages that have been on screen, even partly, since their painting
const inSight = new Set(); // passages on screen now, even partly
const counted = new Set(); // passages (text hashes) sent as read in this page load
const shownContexts = new Set(); // passages already logged as shown in this view
const pending = new Map();
const inflight = new Set();
const tracked = new Set();
const visibleWords = new Set();
const seen = new Set();
const failures = new Map(); // text key -> failed model attempts; retried with backoff
const MAX_RETRIES = 3;
const TIP_DELAY_MS = 300; // snappy hover preview (matches chat popovers)
const TIP_WARM_DELAY_MS = 70; // quick hop when moving across words in a sentence
const TIP_WARM_WINDOW_MS = 400; // how long hover stays warm after a gloss closes
const PEEK_DWELL_MS = 250; // minimum open time before counting as a lookup, so pass-overs never skew word state
let tipTimer = null;
let peekTimer = null;
let openTip = null; // { span, at, track, recorded }: a gloss opened by a hover/focus, logged with its dwell when it closes
let lastTipClosedAt = 0;
const tooltip = createTooltip(document);
// One page load, or the part of it at one config (an intensity change repaints the page), so the host's log can tell
// repeat visits apart and each passage's record has one plan. getRandomValues also works on plain-http pages.
const newView = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
let VIEW = newView();
let logged = 0; // numbers interactions within the view, so a resent one is stored once
let lastClick = 0;
let pressedAt = 0; // when the mouse button went down, so a drag selection has a duration
let lastRange = null; // the last selection logged, so the same one is logged once
const READING_MAX = 500; // clicks and selections per page load
let readingLogged = 0;
// On-screen time: one record per stay of a glossed or blank passage on screen. Only time a reader could have spent
// reading it counts (ms); the rest is split by why not (attention.js). Stays with under STAY_MIN_MS of reading were a
// scroll past and aren't sent; longer ones than STAY_MAX_MS are sent in parts, and a stay with no reading for PAUSE_MS
// ends there.
const STAY_MIN_MS = 1000;
const STAY_MAX_MS = 600000;
const STAYS_MAX = 2000; // per page load
let lastInput = Date.now();
let onscreen = null;
const inView = new Set(); // passages on screen enough to be read
const stays = new Map(); // passage -> { at, last, wall, ms, away, media, idle, desc, blank }
let stayTimer = null;
let staysLogged = 0;
// After the extension is updated or reloaded, a copy still running in an open tab is cut off from the background
// (Chrome keeps it running; Firefox mostly unloads it). It then goes quiet: no more requests or errors, woven words
// stay as they are, and reloading the page brings in the new copy.
let orphaned = false;
const alive = () => { try { return !orphaned && !!chrome.runtime?.id; } catch { return false; } };
function orphan() {
  if (orphaned) return;
  orphaned = true;
  generation++;
  observer?.disconnect(); observer = null;
  near?.disconnect(); visible?.disconnect(); onscreen?.disconnect();
  clearTimeout(timer); timer = null; clearInterval(navTimer); clearInterval(stayTimer); stayTimer = null;
  calm();
  pending.clear(); inflight.clear(); stays.clear(); inView.clear(); hideTip(); tooltip.destroy();
}
const send = (msg) => {
  if (!alive()) { orphan(); return Promise.reject(new Error('Japanese Weave was reloaded')); }
  try {
    return chrome.runtime.sendMessage(msg).catch((e) => { if (!alive()) orphan(); throw e; });
  } catch (e) {
    orphan();
    return Promise.reject(e);
  }
};
// Off (paused, the site, no key, the reader's intensity at off...): nothing is woven or logged, and stop() has put the
// page back in English.
const on = () => !orphaned && !!config && !offReason(config, location.href);
const targets = () => selector(location.href);
const skip = () => skipped(location.href); // parts of a passage that are no part of its text (page.js)
// Only real user input on spans this extension made; pages can't forge flips, peeks or seen events.
const swapFor = (e) => {
  const span = e.isTrusted && e.target?.closest?.(`span.${SWAP_CLASS}`);
  return span && isSwap(span) ? span : null;
};
// Outer .fw-group spans wrap a phrase or sentence whose words (.fw-part) and closing mark (.fw-end) have their own
// glosses; hovering raw particles between them shouldn't pop up a whole-sentence tooltip anchored to the group.
const tipTarget = (e) => {
  const span = swapFor(e);
  return span && !span.classList.contains('fw-group') ? span : null;
};

function record(span, event) {
  const word = swapWord(span);
  if (!word || isSentenceMark(word) || !on()) return; // a sentence's translation says nothing about one word
  const id = new Date().toISOString().slice(0, 10) + ':' + event + ':' + word;
  const daily = event === 'seen' || event === 'peek';
  if (daily && seen.has(id)) return;
  if (daily) seen.add(id);
  void send({ type: 'event', word, event }).then((r) => {
    if (!r?.ok && daily) seen.delete(id);
  }).catch(() => { if (daily) seen.delete(id); });
}
// Every glossed word in a passage by position only (never page text), for the host's log.
function describe(passage) {
  const spans = [...passage.querySelectorAll(`span.${SWAP_CLASS}`)].filter((s) => isSwap(s) && swapWord(s));
  const box = passage.getBoundingClientRect();
  const annotations = spans.map((s) => {
    const r = s.getBoundingClientRect();
    return [swapWord(s), r.left - box.left, r.top - box.top];
  });
  return { spans, annotations, box: [box.left + window.scrollX, box.top + window.scrollY, box.width, box.height] };
}
// For the host's log: the peeked or flipped word and its passage, since unpeeked words next to a peek are the
// evidence that the reader knew them.
function logInteraction(span, kind, at, dwellMs) {
  const passage = span.closest(targets());
  const key = passage && keys.get(passage);
  if (!key || !on()) return;
  const { spans, annotations, box } = describe(passage);
  if (!spans.includes(span)) return;
  void send({ type: 'interaction', kind, word: swapWord(span), at, dwellMs, view: VIEW, uid: `${VIEW}-${++logged}`,
    context: key.slice(key.indexOf(':') + 1), position: spans.indexOf(span), box, annotations }).catch(() => {});
}
// A passage the background planned (it has a plan) that shows no Japanese: none of its candidates fit, its random
// thinning left none, or none could be placed. Its shown record and stays are logged like a glossed passage's, as the
// baseline without Japanese for calibration (knowledge.py); its clicks and selections are not.
const blank = (passage) => plans.has(keys.get(passage)) && ![...passage.querySelectorAll(`span.${SWAP_CLASS}`)].some(isSwap);
// The first time a passage's Japanese is on screen in this page load, or for a blank passage enough of the passage to
// read (startStay): its word count is the peek rate's denominator when it has Japanese.
// at: when it came on screen; seen: it did then, so whether it is on screen now doesn't matter. While a passage awaits
// the model's answer, only when it was first seen is noted: its last painting decides what the record says.
function logShown(passage, at = Date.now(), seen = false) {
  const key = passage && keys.get(passage);
  const context = key && key.slice(key.indexOf(':') + 1);
  if (!key || !on() || !sizes.get(passage) || (!seen && document.visibilityState === 'hidden') || shownContexts.has(context)) return;
  if (awaiting.has(key)) { if (!seenAwaiting.has(key)) seenAwaiting.set(key, at); return; }
  shownContexts.add(context);
  const { annotations, box } = describe(passage);
  if (!annotations.length && !blank(passage)) return; // Japanese, but no listed word in it (the bundled lists)
  const plan = plans.get(key);
  void send({ type: 'interaction', kind: 'shown', at, view: VIEW, context, words: sizes.get(passage), box,
    annotations, ...(plan ? { plan } : {}) }).catch(() => {});
}
// Clicks and selections in a passage with glossed words say where the reader was. Positions and counts only: the
// selected text never leaves the page. extra(passageRect, spans) adds the kind's own fields.
function logReading(passage, kind, at, extra) {
  const key = keys.get(passage);
  if (!key || !on() || readingLogged >= READING_MAX) return;
  const { spans, annotations, box } = describe(passage);
  if (!spans.length) return;
  readingLogged++;
  void send({ type: 'interaction', kind, at, view: VIEW, uid: `${VIEW}-${++logged}`, context: key.slice(key.indexOf(':') + 1),
    box, annotations, ...extra(passage.getBoundingClientRect(), spans) }).catch(() => {});
}
// A click on a glossed word is a flip and is logged as one; the end of a drag that selected text is a selection.
function clicked(e) {
  if (!e.isTrusted || e.button !== 0 || swapFor(e) || !on()) return;
  const passage = e.target?.closest?.(targets());
  const now = Date.now();
  if (!passage || !tracked.has(passage) || !document.getSelection()?.isCollapsed || now - lastClick < 300) return;
  lastClick = now;
  const link = e.target.closest('a[href], button, input, select, textarea, summary, label, [role="button"], [role="link"]');
  logReading(passage, 'click', now, (r) => ({ x: e.clientX - r.left, y: e.clientY - r.top, target: link ? 'link' : 'text' }));
}
function sameRange(a, b) {
  try {
    return !!b && a.compareBoundaryPoints(0, b) === 0 && a.compareBoundaryPoints(2, b) === 0; // START_TO_START, END_TO_END
  } catch {
    return false; // b's nodes left the document
  }
}
function pressed(e) {
  if (e.isTrusted && e.button === 0) pressedAt = Date.now();
}
// After a mouse drag, a double or triple click, or Shift with the arrow keys. A selection over more than three
// passages is a select-all, not reading.
function selected(e) {
  if (!e.isTrusted || !on() || (e.type === 'keyup' && !e.shiftKey && e.key !== 'Shift')) return;
  const startedAt = e.type === 'mouseup' ? pressedAt : 0;
  setTimeout(() => {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (sameRange(range, lastRange)) return;
    const chars = selection.toString().length; // a count only
    const passages = [...tracked].filter((p) => p.isConnected && range.intersectsNode(p));
    if (!chars || !passages.length || passages.length > 3) return;
    lastRange = range.cloneRange();
    const now = Date.now();
    const rect = range.getBoundingClientRect();
    for (const passage of passages) {
      logReading(passage, 'select', now, (r, spans) => ({ x: rect.left - r.left, y: rect.top - r.top, width: rect.width,
        height: rect.height, chars, covered: spans.flatMap((s, i) => (range.intersectsNode(s) ? [i] : [])),
        ms: startedAt ? Math.max(0, now - startedAt) : 0 }));
    }
  }, 0);
}
function noteInput(e) {
  if (!e.isTrusted) return;
  lastInput = Date.now();
  if (stays.size < inView.size) for (const passage of inView) startStay(passage); // back after a pause ended them
}
// Half of it on screen, or for a passage taller than that, enough of it to fill 40% of the window.
function enoughOnScreen(e) {
  return e.isIntersecting && (e.intersectionRatio >= 0.5 || e.intersectionRect.height >= 0.4 * (e.rootBounds?.height || window.innerHeight));
}
function audible() {
  for (const m of document.querySelectorAll('video, audio')) if (!m.paused && !m.ended && !m.muted && m.volume > 0) return true;
  return false;
}
function readingNow(now) {
  const hidden = document.visibilityState === 'hidden';
  const focused = document.hasFocus();
  return readingState({ hidden, focused, playing: !hidden && focused && audible(), lastInput }, now);
}
function tickStays() {
  const now = Date.now();
  const state = readingNow(now);
  const full = [], left = [];
  for (const [passage, stay] of stays) {
    account(stay, now, state);
    if (stay.wall >= STAY_MAX_MS) full.push(passage);
    else if (paused(stay, now)) left.push(passage);
  }
  for (const passage of full) { endStay(passage); startStay(passage); }
  for (const passage of left) endStay(passage);
}
// A stay begun before the passage's last painting (no answer yet, or awaiting the model's) counts for the reading counts
// only: endStay doesn't log it.
const painted = (key) => memo.has(key) && !awaiting.has(key);
function startStay(passage) {
  if (stays.has(passage) || document.visibilityState === 'hidden' || !keys.has(passage)) return;
  const now = Date.now();
  const desc = describe(passage);
  const empty = blank(passage); // kept with the stay: stop() forgets the plans before it ends stays
  stays.set(passage, { ...newStay(now), desc, blank: empty, early: !painted(keys.get(passage)) });
  if (empty) logShown(passage); // no Japanese word to wait for
  if (!stayTimer) stayTimer = setInterval(tickStays, 1000);
}
// Before a passage is reverted or forgotten: its glossed words are still in it, or in the stay's first description
// when it has left the page (a detached passage would describe every word at 0, 0).
function endStay(passage) {
  const stay = stays.get(passage);
  if (!stay) return;
  const now = Date.now();
  account(stay, now, readingNow(now));
  stays.delete(passage);
  if (!stays.size) { clearInterval(stayTimer); stayTimer = null; }
  const key = keys.get(passage);
  if (stay.ms < STAY_MIN_MS || !key || !on()) return;
  countRead(passage, key);
  if (stay.early && !awaiting.has(key)) return; // begun before the passage had a painting
  const { spans, annotations, box } = passage.isConnected ? describe(passage) : stay.desc;
  if (!spans.length && !stay.blank) return;
  const record = { type: 'interaction', kind: 'visible', at: stay.at, view: VIEW, uid: `${VIEW}-${++logged}`,
    context: key.slice(key.indexOf(':') + 1), box, annotations, y: 0, height: box[3], ms: stay.ms, wall: stay.wall,
    away: stay.away, media: stay.media, idle: stay.idle };
  if (stay.early) held.set(passage, [...(held.get(passage) || []), record]); // its painting may not be the last
  else sendStay(record);
}
function sendStay(record) {
  if (staysLogged >= STAYS_MAX) return;
  staysLogged++;
  void send(record).catch(() => {});
}
// A passage read: its text to the background once per page load, which counts the dictionary entries it shows (counts
// only leave the browser, never text). Japanese or not; never a topic kept in English.
function countRead(passage, key) {
  const context = key.slice(key.indexOf(':') + 1);
  const text = texts.get(passage);
  if (!text || counted.has(context) || isZeroJapanese(text)) return;
  counted.add(context);
  void send({ type: 'read', text }).catch(() => counted.delete(context)); // sent again after a lost message, not after a no
}
// After a passage's painting changes: a stay under way ends there, and a new one starts if it is still on screen.
function restay(passage) {
  if (stays.has(passage)) endStay(passage);
  if (inView.has(passage)) startStay(passage);
}
function forget(passage) {
  endStay(passage);
  held.delete(passage);
  inView.delete(passage);
  inSight.delete(passage);
  sighted.delete(passage);
  onscreen?.unobserve(passage);
}
function staysOnVisibility() {
  if (document.visibilityState === 'hidden') for (const passage of [...stays.keys()]) endStay(passage);
  else for (const passage of inView) startStay(passage);
}
// The gloss appears in a floating shadow-DOM tooltip after a short dwell (faster when moving across words); staying
// open past PEEK_DWELL_MS counts as a peek, so quick mouse pass-overs don't skew the reading model.
function hideTip() {
  clearTimeout(tipTimer); tipTimer = null;
  clearTimeout(peekTimer); peekTimer = null;
  if (openTip) {
    const { span, at, track, recorded } = openTip;
    openTip = null;
    lastTipClosedAt = Date.now();
    span.classList.remove('fw-tip');
    const dwell = Date.now() - at;
    if (track && span.isConnected && (recorded || dwell >= PEEK_DWELL_MS)) {
      if (!recorded) record(span, 'peek');
      logInteraction(span, 'peek', at, dwell);
    }
  }
  tooltip.hide();
  for (const el of document.querySelectorAll(`.${SWAP_CLASS}.fw-tip`)) el.classList.remove('fw-tip');
}
function armTip(e) {
  const span = tipTarget(e);
  if (!span || !on() || span.classList.contains('fw-en') || openTip?.span === span) return;
  const warm = !!openTip || (Date.now() - lastTipClosedAt < TIP_WARM_WINDOW_MS);
  hideTip();
  const point = e.type === 'mouseover' && Number.isFinite(e.clientX) ? { x: e.clientX, y: e.clientY } : null;
  const delay = warm ? TIP_WARM_DELAY_MS : TIP_DELAY_MS;
  tipTimer = setTimeout(() => {
    tipTimer = null;
    if (!span.isConnected || span.classList.contains('fw-en') || !on()) return;
    if (!tooltip.show(span, point)) return;
    span.classList.add('fw-tip');
    const track = e.type === 'mouseover'; // a page can focus a span from script, so focus never counts
    const tip = { span, at: Date.now(), track, recorded: false };
    openTip = tip;
    if (track) {
      peekTimer = setTimeout(() => {
        peekTimer = null;
        if (openTip !== tip || !span.isConnected || !on()) return;
        tip.recorded = true;
        record(span, 'peek');
      }, PEEK_DWELL_MS);
    }
  }, delay);
}
function disarmTip(e) {
  const span = tipTarget(e);
  if (span && !span.contains(e.relatedTarget)) hideTip();
}
function repositionTip() {
  if (!openTip) { if (tipTimer) hideTip(); return; }
  if (!tooltip.reposition()) hideTip();
}
function seenVisible() {
  if (document.visibilityState === 'hidden') return;
  for (const span of visibleWords) if (span.isConnected) { record(span, 'seen'); logShown(span.closest(targets())); }
}
function paint(el, key) {
  if (!on() || keys.get(el) !== key || !readable(el, location.href)) return;
  const swaps = memo.get(key);
  if (!swaps || (!swaps.length && !plans.has(key))) return; // a blank passage is still watched on screen
  if (applySwaps(el, swaps, skip()) && reported) report('');
  for (const span of el.querySelectorAll(`.${SWAP_CLASS}`)) if (isSwap(span)) visible.observe(span);
  onscreen?.observe(el);
  observer?.takeRecords();
}
function consider(el) {
  if (!on() || !el.isConnected) return;
  forget(el);
  if (el.querySelector(`.${SWAP_CLASS}`)) revert(el);
  observer?.takeRecords();
  if (!readable(el, location.href)) { keys.delete(el); return; }
  const text = flatten(el, skip()).text;
  const key = `${config.revision}:${hashKey(text)}`;
  keys.set(el, key);
  sizes.set(el, wordCount(text));
  texts.set(el, text);
  onscreen?.observe(el); // its stays decide whether it was read, Japanese or not
  if (memo.has(key)) { paint(el, key); return; }
  let p = pending.get(key);
  if (!p) { p = { text, els: new Set() }; pending.set(key, p); }
  p.els.add(el);
  if (!timer) timer = setTimeout(flush, 250);
}
async function flush() {
  timer = null;
  if (!on()) return;
  const gen = generation;
  const items = [...pending].filter(([key]) => !inflight.has(key)).slice(0, MAX_BATCH).map(([key, p]) => ({ key, text: p.text }));
  if (!items.length) return;
  for (const i of items) inflight.add(i.key);
  const waiting = [];
  let result;
  try { result = await send({ type: 'swaps', revision: config.revision, items }); }
  catch { result = { error: 'Extension unavailable' }; }
  if (gen !== generation || !on()) return;
  for (const i of items) {
    inflight.delete(i.key);
    const p = pending.get(i.key);
    pending.delete(i.key);
    const swaps = result?.results?.[i.key];
    if (!Array.isArray(swaps)) {
      // A failed model call (usually the free tier's rate limit) is retried instead of leaving the passage English.
      const tries = (failures.get(i.key) || 0) + 1;
      failures.set(i.key, tries);
      if (p && tries <= MAX_RETRIES) {
        const wait = Math.max(result?.retryAfterMs || 0, 5000 * tries);
        setTimeout(() => { if (gen === generation) for (const el of p.els) if (keys.get(el) === i.key) { keys.delete(el); consider(el); } }, wait);
      }
      continue;
    }
    failures.delete(i.key);
    memo.set(i.key, swaps);
    const later = result?.waiting?.includes(i.key); // the model's answer is on its way: these are the sure swaps
    if (later) {
      awaiting.add(i.key);
      waiting.push({ key: i.key, text: i.text, keep: swaps });
    }
    // an awaiting passage with nothing sure to show has no plan yet: it isn't blank, it waits
    if (result?.plans?.[i.key] && (!later || swaps.length)) plans.set(i.key, result.plans[i.key]);
    if (p) for (const el of p.els) { paint(el, i.key); if (!later && keys.get(el) === i.key) restay(el); }
  }
  settle();
  if (waiting.length) void awaitAnswers(gen, waiting);
  if (result?.stale) { try { update(await send({ type: 'config' })); } catch { /* reloaded or gone */ } return; }
  if ([...pending.keys()].some((k) => !inflight.has(k))) timer = setTimeout(flush, 50);
}
// The page asks again for passages awaiting the model's answer; the reply waits for the call. A failed call is retried
// with a backoff, and after the last try the sure swaps are all the passage gets.
async function awaitAnswers(gen, items, tries = 0) {
  let result;
  try { result = await send({ type: 'swaps', revision: config.revision, items, wait: true }); }
  catch { result = { error: 'Extension unavailable' }; }
  if (gen !== generation || !on()) return;
  const retry = [];
  for (const i of items) {
    const swaps = result?.results?.[i.key];
    if (Array.isArray(swaps)) answered(i.key, { swaps, plan: result.plans?.[i.key], appended: result.appended?.[i.key] });
    else if (awaiting.has(i.key)) retry.push(i);
  }
  if (retry.length && !result?.stale) {
    if (tries < MAX_RETRIES) {
      const wait = Math.max(result?.retryAfterMs || 0, 5000 * (tries + 1));
      setTimeout(() => { if (gen === generation) void awaitAnswers(gen, retry, tries + 1); }, wait);
    } else for (const i of retry) answered(i.key, null);
  }
  settle();
  if (result?.stale) { try { update(await send({ type: 'config' })); } catch { /* reloaded or gone */ } }
}
const sameSwap = (a, b) => (a.kind || 'word') === (b.kind || 'word') && a.o === b.o && a.f === b.f && (a.ctx || '') === (b.ctx || '');
// A passage's last painting. The sure swaps stay as they are, and are its last painting, when there is no answer
// (result null: the call failed, or the view ends) or the reader saw them and has left the passage; else the answer's
// plan, or appended (the swaps on the page kept, the rest planned around them) where the reader has had the passage on
// screen with Japanese. The shown record and the stays held meanwhile go out if the sure painting is the last, else
// they are dropped and the new painting's are logged from now.
function answered(key, result) {
  if (!awaiting.has(key)) return;
  const els = [...tracked].filter((el) => keys.get(el) === key && el.isConnected);
  for (const el of els) if (stays.has(el)) endStay(el); // held: the stay so far was of the sure painting
  awaiting.delete(key);
  const shown = memo.get(key) || [];
  const seenAt = seenAwaiting.get(key);
  seenAwaiting.delete(key);
  const keep = shown.length > 0 && (seenAt !== undefined || els.some((el) => sighted.has(el)));
  const last = !result || (seenAt !== undefined && !els.some((el) => inSight.has(el)));
  const chosen = last ? null : keep && result.appended ? result.appended : result;
  if (chosen) {
    memo.set(key, chosen.swaps);
    if (chosen.plan) plans.set(key, chosen.plan); else plans.delete(key);
  }
  for (const el of els) {
    const early = held.get(el) || [];
    held.delete(el);
    if (!chosen) {
      if (seenAt !== undefined) logShown(el, seenAt, true);
      for (const record of early) sendStay(record);
    } else if (keep) {
      const added = chosen.swaps.filter((s) => !shown.some((x) => sameSwap(x, s)));
      if (added.length && applySwaps(el, added, skip()) && reported) report('');
      for (const span of el.querySelectorAll(`.${SWAP_CLASS}`)) if (isSwap(span)) visible.observe(span);
      onscreen?.observe(el);
      observer?.takeRecords();
    } else {
      if (el.querySelector(`.${SWAP_CLASS}`)) revert(el);
      observer?.takeRecords();
      paint(el, key);
    }
    if (inView.has(el)) startStay(el);
  }
  seenVisible(); // Japanese already on screen is shown now, with its last plan
}
// The toolbar's "nothing to weave" state (toolbar.js): once no passage waits for the model and none has turned up or
// changed for SETTLE_MS (or SETTLE_MAX_MS on a page that never goes quiet), the background hears 'none' when the page
// has no passage this extension may weave, 'unfit' when the model answered for some and none got Japanese, else ''.
// Japanese turning up clears it at once (paint); a new page (SPA navigation, a new config) is looked at afresh. While
// the page is unsettled a check runs every SETTLE_TICK_MS.
const SETTLE_MS = 3000;
const SETTLE_MAX_MS = 15000;
const SETTLE_TICK_MS = 500;
let settleTicker = null;
let unsettled = 0; // when the page stopped being settled, 0 while it is
let stirred = 0; // when a passage last turned up or changed, or an answer came
let reported = null; // the state last sent, null before any
function report(why) {
  if (why === reported) return;
  reported = why;
  void send({ type: 'nothing', why }).catch(() => { if (reported === why) reported = null; });
}
function settle() {
  stirred = Date.now();
  if (!unsettled) unsettled = stirred;
  if (!settleTicker) settleTicker = setInterval(settled, SETTLE_TICK_MS);
}
function calm() {
  clearInterval(settleTicker);
  settleTicker = null;
  unsettled = 0;
}
const woven = (el) => [...el.querySelectorAll(`span.${SWAP_CLASS}`)].some(isSwap);
function settled() {
  const now = Date.now();
  if (!on()) { calm(); return; }
  if ((now - stirred < SETTLE_MS && now - unsettled < SETTLE_MAX_MS) || pending.size || inflight.size || awaiting.size || timer) return;
  calm();
  const live = [...tracked].filter((el) => el.isConnected);
  if (live.some(woven)) { report(''); return; }
  const answered = live.some((el) => memo.has(keys.get(el)));
  const found = answered || live.some((el) => keys.has(el) || readable(el, location.href));
  report(!found ? 'none' : answered ? 'unfit' : '');
}
function track(root) {
  if (root.nodeType !== 1) return;
  const elements = root.matches(targets()) ? [root, ...root.querySelectorAll(targets())] : root.querySelectorAll(targets());
  let added = false;
  for (const el of elements) {
    if (tracked.has(el) || !readable(el, location.href)) continue;
    tracked.add(el);
    near.observe(el);
    added = true;
  }
  if (added) settle();
}
function mutations(records) {
  const changed = new Set();
  for (const r of records) {
    for (const n of r.addedNodes || []) if (n.nodeType === 1) track(n);
    const base = r.target.nodeType === 1 ? r.target : r.target.parentElement;
    const el = base?.closest(targets());
    if (el && tracked.has(el)) changed.add(el);
    else if (el) track(el);
    // A shown or hidden part (page.js revealing): passages in it may be readable now.
    if (r.type === 'attributes' && base && base !== el) track(base);
  }
  if (changed.size) settle();
  for (const el of changed) {
    forget(el);
    if (el.querySelector(`.${SWAP_CLASS}`)) revert(el);
    keys.delete(el);
    if (readable(el, location.href)) { near.unobserve(el); near.observe(el); }
  }
  observer?.takeRecords();
  for (const el of tracked) if (!el.isConnected) { forget(el); tracked.delete(el); near.unobserve(el); }
  for (const span of visibleWords) if (!span.isConnected) { visibleWords.delete(span); visible.unobserve(span); }
}
function start() {
  if (observer || !on()) return;
  visible = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting && e.intersectionRatio >= 0.5) visibleWords.add(e.target);
      else visibleWords.delete(e.target);
    }
    seenVisible();
  }, { threshold: [0, 0.5] });
  onscreen = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) { sighted.add(e.target); inSight.add(e.target); } else inSight.delete(e.target);
      if (enoughOnScreen(e)) { inView.add(e.target); startStay(e.target); } else { inView.delete(e.target); endStay(e.target); }
    }
  }, { threshold: [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1] });
  near = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting && !keys.has(e.target)) consider(e.target);
  }, { rootMargin: '600px' });
  observer = new MutationObserver(mutations);
  const attributeFilter = revealing(location.href);
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true,
    ...(attributeFilter.length ? { attributes: true, attributeFilter } : {}) });
  track(document.documentElement);
  settle();
}
function stop() {
  generation++;
  for (const key of [...awaiting]) answered(key, null); // the view ends: a passage's sure painting was its last
  calm(); reported = null;
  observer?.disconnect(); observer = null;
  near?.disconnect(); visible?.disconnect();
  clearTimeout(timer); timer = null;
  pending.clear(); inflight.clear(); memo.clear(); plans.clear(); failures.clear(); awaiting.clear(); hideTip();
  seenAwaiting.clear(); held.clear(); inSight.clear();
  sighted = new WeakSet();
  for (const passage of [...stays.keys()]) endStay(passage);
  onscreen?.disconnect(); inView.clear();
  for (const el of tracked) { revert(el); keys.delete(el); }
  tracked.clear(); visibleWords.clear();
}
function update(next, retry = false) {
  if (!next?.settings || !next.revision) return;
  if (!retry && next.revision === config?.revision) return;
  const renew = config && next.revision !== config.revision;
  stop();
  if (renew) { VIEW = newView(); logged = 0; shownContexts.clear(); }
  config = next; start();
}

// Feedback for the heavier/lighter shortcut: a small panel in the corner with the level, a seven-step meter from Off to
// Full and when it ends. In a shadow root, so the page's styles neither reach it nor are touched.
let toastHost = null;
let toastTimer = null;
function showIntensity({ level, until }) {
  if (!toastHost || !toastHost.isConnected) {
    toastHost = document.createElement('div');
    toastHost.setAttribute('data-japanese-weave', 'intensity');
    const root = toastHost.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>
      .box { position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; padding: 10px 14px; border-radius: 10px;
        font: 13px/1.35 system-ui, sans-serif; color: #f8fafc; background: rgba(15, 23, 42, 0.92);
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3); opacity: 0; transform: translateY(6px);
        transition: opacity 0.15s, transform 0.15s; pointer-events: none; }
      .box.on { opacity: 1; transform: none; }
      .title { font-weight: 600; }
      .meter { display: flex; gap: 3px; margin: 6px 0 4px; }
      .meter i { width: 18px; height: 6px; border-radius: 3px; background: rgba(248, 250, 252, 0.2); }
      .meter i.lit { background: #f8fafc; } .meter i.mid { outline: 1px solid rgba(248, 250, 252, 0.6); }
      .meter i.end { width: 10px; } .meter i.end.lit { background: #fbbf24; }
      .ends { display: flex; justify-content: space-between; color: rgba(248, 250, 252, 0.7); font-size: 11px; }
      .note { color: rgba(248, 250, 252, 0.7); font-size: 12px; }
    </style><div class="box"><div class="title"></div><div class="meter">${'<i></i>'.repeat(INTENSITY_LEVELS.length)}</div>
      <div class="ends"><span>Off</span><span>Full</span></div><div class="note"></div></div>`;
    toastHost.box = root.querySelector('.box');
    document.documentElement.append(toastHost);
  }
  const box = toastHost.box;
  const ends = level ? new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  const label = intensityLabel(level);
  box.querySelector('.title').textContent = `Japanese on pages: ${label[0].toUpperCase()}${label.slice(1)}`;
  box.querySelectorAll('.meter i').forEach((cell, i) => {
    const step = INTENSITY_LEVELS[i];
    const lit = level > 0 ? step > 0 && step <= level : level < 0 ? step < 0 && step >= level : false;
    cell.className = lit || step === 0 ? 'lit' : '';
    if (step === 0) cell.classList.add('mid');
    if (Math.abs(step) === INTENSITY_LEVELS.at(-1)) cell.classList.add('end');
  });
  box.querySelector('.note').textContent = level === INTENSITY_OFF ? `No Japanese until ${ends} · Alt+Shift+. turns it back on`
    : `${level ? `Until ${ends} · ` : ''}Alt+Shift+. more, Alt+Shift+, less`;
  box.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.remove('on'), 2500);
}
function reveal(e) {
  const span = swapFor(e);
  if (!span || !on()) return;
  if (e.type === 'keydown' && !['Enter', ' '].includes(e.key)) return;
  e.preventDefault(); e.stopPropagation();
  hideTip();
  // Logged before the flip, while the word is still on the page. Flipping a phrase or sentence asks for its English as a
  // whole, so it is logged (with the word clicked) but is no evidence about one word for the word state.
  if (!showsEnglish(span)) {
    if (swapOf(span) === span) record(span, 'flip');
    logInteraction(span, 'flip', Date.now(), 0);
  }
  toggle(span);
  observer?.takeRecords();
}
chrome.runtime.onMessage.addListener((msg) => {
  if (['config', 'retry'].includes(msg?.type)) update(msg.config, msg.type === 'retry');
  if (msg?.type === 'intensity' && msg.intensity) showIntensity(msg.intensity);
});
document.addEventListener('click', reveal, true);
document.addEventListener('click', clicked, { capture: true, passive: true });
document.addEventListener('mousedown', pressed, { capture: true, passive: true });
document.addEventListener('mouseup', selected, { capture: true, passive: true });
document.addEventListener('keyup', selected, { capture: true, passive: true });
document.addEventListener('keydown', reveal, true);
document.addEventListener('mouseover', armTip, true);
document.addEventListener('focusin', armTip, true);
document.addEventListener('mouseout', disarmTip, true);
document.addEventListener('focusout', disarmTip, true);
window.addEventListener('scroll', repositionTip, { passive: true, capture: true });
window.addEventListener('resize', repositionTip, { passive: true });
document.addEventListener('visibilitychange', seenVisible);
document.addEventListener('visibilitychange', staysOnVisibility);
window.addEventListener('pagehide', () => { for (const passage of [...stays.keys()]) endStay(passage); });
window.addEventListener('pageshow', (e) => { if (e.persisted && observer) { reported = null; settle(); } });
for (const type of ['pointermove', 'pointerdown', 'wheel', 'keydown', 'touchstart']) {
  document.addEventListener(type, noteInput, { capture: true, passive: true });
}
window.addEventListener('online', () => { void send({ type: 'config' }).then((c) => update(c, true)).catch(() => {}); });
// SPA navigation can reuse DOM nodes without changing their text.
let page = location.href;
const navTimer = setInterval(() => {
  if (page !== location.href) { page = location.href; if (config) update(config, true); }
}, 1000);
void send({ type: 'config' }).then(update).catch(() => {});
