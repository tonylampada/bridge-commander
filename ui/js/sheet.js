// sheet.js — the chat composer is a bottom sheet.
//
// One component for the keyboard and the voice: the field he types in, the
// microphone in the middle, attach on one side and send on the other, under a
// grabber. At rest it is one line. It grows with the text, lifts to half the
// panel while he dictates (mic.js), and he can drag it to any height he likes.
//
// What is in here is the part a screenshot cannot check — how tall the sheet
// is allowed to be, where a drag comes to rest, when it is one line and when it
// is two rows, and whether the phone's keyboard is up. Those are pure functions
// at the top; `mountSheet` and `followViewport` below wire them to the page and
// take every element as an argument, so a test drives them with a fake DOM.
//
// **Every height is measured against the chat panel, never the window**: on a
// desktop the chat is a side panel, and on a phone the panel is what is left
// above the keyboard.

export const SHEET = {
  MIN: 96,                  // the shortest a drag can leave it
  HEADROOM: 100,            // what the chat above always keeps: its head and a line of feed (app.css)
  REST_BELOW: 150,          // released shorter than this, it goes back to resting
  STOPS: [0.4, 0.6, 0.85],  // soft stops, as fractions of the panel
  SNAP: 20,                 // how close to a stop a release has to be to take it
  SLOP: 4,                  // a press that moves less than this is a tap
  TAP: 0.6,                 // where a tap on the grabber lifts it to
  LINES: 6,                 // the field grows with its text up to this many lines
  KEYBOARD: 180,            // the visible viewport lost this much: the keyboard is up
};

// The tallest the sheet may be in a panel this tall.
export function sheetMax(panelH) {
  return Math.max(SHEET.MIN, Math.round(panelH) - SHEET.HEADROOM);
}

// The height under the finger: where it started plus how far it was dragged up.
export function dragHeight(startH, dy, panelH) {
  return Math.round(Math.max(SHEET.MIN, Math.min(sheetMax(panelH), startH + dy)));
}

// Where a press on the grabber comes to rest. A tap toggles: resting → 60% of
// the panel, anything he had set → resting. A drag keeps the height he left it
// at, unless that is close to a stop (it takes the stop) or too short to be
// worth keeping (it rests).
export function settle({ h, panelH, moved, manual }) {
  if (!moved) return manual ? { manual: false, h } : { manual: true, h: Math.round(panelH * SHEET.TAP) };
  if (h < SHEET.REST_BELOW) return { manual: false, h };
  for (const f of SHEET.STOPS) if (Math.abs(h - panelH * f) < SHEET.SNAP) return { manual: true, h: Math.round(panelH * f) };
  return { manual: true, h };
}

// One line — attach, field, mic, send in a row — only when there is nothing to
// show and nothing going on. Otherwise the field has a row of its own and the
// controls sit under it.
export function isCompact({ value, atts, focus, mic, manual }) {
  return !value && !atts && !focus && (mic || 'idle') === 'idle' && !manual;
}

// The field's tallest self-grown height: LINES lines, plus what centres one
// line in a control-height row.
export function fieldMax(lineH, ctl = 44) {
  return Math.round(lineH * SHEET.LINES + (ctl - lineH));
}

export function sheetPct(h, panelH) {
  return panelH > 0 ? Math.round(h / panelH * 100) + '%' : '';
}

export function keyboardUp(height, full) {
  return height < full - SHEET.KEYBOARD;
}

// The visible viewport, read over time. `full` is the tallest it has been at
// this width — the screen with no keyboard — and a turn of the phone starts the
// measure again. A pinch-zoomed viewport says nothing about the keyboard: null.
export function viewportTracker() {
  let full = 0, lastW = 0;
  return ({ width, height, offsetTop, scale }) => {
    if (Math.abs((scale == null ? 1 : scale) - 1) > 0.01) return null;
    if (width !== lastW) { lastW = width; full = 0; }
    full = Math.max(full, height);
    return { height, top: offsetTop || 0, kb: keyboardUp(height, full) };
  };
}

