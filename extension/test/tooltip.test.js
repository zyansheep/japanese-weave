import { test, expect } from 'bun:test';
import { Window } from 'happy-dom';
import { placeTip, anchorRect, formatTip, createTooltip } from '../src/tooltip.js';

test('placeTip centers above by default, flips below near top, and clamps inside viewport edges', () => {
  const vp = { width: 800, height: 600 };
  const tip = { width: 160, height: 36 };

  // Room above and horizontally centered.
  expect(placeTip({ left: 360, top: 200, right: 440, bottom: 220, width: 80, height: 20 }, tip, vp))
    .toEqual({ left: 320, top: 158, side: 'top' });

  // Too close to the top edge: flips below.
  expect(placeTip({ left: 360, top: 12, right: 440, bottom: 32, width: 80, height: 20 }, tip, vp))
    .toEqual({ left: 320, top: 38, side: 'bottom' });

  // Near the left edge: clamps to margin.
  expect(placeTip({ left: 4, top: 200, right: 24, bottom: 220, width: 20, height: 20 }, tip, vp))
    .toEqual({ left: 8, top: 158, side: 'top' });

  // Near the right edge with a wide sentence translation: clamps inside right margin.
  const wide = { width: 380, height: 52 };
  expect(placeTip({ left: 740, top: 200, right: 780, bottom: 220, width: 40, height: 20 }, wide, vp))
    .toEqual({ left: 412, top: 142, side: 'top' });
});

test('anchorRect chooses the line box closest to the pointer when an inline span wraps', () => {
  const r1 = { left: 600, top: 100, right: 780, bottom: 120, width: 180, height: 20 };
  const r2 = { left: 20, top: 124, right: 140, bottom: 144, width: 120, height: 20 };
  const span = { getClientRects: () => [r1, r2], getBoundingClientRect: () => ({ left: 20, top: 100, right: 780, bottom: 144, width: 760, height: 44 }) };
  expect(anchorRect(span, { x: 60, y: 132 })).toBe(r2);
  expect(anchorRect(span, { x: 650, y: 110 })).toBe(r1);
  expect(anchorRect(span, null)).toBe(r1);
});

test('formatTip splits word glosses into meaning and reading, but keeps sentence translations whole', () => {
  expect(formatTip('now · ima · reading', false)).toEqual({ main: 'now', sub: 'ima · reading' });
  expect(formatTip('only meaning', false)).toEqual({ main: 'only meaning', sub: '' });
  expect(formatTip('First part · second part.', true)).toEqual({ main: 'First part · second part.', sub: '' });
});

