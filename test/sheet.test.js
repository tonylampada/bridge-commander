'use strict';
// ui/js/sheet.js — the chat composer as a bottom sheet. How it looks is a
// screenshot's problem; this is the arithmetic underneath: how tall a drag may
// make it, where a release comes to rest, when it is one line and when it is
// two rows, and when the phone's keyboard counts as up. Then the same rules
// driven through a fake DOM — the grabber, the field's focus, the viewport.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MOD = pathToFileURL(path.join(__dirname, '..', 'ui', 'js', 'sheet.js')).href;

// ---- the rules, on their own -------------------------------------------------

test('a drag: any height between the floor and 100px short of the panel', async () => {
  const { dragHeight, sheetMax, SHEET } = await import(MOD);
  assert.equal(sheetMax(755), 655);                       // the chat above always keeps its head and a line of feed
  assert.equal(dragHeight(79, 221, 755), 300);            // where it started plus how far up
  assert.equal(dragHeight(300, -100, 755), 200);          // and back down
  assert.equal(dragHeight(79, 5000, 755), 655);           // never over the header
  assert.equal(dragHeight(300, -5000, 755), SHEET.MIN);   // never shorter than its own controls
  assert.equal(dragHeight(79, 100.6, 755), 180);          // whole pixels
  assert.equal(sheetMax(100), SHEET.MIN);                 // a panel too short to honour both: the floor wins
});

test('a release near 40, 60 or 85% of the panel takes the stop; anywhere else stays put', async () => {
  const { settle } = await import(MOD);
  const H = 1000;
  for (const [h, want] of [[400, 400], [385, 400], [419, 400], [600, 600], [590, 600], [850, 850], [868, 850]]) {
    assert.deepEqual(settle({ h, panelH: H, moved: true, manual: true }), { manual: true, h: want }, String(h));
  }
  for (const h of [300, 379, 421, 500, 725, 900]) {
    assert.deepEqual(settle({ h, panelH: H, moved: true, manual: true }), { manual: true, h }, String(h));   // soft stops, not a grid
  }
  // the stops are the PANEL's: a 755px phone panel and a 500px side panel have their own
  assert.deepEqual(settle({ h: 460, panelH: 755, moved: true, manual: true }), { manual: true, h: 453 });
  assert.deepEqual(settle({ h: 300, panelH: 500, moved: true, manual: true }), { manual: true, h: 300 });
  assert.deepEqual(settle({ h: 290, panelH: 500, moved: true, manual: true }), { manual: true, h: 300 });
});

test('a release too short to be worth keeping goes back to resting', async () => {
  const { settle } = await import(MOD);
  assert.equal(settle({ h: 149, panelH: 755, moved: true, manual: true }).manual, false);
  assert.equal(settle({ h: 96, panelH: 755, moved: true, manual: true }).manual, false);
  assert.equal(settle({ h: 150, panelH: 755, moved: true, manual: true }).manual, true);
});

test('a tap on the grabber toggles: resting → 60% of the panel → resting', async () => {
  const { settle } = await import(MOD);
  assert.deepEqual(settle({ h: 0, panelH: 755, moved: false, manual: false }), { manual: true, h: 453 });
  assert.deepEqual(settle({ h: 453, panelH: 755, moved: false, manual: true }), { manual: false, h: 453 });
  assert.deepEqual(settle({ h: 640, panelH: 755, moved: false, manual: true }), { manual: false, h: 640 });   // from wherever he had dragged it
});

test('one line only when there is nothing to show and nothing going on', async () => {
  const { isCompact } = await import(MOD);
  const rest = { value: '', atts: 0, focus: false, mic: 'idle', manual: false };
  assert.equal(isCompact(rest), true);
  assert.equal(isCompact({ ...rest, mic: undefined }), true);       // a board with no mic is at rest too
  assert.equal(isCompact({ ...rest, value: 'a' }), false);
  assert.equal(isCompact({ ...rest, atts: 1 }), false);             // a staged file needs its row of chips
  assert.equal(isCompact({ ...rest, focus: true }), false);
  assert.equal(isCompact({ ...rest, manual: true }), false);
  for (const mic of ['rec', 'busy', 'failed', 'done']) assert.equal(isCompact({ ...rest, mic }), false, mic);
});