// panel: the chat panel (#chat) — every state lands on it as data-*, and the
// CSS does the rest. sheet: the composer. grab, pctEl: the grabber and the
// percentage it shows while dragged. input: the textarea. state(): what only
// the chat knows — { atts, cansend }.
export function mountSheet({ panel, sheet, grab, pctEl, input, state }) {
  if (!panel || !sheet || !input) return null;
  const S = { manual: false, h: 0, focus: false };

  function sync() {
    const st = (state && state()) || {};
    const mic = panel.dataset.mic || 'idle';
    const compact = isCompact({ value: input.value, atts: st.atts, focus: S.focus, mic, manual: S.manual });
    const fill = S.manual || mic !== 'idle';
    panel.dataset.manual = S.manual ? '1' : '0';
    panel.dataset.compact = compact ? '1' : '0';
    panel.dataset.fill = fill ? '1' : '0';
    panel.dataset.cansend = st.cansend ? '1' : '0';
    if (panel.style && panel.style.setProperty) panel.style.setProperty('--sheet-h', S.h + 'px');
    // The field grows with its text, unless the layout is giving it a height.
    if (!input.style) return;
    if (fill) { input.style.height = ''; return; }
    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(input) : null;
    const lh = (cs && parseFloat(cs.lineHeight)) || 26;
    const ctl = (cs && parseFloat(cs.minHeight)) || 44;
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight || ctl, fieldMax(lh, ctl)) + 'px';
  }

  input.addEventListener('focus', () => { S.focus = true; sync(); });
  input.addEventListener('blur', () => { S.focus = false; sync(); });

  // A tap on a control must not cost the field its focus, or the keyboard
  // drops from under the finger that was about to press send.
  sheet.addEventListener('mousedown', (e) => {
    const t = e.target;
    if (t && t.closest && !t.closest('textarea, input, #chat-slash')) e.preventDefault();
  });
  // The whole sheet is the field: a tap on its empty space starts typing.
  sheet.addEventListener('click', (e) => {
    const t = e.target;
    if (!t || !t.closest || !t.closest('.sheet-shell')) return;
    if (t.closest('button, textarea, input, a, .att-chip, .dict-mirror')) return;
    if ((panel.dataset.mic || 'idle') !== 'idle' || input.disabled) return;
    try { input.focus({ preventScroll: true }); } catch (err) {}
  });

  // The grabber: drag to any height, soft stops on release, tap to toggle.
  if (grab) {
    let d = null;
    grab.addEventListener('pointerdown', (e) => {
      if (e.button) return;                        // the primary button, or a finger
      if (e.preventDefault) e.preventDefault();
      try { grab.setPointerCapture(e.pointerId); } catch (err) {}
      d = { y: e.clientY, h: sheet.offsetHeight, moved: false };
    });
    grab.addEventListener('pointermove', (e) => {
      if (!d) return;
      const dy = d.y - e.clientY;
      if (!d.moved && Math.abs(dy) > SHEET.SLOP) { d.moved = true; sheet.classList.add('sizing'); }
      if (!d.moved) return;
      S.manual = true;
      S.h = dragHeight(d.h, dy, panel.offsetHeight);
      if (pctEl) pctEl.textContent = sheetPct(S.h, panel.offsetHeight);
      sync();
    });
    const up = () => {
      if (!d) return;
      const r = settle({ h: S.h, panelH: panel.offsetHeight, moved: d.moved, manual: S.manual });
      d = null;
      sheet.classList.remove('sizing');
      S.manual = r.manual;
      S.h = r.h;
      sync();
    };
    grab.addEventListener('pointerup', up);
    grab.addEventListener('pointercancel', up);
  }

  sync();
  return {
    sync,
    // back to resting: a message was sent
    reset() { S.manual = false; sync(); },
    get manual() { return S.manual; },
    get height() { return S.h; },
  };
}

// The phone's keyboard. iOS does not resize the page for it: it slides the
// page up under a viewport that got shorter, and the top of the chat leaves the
// screen. So while the keyboard is up the page is pinned to the VISIBLE
// viewport (app.css reads --vvh / --vvt off the root and data-kb off the body),
// which puts the sheet on top of the keyboard and keeps the header in sight.
// With the keyboard down nothing is set that the page's own layout would read.
export function followViewport({ vv, root, body, win }) {
  if (!vv || !root || !body) return null;
  const read = viewportTracker();
  const fit = () => {
    const v = read(vv);
    if (!v) return;
    root.style.setProperty('--vvh', v.height + 'px');
    root.style.setProperty('--vvt', v.top + 'px');
    body.dataset.kb = v.kb ? '1' : '0';
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  if (win && win.addEventListener) win.addEventListener('resize', fit);
  fit();
  return fit;
}
