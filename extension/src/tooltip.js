// Floating gloss tooltip in a closed shadow root (top layer via Popover API where supported), so host pages cannot
// clip it with overflow:hidden, trap it in a stacking context, or bleed styles into it. Pure geometry helpers are
// exported for unit tests.

export const TIP_GAP = 6;
export const TIP_MARGIN = 8;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Places a tooltip box of size `tip` relative to `anchor` within `viewport`: centered horizontally and clamped inside
// margins; above the anchor by default, flipping below when there is not enough room above and below is better.
export function placeTip(anchor, tip, viewport, { gap = TIP_GAP, margin = TIP_MARGIN } = {}) {
  const vw = Math.max(viewport.width || 0, tip.width + margin * 2);
  const vh = Math.max(viewport.height || 0, tip.height + margin * 2);
  const above = anchor.top - gap - tip.height;
  const below = anchor.bottom + gap;
  const fitsAbove = above >= margin;
  const fitsBelow = below + tip.height <= vh - margin;
  const spaceAbove = anchor.top - margin;
  const spaceBelow = vh - margin - anchor.bottom;
  const side = fitsAbove || (!fitsBelow && spaceAbove >= spaceBelow) ? 'top' : 'bottom';
  const rawTop = side === 'top' ? above : below;
  const top = clamp(rawTop, margin, Math.max(margin, vh - margin - tip.height));
  const rawLeft = anchor.left + anchor.width / 2 - tip.width / 2;
  const left = clamp(rawLeft, margin, Math.max(margin, vw - margin - tip.width));
  return { left: Math.round(left), top: Math.round(top), side };
}

// For an inline span wrapped across multiple lines, pick the line fragment under or nearest to `point` ({ x, y }).
export function anchorRect(span, point = null) {
  const rects = Array.from(span.getClientRects?.() || []).filter((r) => r.width > 0 || r.height > 0);
  if (!rects.length) return span.getBoundingClientRect();
  if (rects.length === 1 || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return rects[0];
  let best = rects[0];
  let bestDist = Infinity;
  for (const r of rects) {
    const dx = point.x < r.left ? r.left - point.x : point.x > r.right ? point.x - r.right : 0;
    const dy = point.y < r.top ? r.top - point.y : point.y > r.bottom ? point.y - r.bottom : 0;
    const d = dx * dx + dy * dy;
    if (d < bestDist) { bestDist = d; best = r; }
  }
  return best;
}

// Splits a single-word gloss ("meaning · romaji · kana") into its primary meaning and muted reading line. Sentence
// translations stay a single block so punctuation inside the English is never split.
export function formatTip(text, isSentence = false) {
  const raw = String(text || '').trim();
  if (!raw || isSentence) return { main: raw, sub: '' };
  const sep = raw.indexOf(' · ');
  if (sep === -1) return { main: raw, sub: '' };
  return { main: raw.slice(0, sep), sub: raw.slice(sep + 3) };
}

const STYLE = `
  :host { all: initial; }
  .tip {
    position: fixed;
    left: 0;
    top: 0;
    z-index: 2147483647;
    box-sizing: border-box;
    max-width: min(320px, calc(100vw - 16px));
    padding: 5px 9px;
    border-radius: 7px;
    font: 12.5px/1.4 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    color: #f8fafc;
    background: rgba(20, 22, 26, 0.94);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 8px 24px -4px rgba(0, 0, 0, 0.36), 0 2px 6px rgba(0, 0, 0, 0.22);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    pointer-events: none;
    white-space: normal;
    overflow-wrap: break-word;
    opacity: 0;
    transform: translateY(3px) scale(0.98);
    transition: opacity 0.12s ease, transform 0.12s ease;
    visibility: hidden;
  }
  .tip[data-side="bottom"] { transform: translateY(-3px) scale(0.98); }
  .tip.sentence { max-width: min(380px, calc(100vw - 16px)); padding: 6px 10px; }
  .tip.on { opacity: 1; transform: none; visibility: visible; }
  .main { font-weight: 500; }
  .sub { color: rgba(248, 250, 252, 0.68); font-size: 11.5px; margin-top: 1px; }
  .sub:empty { display: none; }
  @media (prefers-reduced-motion: reduce) {
    .tip { transition: none; transform: none; }
  }
`;

const HOST_CSS = 'position:fixed;inset:0;width:0;height:0;margin:0;padding:0;border:0;background:transparent;overflow:visible;pointer-events:none;z-index:2147483647;';

export function createTooltip(doc, { mode = 'closed' } = {}) {
  let host = null;
  let root = null;
  let box = null;
  let mainEl = null;
  let subEl = null;
  let current = null; // { span, point }

  function ensure() {
    if (host && host.isConnected) return true;
    if (!doc?.documentElement) return false;
    host = doc.createElement('div');
    host.setAttribute('data-japanese-weave', 'tooltip');
    host.style.cssText = HOST_CSS;
    if (typeof host.showPopover === 'function') host.setAttribute('popover', 'manual');
    root = host.attachShadow({ mode });
    root.innerHTML = `<style>${STYLE}</style><div class="tip" role="tooltip"><div class="main"></div><div class="sub"></div></div>`;
    box = root.querySelector('.tip');
    mainEl = root.querySelector('.main');
    subEl = root.querySelector('.sub');
    doc.documentElement.append(host);
    return true;
  }

  function openLayer() {
    if (!host || typeof host.showPopover !== 'function') return;
    try {
      if (!host.matches?.(':popover-open')) host.showPopover();
    } catch { /* unsupported or detached */ }
  }

  function closeLayer() {
    if (!host || typeof host.hidePopover !== 'function') return;
    try {
      if (host.matches?.(':popover-open')) host.hidePopover();
    } catch { /* unsupported or already closed */ }
  }

  function viewport() {
    const win = doc.defaultView;
    return {
      width: doc.documentElement?.clientWidth || win?.innerWidth || 0,
      height: doc.documentElement?.clientHeight || win?.innerHeight || 0,
    };
  }

  function offscreen(rect, vp) {
    if (!vp.width || !vp.height) return false;
    if (rect.width === 0 && rect.height === 0 && rect.left === 0 && rect.top === 0) return false;
    return rect.bottom < 0 || rect.top > vp.height || rect.right < 0 || rect.left > vp.width;
  }

  function position(span, point) {
    const vp = viewport();
    const anchor = anchorRect(span, point);
    if (offscreen(anchor, vp)) return false;
    const size = box.getBoundingClientRect();
    const { left, top, side } = placeTip(anchor, { width: size.width, height: size.height }, vp);
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
    box.setAttribute('data-side', side);
    return true;
  }

  function show(span, point = null) {
    const text = span?.getAttribute('data-tip') || '';
    if (!text || !ensure()) return false;
    const isSentence = span.classList.contains('fw-end');
    const { main, sub } = formatTip(text, isSentence);
    mainEl.textContent = main;
    subEl.textContent = sub;
    box.classList.toggle('sentence', isSentence);
    box.classList.remove('on');
    openLayer();
    current = { span, point };
    if (!position(span, point)) { hide(); return false; }
    // Force layout before adding .on so the transition animates from the placed side.
    void box.offsetWidth;
    box.classList.add('on');
    return true;
  }

  function reposition() {
    if (!current || !box || !current.span.isConnected) return false;
    return position(current.span, null);
  }

  function hide() {
    current = null;
    if (box) box.classList.remove('on');
    closeLayer();
  }

  function destroy() {
    hide();
    host?.remove();
    host = root = box = mainEl = subEl = null;
  }

  return { show, reposition, hide, destroy, get host() { return host; }, get root() { return root; } };
}