test('createTooltip renders in a shadow root, escapes HTML, repositions, and hides when offscreen', async () => {
  const win = new Window({ url: 'https://example.com/page' });
  try {
    Object.defineProperty(win.document.documentElement, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(win.document.documentElement, 'clientHeight', { value: 600, configurable: true });
    const tip = createTooltip(win.document, { mode: 'open' });
    const span = win.document.createElement('span');
    span.className = 'fw-word';
    span.setAttribute('data-tip', '<script>alert(1)</script> · reading');
    let rect = { left: 300, top: 200, right: 360, bottom: 220, width: 60, height: 20 };
    span.getBoundingClientRect = () => rect;
    span.getClientRects = () => [rect];
    win.document.body.append(span);

    expect(tip.show(span, { x: 320, y: 210 })).toBe(true);
    expect(tip.host.getAttribute('data-japanese-weave')).toBe('tooltip');
    const box = tip.root.querySelector('.tip');
    expect(box.classList.contains('on')).toBe(true);
    expect(tip.root.querySelector('.main').textContent).toBe('<script>alert(1)</script>');
    expect(tip.root.querySelector('.sub').textContent).toBe('reading');
    expect(tip.root.querySelector('script')).toBeNull();

    // Reposition follows scroll while onscreen.
    rect = { left: 300, top: 10, right: 360, bottom: 30, width: 60, height: 20 };
    expect(tip.reposition()).toBe(true);
    expect(box.getAttribute('data-side')).toBe('bottom');

    // Offscreen anchor signals hide.
    rect = { left: 300, top: -50, right: 360, bottom: -30, width: 60, height: 20 };
    expect(tip.reposition()).toBe(false);

    // Sentence mark gets .sentence styling without splitting on middle dots.
    const end = win.document.createElement('span');
    end.className = 'fw-word fw-part fw-end';
    end.setAttribute('data-tip', 'Long translated sentence · with a dot.');
    end.getBoundingClientRect = () => ({ left: 100, top: 200, right: 120, bottom: 220, width: 20, height: 20 });
    end.getClientRects = () => [end.getBoundingClientRect()];
    win.document.body.append(end);
    expect(tip.show(end)).toBe(true);
    expect(box.classList.contains('sentence')).toBe(true);
    expect(tip.root.querySelector('.main').textContent).toBe('Long translated sentence · with a dot.');
    expect(tip.root.querySelector('.sub').textContent).toBe('');

    tip.destroy();
    expect(win.document.querySelector('[data-japanese-weave="tooltip"]')).toBeNull();
  } finally {
    await win.happyDOM.close();
  }
});

let hoverRun = 0;

test('hover UX: snappy open, warm hop across words, brief pass-over logs no peek, group particles ignored', async () => {
  const win = new Window({ url: 'https://example.com/hover' });
  const keys = ['chrome', 'document', 'window', 'location', 'MutationObserver', 'IntersectionObserver', 'setInterval'];
  const saved = Object.fromEntries(keys.map((k) => [k, globalThis[k]]));
  class IO {
    constructor(cb, options) { this.cb = cb; this.options = options; this.els = new Set(); }
    observe(el) { this.els.add(el); if (this.options.rootMargin) queueMicrotask(() => { if (this.els.has(el)) this.cb([{ target: el, isIntersecting: true, intersectionRatio: 1 }]); }); }
    unobserve(el) { this.els.delete(el); }
    disconnect() { this.els.clear(); }
  }
  const config = { settings: { enabled: true, newSitesEnabled: true, siteOverrides: {} }, level: 2, revision: 'r1', hasKey: true,
    paused: false, origins: ['<all_urls>'], stage: 3 };
  const sentence = {
    kind: 'sentence', o: 'We eat warm soup.', f: 'w1-mid-w2.', g: 'We eat warm soup.', ctx: 'We eat warm soup.',
    parts: [
      { t: 'w1', word: 'w1', g: 'warm', h: 'h1', status: 'known' },
      { t: '-mid-' },
      { t: 'w2', word: 'w2', g: 'soup', h: 'h2', status: 'active' },
      { t: '.' },
    ],
    words: ['w1', 'w2'], word: 'w2', status: 'active',
  };
  const sent = [];
  const runtime = {
    id: 'fw-hover-test',
    onMessage: { addListener: () => {} },
    sendMessage: async (msg) => {
      sent.push(msg);
      if (msg.type === 'config') return config;
      if (msg.type === 'swaps') return { results: Object.fromEntries(msg.items.map((i) => [i.key, [sentence]])) };
      return { ok: true };
    },
  };
  Object.assign(globalThis, { window: win, document: win.document, location: win.location, MutationObserver: win.MutationObserver,
    IntersectionObserver: IO, setInterval: win.setInterval.bind(win), chrome: { runtime } });
  const wait = (ms = 400) => new Promise((done) => setTimeout(done, ms));
  const user = (e) => Object.defineProperty(e, 'isTrusted', { value: true });
  try {
    win.document.body.innerHTML = '<main><p id="p">First some English text before it. We eat warm soup.</p></main>';
    await import(`../src/content.js?hover=${++hoverRun}`);
    await wait();
    const p = win.document.querySelector('#p');
    const group = p.querySelector('.fw-group');
    const [w1, w2] = [...p.querySelectorAll('.fw-part')];
    expect(group).toBeTruthy();
    expect(w1.textContent).toBe('w1');
    expect(w2.textContent).toBe('w2');

    // Hovering raw text inside .fw-group (particles between words) never opens a group tooltip.
    group.dispatchEvent(user(new win.MouseEvent('mouseover', { bubbles: true })));
    await wait(450);
    expect(group.classList.contains('fw-tip')).toBe(false);
    group.dispatchEvent(user(new win.MouseEvent('mouseout', { bubbles: true })));

    // Cold hover opens promptly (~300ms); leaving quickly (<250ms open) does not record a false peek.
    w1.dispatchEvent(user(new win.MouseEvent('mouseover', { bubbles: true, clientX: 50, clientY: 50 })));
    await wait(360);
    expect(w1.classList.contains('fw-tip')).toBe(true);
    expect(win.document.querySelector('[data-japanese-weave="tooltip"]')).toBeTruthy();
    w1.dispatchEvent(user(new win.MouseEvent('mouseout', { bubbles: true })));
    expect(w1.classList.contains('fw-tip')).toBe(false);
    expect(sent.filter((m) => m.type === 'event' && m.event === 'peek')).toEqual([]);
    expect(sent.filter((m) => m.type === 'interaction' && m.kind === 'peek')).toEqual([]);

    // Warm hop onto adjacent word opens much faster than cold delay (~70ms) and logs peek once read.
    w2.dispatchEvent(user(new win.MouseEvent('mouseover', { bubbles: true, clientX: 90, clientY: 50 })));
    await wait(140);
    expect(w2.classList.contains('fw-tip')).toBe(true);
    await wait(300);
    w2.dispatchEvent(user(new win.MouseEvent('mouseout', { bubbles: true })));
    await wait(20);
    expect(sent.filter((m) => m.type === 'event' && m.event === 'peek').map((m) => m.word)).toEqual(['w2']);
    expect(sent.filter((m) => m.type === 'interaction' && m.kind === 'peek').map((m) => m.word)).toEqual(['w2']);
  } finally {
    await win.happyDOM.close();
    Object.assign(globalThis, saved);
  }
}, 30000);