test('the field grows to six lines of its own type, and the percentage is of the panel', async () => {
  const { fieldMax, sheetPct } = await import(MOD);
  assert.equal(fieldMax(28, 44), 184);     // phone: 20px text on a 28px line
  assert.equal(fieldMax(26, 44), 174);     // desktop: 18px on 26px
  assert.equal(fieldMax(26), 174);
  assert.equal(sheetPct(453, 755), '60%');
  assert.equal(sheetPct(300, 500), '60%');
  assert.equal(sheetPct(300, 0), '');
});

test('the keyboard is up when the visible viewport has lost more than a browser bar', async () => {
  const { keyboardUp, viewportTracker } = await import(MOD);
  assert.equal(keyboardUp(844, 844), false);
  assert.equal(keyboardUp(760, 844), false);          // Safari's URL bar coming and going
  assert.equal(keyboardUp(508, 844), true);
  const read = viewportTracker();
  assert.deepEqual(read({ width: 390, height: 664, offsetTop: 0, scale: 1 }), { height: 664, top: 0, kb: false });
  assert.deepEqual(read({ width: 390, height: 750, offsetTop: 0, scale: 1 }), { height: 750, top: 0, kb: false });   // the bars collapsed: a new "full"
  assert.deepEqual(read({ width: 390, height: 414, offsetTop: 120, scale: 1 }), { height: 414, top: 120, kb: true });
  assert.equal(read({ width: 390, height: 300, offsetTop: 0, scale: 1.6 }), null);                                  // pinch-zoomed: says nothing
  assert.deepEqual(read({ width: 390, height: 750, offsetTop: 0, scale: 1 }), { height: 750, top: 0, kb: false });
  // the phone turned: the tallest portrait viewport is not this orientation's "full"
  assert.deepEqual(read({ width: 844, height: 340, offsetTop: 0, scale: 1 }), { height: 340, top: 0, kb: false });
  assert.deepEqual(read({ width: 844, height: 150, offsetTop: 0 }), { height: 150, top: 0, kb: true });
});

// ---- the page, as far as sheet.js can tell ------------------------------------

function el(extra = {}) {
  const n = {
    dataset: {}, listeners: {}, value: '', disabled: false, textContent: '', offsetHeight: 0, scrollHeight: 0,
    classes: new Set(), props: {}, focused: 0,
    style: { setProperty(k, v) { n.props[k] = v; } },
    classList: { add: (c) => n.classes.add(c), remove: (c) => n.classes.delete(c) },
    addEventListener(ev, fn) { (n.listeners[ev] ||= []).push(fn); },
    fire(ev, e = {}) { for (const fn of n.listeners[ev] || []) fn(e); return e; },
    setPointerCapture() {},
    focus() { n.focused++; n.fire('focus'); },
    ...extra,
  };
  return n;
}
// A phone's chat panel (755px) with a resting sheet (79px) in it.
async function page(over = {}) {
  const { mountSheet } = await import(MOD);
  const panel = el({ offsetHeight: 755 });
  const sheet = el({ offsetHeight: 79 });
  const grab = el(), pctEl = el(), input = el({ scrollHeight: 44 });
  const st = { atts: 0, cansend: false };
  const ctl = mountSheet({ panel, sheet, grab, pctEl, input, state: () => st, ...over });
  const press = (y) => grab.fire('pointerdown', { clientY: y, pointerId: 1, preventDefault() {} });
  const move = (y) => grab.fire('pointermove', { clientY: y, pointerId: 1 });
  const lift = () => grab.fire('pointerup', { pointerId: 1 });
  return { panel, sheet, grab, pctEl, input, st, ctl, press, move, lift, ds: panel.dataset };
}

test('mounted: at rest it is one line, nothing to send, and the field is one control tall', async () => {
  const p = await page();
  assert.deepEqual({ ...p.ds }, { manual: '0', compact: '1', fill: '0', cansend: '0' });
  assert.equal(p.input.style.height, '44px');
  assert.equal(p.ctl.manual, false);
});

test('the field: focus opens the sheet to two rows, blur with nothing typed closes it', async () => {
  const p = await page();
  p.input.fire('focus');
  assert.equal(p.ds.compact, '0');
  p.input.fire('blur');
  assert.equal(p.ds.compact, '1');
  p.input.value = 'olá';
  p.st.cansend = true;
  p.ctl.sync();
  assert.equal(p.ds.compact, '0');                     // text keeps it open, focused or not
  assert.equal(p.ds.cansend, '1');
});

test('the field grows with its text and stops at six lines', async () => {
  const p = await page();
  p.input.value = 'x';
  p.input.scrollHeight = 96;
  p.ctl.sync();
  assert.equal(p.input.style.height, '96px');
  p.input.scrollHeight = 900;
  p.ctl.sync();
  assert.equal(p.input.style.height, '174px');         // six 26px lines in a 44px control (no computed style here)
});

test('a staged file opens the sheet; a take opens it and gives the field the whole height', async () => {
  const p = await page();
  p.st.atts = 1;
  p.ctl.sync();
  assert.equal(p.ds.compact, '0');
  assert.equal(p.ds.fill, '0');
  p.st.atts = 0;
  p.ds.mic = 'rec';                                    // mic.js writes this, then calls sync
  p.ctl.sync();
  assert.equal(p.ds.compact, '0');
  assert.equal(p.ds.fill, '1');
  assert.equal(p.input.style.height, '');              // the layout sizes it now, not its text
  p.ds.mic = 'idle';
  p.ctl.sync();
  assert.equal(p.ds.compact, '1');
  assert.equal(p.ds.fill, '0');
});

test('drag the grabber: the sheet follows the finger, shows the percentage, and keeps the height', async () => {
  const p = await page();
  p.press(700);
  p.move(698);                                         // inside the slop: still a tap
  assert.equal(p.ds.manual, '0');
  assert.equal(p.sheet.classes.has('sizing'), false);
  p.move(500);                                         // 200px up from a 79px sheet
  assert.equal(p.ds.manual, '1');
  assert.equal(p.ds.fill, '1');
  assert.equal(p.ds.compact, '0');
  assert.equal(p.panel.props['--sheet-h'], '279px');
  assert.equal(p.pctEl.textContent, '37%');
  assert.equal(p.sheet.classes.has('sizing'), true);   // no height animation under the finger
  p.move(520);
  assert.equal(p.panel.props['--sheet-h'], '259px');
  p.lift();
  assert.equal(p.sheet.classes.has('sizing'), false);
  assert.equal(p.ctl.manual, true);
  assert.equal(p.ctl.height, 259);                     // nowhere near a stop: exactly where he left it
  p.move(100);                                         // the finger is gone: a stray move is nobody's
  assert.equal(p.ctl.height, 259);
});

test('drag to near a stop: it settles on the stop, measured against the panel', async () => {
  const p = await page();
  p.press(700);
  p.move(315);                                         // 79 + 385 = 464, within 20px of 60% of 755 (453)
  assert.equal(p.ctl.height, 464);
  p.lift();
  assert.equal(p.ctl.height, 453);
  assert.equal(p.panel.props['--sheet-h'], '453px');
  // a desktop side panel of another height has its own stops
  const d = await page();
  d.panel.offsetHeight = 500;
  d.press(450);
  d.move(240);                                         // 289 → near 60% of 500
  d.lift();
  assert.equal(d.ctl.height, 300);
});

test('drag past the top: it stops 100px short of the panel; drag it shut: back to resting', async () => {
  const p = await page();
  p.press(700);
  p.move(-400);
  assert.equal(p.ctl.height, 655);
  p.lift();
  assert.equal(p.ctl.manual, true);
  p.sheet.offsetHeight = 655;
  p.press(60);
  p.move(700);                                         // all the way down
  assert.equal(p.ctl.height, 96);
  p.lift();
  assert.equal(p.ctl.manual, false);
  assert.equal(p.ds.manual, '0');
  assert.equal(p.ds.compact, '1');
});

test('tap the grabber: up to 60% of the panel, tap again: down', async () => {
  const p = await page();
  p.press(700); p.lift();
  assert.equal(p.ds.manual, '1');
  assert.equal(p.panel.props['--sheet-h'], '453px');
  p.press(300); p.lift();
  assert.equal(p.ds.manual, '0');
  assert.equal(p.ds.compact, '1');
});

test('a pointer cancelled mid-drag settles like a release, and a right-click is not a drag', async () => {
  const p = await page();
  p.press(700);
  p.move(400);
  p.grab.fire('pointercancel', { pointerId: 1 });
  assert.equal(p.sheet.classes.has('sizing'), false);
  assert.equal(p.ctl.height, 379);
  const q = await page();
  q.grab.fire('pointerdown', { clientY: 700, pointerId: 1, button: 2, preventDefault() {} });
  q.move(300);
  q.lift();
  assert.equal(q.ds.manual, '0');
});

test('sent: reset puts a dragged sheet back to resting', async () => {
  const p = await page();
  p.press(700); p.move(300); p.lift();
  assert.equal(p.ds.manual, '1');
  p.ctl.reset();
  assert.equal(p.ds.manual, '0');
  assert.equal(p.ds.fill, '0');
});

test('a press on a control keeps the field focused; a press in the field is the field\'s', async () => {
  const p = await page();
  const on = (hit) => p.sheet.fire('mousedown', { target: { closest: (sel) => (hit ? sel.includes('textarea') : false) }, prevented: false, preventDefault() { this.prevented = true; } });
  assert.equal(on(false).prevented, true);             // ↑, the mic, the grabber: the keyboard stays
  assert.equal(on(true).prevented, false);             // the textarea places its own caret
});

test('a tap on the sheet\'s empty space starts typing — unless a take is on or there is nobody to write to', async () => {
  const p = await page();
  const tap = (inside, on) => p.sheet.fire('click', { target: { closest: (sel) => (sel === '.sheet-shell' ? inside : on) } });
  tap(true, false);
  assert.equal(p.input.focused, 1);
  tap(true, true);                                     // on a button, a chip, the mirror
  tap(false, false);                                   // on the grabber or a note
  assert.equal(p.input.focused, 1);
  p.ds.mic = 'rec';
  tap(true, false);
  assert.equal(p.input.focused, 1);
  p.ds.mic = 'idle';
  p.input.disabled = true;
  tap(true, false);
  assert.equal(p.input.focused, 1);
});

test('nothing to mount on: null, and nothing thrown', async () => {
  const { mountSheet, followViewport } = await import(MOD);
  assert.equal(mountSheet({}), null);
  assert.equal(followViewport({}), null);              // a browser with no visualViewport keeps the page as it is
});

test('the viewport: the page is told its visible height, where it starts, and whether the keyboard is up', async () => {
  const { followViewport } = await import(MOD);
  const vv = el({ width: 390, height: 664, offsetTop: 0, scale: 1 });
  const root = el(), body = el(), win = el();
  followViewport({ vv, root, body, win });
  assert.deepEqual(root.props, { '--vvh': '664px', '--vvt': '0px' });
  assert.equal(body.dataset.kb, '0');
  Object.assign(vv, { height: 330, offsetTop: 96 });   // the keyboard, and iOS sliding the page up under it
  vv.fire('resize');
  assert.deepEqual(root.props, { '--vvh': '330px', '--vvt': '96px' });
  assert.equal(body.dataset.kb, '1');
  Object.assign(vv, { offsetTop: 0 });
  vv.fire('scroll');
  assert.equal(root.props['--vvt'], '0px');
  Object.assign(vv, { height: 664 });
  win.fire('resize');
  assert.equal(body.dataset.kb, '0');
});
