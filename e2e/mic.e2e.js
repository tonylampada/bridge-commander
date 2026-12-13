#!/usr/bin/env node
// composer e2e — the chat composer as a bottom sheet, typed into and dictated
// into, end to end in a real browser: the dev playground serving this
// worktree's UI, Chromium's fake microphone (a tone — no audio file needed),
// and a scripted engine behind /api/stt that answers with more words the more
// audio it is sent. Once as a phone (390px, touch), once at a desktop size,
// where the chat is a side panel.
//
//   node e2e/mic.e2e.js
//
// What only a browser can say: that the resting row lines up, that the sheet is
// sized against the CHAT PANEL, where a drag settles, that a real AudioContext
// writes live text into the field's own box, that ■ leaves the textarea focused
// with the caret after the piece, and that the page follows a shrinking
// viewport the way it must when a phone's keyboard comes up.
//
// Like runsnippet.e2e.js it drives the browser with Playwright, which this repo
// does not ship. It is found wherever Node can resolve it, or where
// PLAYWRIGHT_MODULE points:
//
//   PLAYWRIGHT_MODULE=/path/to/node_modules/playwright node e2e/mic.e2e.js
'use strict';

const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const { createDevServer } = require(path.join(__dirname, '..', 'dev', 'ui-server.js'));

function loadPlaywright() {
  for (const id of [process.env.PLAYWRIGHT_MODULE, 'playwright', 'playwright-core'].filter(Boolean)) {
    try { return require(id); } catch (e) {}
  }
  console.error('playwright not found — install it anywhere and point PLAYWRIGHT_MODULE at it');
  process.exit(2);
}

let passed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✔ ' + name); }
  catch (e) { console.error('  ✖ ' + name); throw e; }
}

// The engine: two words for every second of 16 kHz WAV it is handed, so a
// longer recording is a longer transcript and the final (the whole take) is
// never one of the previews. Every answer is kept, in order.
const WORDS = 'um dois três quatro cinco seis sete oito nove dez onze doze treze catorze quinze dezesseis dezessete dezoito dezenove vinte'.split(' ');
function startEngine() {
  const answers = [];
  const server = http.createServer((req, res) => {
    let bytes = 0;
    req.on('data', (d) => { bytes += d.length; });
    req.on('end', () => {
      const text = WORDS.slice(0, Math.min(WORDS.length, Math.max(1, Math.floor(bytes / 32000 * 2)))).join(' ');
      answers.push({ bytes, text, type: req.headers['content-type'] || '' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, answers, url: 'http://127.0.0.1:' + server.address().port })));
}

const micState = (page) => page.evaluate(() => document.getElementById('chat-mic').dataset.state);
const ui = (page) => page.evaluate(() => document.getElementById('chat').dataset.mic);
const waitUi = (page, ...want) => page.waitForFunction((w) => w.includes(document.getElementById('chat').dataset.mic), want, { timeout: 15000 });
const waitState = (page, ...states) => page.waitForFunction((want) => want.includes(document.getElementById('chat-mic').dataset.state), states, { timeout: 15000 });
const liveText = (page) => page.evaluate(() => document.querySelector('.dict-live').textContent);
const composer = (page) => page.evaluate(() => {
  const i = document.getElementById('chat-input');
  return { value: i.value, caret: [i.selectionStart, i.selectionEnd], focused: document.activeElement === i };
});
// [left, top, width, height] of each selector, rounded
const boxes = (page, sels) => page.evaluate((ss) => Object.fromEntries(ss.map((s) => {
  const b = document.querySelector(s).getBoundingClientRect();
  return [s, [b.left, b.top, b.width, b.height].map(Math.round)];
})), sels);
const flags = (page) => page.evaluate(() => ({ ...document.getElementById('chat').dataset }));
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} is not within ${tol} of ${b}`);

// Press the grabber, move, release — a mouse here; the sheet listens for
// pointer events, which a finger and a mouse both are.
async function drag(page, toY, { steps = 6 } = {}) {
  const g = (await boxes(page, ['#chat-grab']))['#chat-grab'];
  const x = g[0] + g[2] / 2, y = g[1] + g[3] / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, toY, { steps });
  const during = await page.evaluate(() => ({ sizing: document.getElementById('chat-form').classList.contains('sizing'), pct: document.getElementById('chat-grab-pct').textContent }));
  await page.mouse.up();
  await page.waitForTimeout(350);                       // the height settles on its stop
  return during;
}
async function tapGrab(page) {
  const g = (await boxes(page, ['#chat-grab']))['#chat-grab'];
  await page.mouse.click(g[0] + g[2] / 2, g[1] + g[3] / 2);
  await page.waitForTimeout(350);
}

async function scenario(browser, base, engine, label, contextOpts) {
  const phone = !!contextOpts.hasTouch;
  const ctx = await browser.newContext({ permissions: ['microphone'], ...contextOpts });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const tap = (sel) => (phone ? page.tap(sel) : page.click(sel));
  const from = engine.answers.length;                 // this scenario's first take starts here
  const fs = phone ? 20 : 18;
  await page.goto(base + '/');
  await page.waitForSelector('#chat-mic', { timeout: 15000 });
  // a desktop opens with the field focused; "at rest" is with the focus elsewhere
  await page.evaluate(() => document.activeElement && document.activeElement.blur());

  await step(label + ': at rest the sheet is one line — attach, field, mic, send, all 44px and aligned, inside the chat panel', async () => {
    const f = await flags(page);
    assert.deepStrictEqual([f.compact, f.manual, f.mic, f.cansend], ['1', '0', 'idle', '0']);
    const b = await boxes(page, ['#chat', '#chat-form', '#chat-attach', '#chat-input', '#chat-mic', '#chat-send', '#chat-grab']);
    const row = ['#chat-attach', '#chat-input', '#chat-mic', '#chat-send'];
    for (const s of row) {
      assert.strictEqual(b[s][3], 44, `${s} is ${b[s][3]}px tall`);
      assert.strictEqual(b[s][1], b['#chat-attach'][1], `${s} starts at the same line`);
    }
    for (const s of ['#chat-attach', '#chat-mic', '#chat-send']) assert.strictEqual(b[s][2], 44, `${s} is ${b[s][2]}px wide`);
    assert.ok(b['#chat-attach'][0] < b['#chat-input'][0] && b['#chat-input'][0] < b['#chat-mic'][0] && b['#chat-mic'][0] < b['#chat-send'][0], 'attach · field · mic · send');
    assert.ok(b['#chat-form'][3] <= 84, `one line: the sheet is ${b['#chat-form'][3]}px`);
    // the sheet is the chat panel's, edge to edge, and sits on its floor
    near(b['#chat-form'][0], b['#chat'][0], 1, 'left edge');
    near(b['#chat-form'][2], b['#chat'][2], 1, 'width');
    near(b['#chat-form'][1] + b['#chat-form'][3], b['#chat'][1] + b['#chat'][3], 1, 'bottom edge');
    assert.ok(b['#chat-grab'][3] >= 24, 'a grabber');
    const font = await page.evaluate(() => [parseFloat(getComputedStyle(document.getElementById('chat-input')).fontSize), parseFloat(getComputedStyle(document.querySelector('#chat-feed .msg')).fontSize)]);
    assert.strictEqual(font[0], fs);
    assert.ok(font[0] > font[1], `the text he edits (${font[0]}) is larger than the text he reads (${font[1]})`);
  });

  await step(label + ': typing opens it to two rows and it grows with the text; Enter is a newline', async () => {
    await tap('#chat-input');
    assert.strictEqual((await flags(page)).compact, '0');
    const one = (await boxes(page, ['#chat-input']))['#chat-input'][3];
    await page.keyboard.type('linha um');
    await page.keyboard.press('Enter');
    await page.keyboard.type('linha dois');
    const c = await composer(page);
    assert.strictEqual(c.value, 'linha um\nlinha dois');   // Enter did not send
    assert.strictEqual(await page.evaluate(() => document.querySelectorAll('#chat-feed .msg.pending').length), 0);
    const b = await boxes(page, ['#chat-input', '#chat-mic', '#chat-send', '#chat-attach']);
    assert.ok(b['#chat-input'][3] > one, `two lines are taller than one (${b['#chat-input'][3]} > ${one})`);
    assert.ok(b['#chat-mic'][1] >= b['#chat-input'][1] + b['#chat-input'][3], 'the controls sit under the field');
    assert.deepStrictEqual(b['#chat-mic'].slice(2), [58, 58]);   // the mic is the centre control
    near(b['#chat-mic'][0] + 29, (b['#chat-attach'][0] + b['#chat-send'][0] + 44) / 2, 1, 'the mic is centred between attach and send');
    assert.strictEqual((await flags(page)).cansend, '1');
    // six lines, then it scrolls instead of growing
    await page.evaluate(() => { const i = document.getElementById('chat-input'); i.value = Array(12).fill('linha').join('\n'); i.dispatchEvent(new Event('input', { bubbles: true })); });
    const lh = phone ? 28 : 26;
    assert.strictEqual((await boxes(page, ['#chat-input']))['#chat-input'][3], lh * 6 + (44 - lh));
    await page.evaluate(() => { const i = document.getElementById('chat-input'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); });
  });

  await step(label + ': the grabber — drag to any height, soft stops at 40/60/85% of the chat panel, never over its head', async () => {
    const H = (await boxes(page, ['#chat']))['#chat'][3];
    const top = (await boxes(page, ['#chat']))['#chat'][1];
    const sheetH = async () => (await boxes(page, ['#chat-form']))['#chat-form'][3];
    // released 8px off the 60% line: it takes the stop
    let during = await drag(page, top + H - Math.round(H * 0.6) + 12 + 8);
    assert.strictEqual(during.sizing, true);
    assert.match(during.pct, /^\d+%$/);
    assert.strictEqual(await sheetH(), Math.round(H * 0.6));
    assert.strictEqual((await flags(page)).manual, '1');
    // released between stops: exactly where he left it (the grabber's middle is 12px below the sheet's top)
    await drag(page, top + H - Math.round(H * 0.5) + 12);
    near(await sheetH(), Math.round(H * 0.5), 2, 'a height that is nobody\'s stop');
    // 85%
    await drag(page, top + H - Math.round(H * 0.85) + 12 - 10);
    assert.strictEqual(await sheetH(), Math.round(H * 0.85));
    // as far up as the screen goes: the chat keeps its head and a line of feed
    const during2 = await drag(page, 2);
    // (on a panel this short the ceiling is within reach of the 85% stop, and the release takes it)
    const ceiling = Math.abs(H - 100 - H * 0.85) < 20 ? Math.round(H * 0.85) : H - 100;
    near(await sheetH(), ceiling, 1, 'the tallest it goes');
    near(parseInt(during2.pct, 10), Math.round((H - 100) / H * 100), 1, 'the percentage it showed is the height it had');
    // the field fills what he gave it
    const b = await boxes(page, ['#chat-input', '#chat-form']);
    assert.ok(b['#chat-input'][3] > b['#chat-form'][3] - 140, `the field (${b['#chat-input'][3]}px) takes the sheet (${b['#chat-form'][3]}px)`);
    // dragged shut: back to resting
    await drag(page, top + H - 60);
    assert.strictEqual((await flags(page)).manual, '0');
    // a tap lifts it to 60%, another drops it
    await tapGrab(page);
    assert.strictEqual(await sheetH(), Math.round(H * 0.6));
    await tapGrab(page);
    assert.strictEqual((await flags(page)).manual, '0');
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    assert.strictEqual((await flags(page)).compact, '1');
  });

  await step(label + ': the feed follows the sheet for a reader at the newest message, and leaves one who scrolled up where he was', async () => {
    const feed = () => page.evaluate(() => { const f = document.getElementById('chat-feed'); return { top: Math.round(f.scrollTop), gap: Math.round(f.scrollHeight - f.scrollTop - f.clientHeight) }; });
    assert.strictEqual((await feed()).gap, 0);
    await tapGrab(page);                                 // the sheet takes 60% of the panel
    assert.strictEqual((await feed()).gap, 0);           // still on the newest message
    await tapGrab(page);
    assert.strictEqual((await feed()).gap, 0);
    // he scrolls up to read
    await page.evaluate(() => { document.getElementById('chat-feed').scrollTop -= 400; });
    await page.waitForTimeout(150);
    const reading = await feed();
    assert.ok(reading.gap >= 300, 'scrolled up');
    await tapGrab(page);
    assert.strictEqual((await feed()).top, reading.top); // the sheet moved; his place did not
    await tapGrab(page);
    assert.strictEqual((await feed()).top, reading.top);
    // back at the bottom, he is following again
    await page.evaluate(() => { const f = document.getElementById('chat-feed'); f.scrollTop = f.scrollHeight; });
    await page.waitForTimeout(150);
    await tapGrab(page);
    assert.strictEqual((await feed()).gap, 0);
    await tapGrab(page);
    assert.strictEqual((await flags(page)).compact, '1');
  });

  await step(label + ': attach — a removable chip in the sheet' + (phone ? '' : ', from the picker and from a drop'), async () => {
    await page.setInputFiles('#chat-file', { name: 'notes.pdf', mimeType: 'application/pdf', buffer: Buffer.from('pdf') });
    await page.waitForSelector('#chat-atts .att-chip');
    let chips = await page.evaluate(() => [...document.querySelectorAll('#chat-atts .att-chip')].map((c) => [c.querySelector('.att-chip-th').textContent, c.querySelector('.att-chip-nm').textContent]));
    assert.deepStrictEqual(chips, [['PDF', 'notes.pdf']]);
    let f = await flags(page);
    assert.deepStrictEqual([f.compact, f.cansend], ['0', '1']);   // a file alone is something to send
    const b = await boxes(page, ['#chat-atts', '#chat-form', '#chat-input', '.att-chip-x']);
    assert.ok(b['#chat-atts'][1] >= b['#chat-form'][1] && b['#chat-atts'][1] < b['#chat-input'][1], 'the chips are inside the sheet, over the field');
    assert.ok(b['.att-chip-x'][2] >= 30 && b['.att-chip-x'][3] >= 30, 'the ✕ is a finger wide');
    if (!phone) {
      await page.evaluate(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(['x'], 'shot.png', { type: 'image/png' }));
        const form = document.getElementById('chat-form');
        form.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
        if (!form.classList.contains('drag')) throw new Error('no drop outline');
        form.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
        if (form.classList.contains('drag')) throw new Error('the outline stayed');
      });
      chips = await page.evaluate(() => [...document.querySelectorAll('#chat-atts .att-chip-th')].map((c) => c.textContent));
      assert.deepStrictEqual(chips, ['PDF', 'IMG']);
    }
    while (await page.$('#chat-atts .att-chip-x')) await tap('#chat-atts .att-chip-x');
    f = await flags(page);
    assert.deepStrictEqual([f.compact, f.cansend], ['1', '0']);
  });

  await step(label + ': the mic lifts the sheet to half the panel and the words arrive in the field\'s own box', async () => {
    assert.strictEqual(await page.evaluate(() => document.getElementById('chat-dictation').hidden), true);
    await tap('#chat-mic');
    await waitUi(page, 'rec');
    await page.waitForTimeout(350);                     // the lift
    const m = await page.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      const chat = box('#chat'), sheet = box('#chat-form'), mirror = box('.dict-mirror'), field = box('#chat-field'), input = document.getElementById('chat-input');
      const cs = getComputedStyle(document.querySelector('.dict-mirror')), is = getComputedStyle(input);
      return {
        ratio: sheet.height / chat.height, inside: sheet.left >= chat.left - 1 && sheet.right <= chat.right + 1,
        mirrorH: mirror.height, fieldH: field.height,
        hint: !document.querySelector('.dict-hint').hidden,
        fonts: [parseFloat(cs.fontSize), parseFloat(is.fontSize)], lines: [cs.lineHeight, is.lineHeight],
        inputHidden: [is.opacity, is.display, is.visibility],
        attach: getComputedStyle(document.getElementById('chat-attach')).display,
      };
    });
    near(m.ratio, 0.52, 0.01, 'the sheet\'s share of the chat panel');
    assert.ok(m.inside, 'sized against the chat panel, not the window');
    assert.ok(m.mirrorH > m.fieldH - 12 && m.mirrorH > 150, `the text takes the sheet (${m.mirrorH}px)`);
    assert.strictEqual(m.hint, true);
    assert.deepStrictEqual(m.fonts, [fs, fs]);           // a piece does not change size as it lands
    assert.strictEqual(m.lines[0], m.lines[1]);
    // the textarea is unseen but still in the page: ■ has to be able to focus it
    assert.deepStrictEqual(m.inputHidden, ['0', 'block', 'visible']);
    assert.strictEqual(m.attach, 'none');
    const sizes = await boxes(page, ['.dict-discard', '#chat-mic', '#chat-send']);
    for (const [s, b] of Object.entries(sizes)) assert.ok(b[2] >= 44 && b[3] >= 44, `${s} is ${b[2]}×${b[3]}`);
    near(sizes['.dict-discard'][1] + sizes['.dict-discard'][3] / 2, sizes['#chat-mic'][1] + sizes['#chat-mic'][3] / 2, 1, '✕ and ■ on one line');
    assert.strictEqual(await page.evaluate(() => getComputedStyle(document.querySelector('#chat-mic .i-stop')).display), 'block');   // the mic is ■ now
  });

  await step(label + ': the text grows while he speaks, the clock runs, the waveform moves', async () => {
    await page.waitForFunction(() => document.querySelector('.dict-live').textContent.length > 0, null, { timeout: 15000 });
    const first = await liveText(page);
    await page.waitForFunction((had) => document.querySelector('.dict-live').textContent.length > had, first.length, { timeout: 15000 });
    const later = await liveText(page);
    assert.ok(later.startsWith(first) && later.length > first.length, `${JSON.stringify(first)} → ${JSON.stringify(later)}`);
    assert.strictEqual(await page.evaluate(() => document.querySelector('.dict-hint').hidden), true);
    assert.match(await page.evaluate(() => document.querySelector('.dict-clock').textContent), /^0:0[1-9]$/);
    assert.strictEqual(await page.evaluate(() => document.getElementById('chat-input').value), '');
    const bars = await page.evaluate(() => ['.wl', '.wr'].map((w) => [...document.querySelectorAll(w + ' .dict-bar-i')].filter((b) => b.style.transform !== 'scaleY(0.08)').length));
    assert.ok(bars[0] > 0 && bars[1] > 0, 'the waveform moves on both sides of the mic');
  });

  let first;
  await step(label + ': ■ focuses the field inside the tap, then lands ONE transcription of the whole take, caret at its end', async () => {
    const before = engine.answers.length;
    await tap('#chat-mic');
    assert.strictEqual((await composer(page)).focused, true);   // before the engine has answered: the keyboard is already his
    await waitState(page, 'edit');
    const final = engine.answers[engine.answers.length - 1];
    assert.ok(engine.answers.length > before, 'a final was asked');
    assert.match(final.type, /^multipart\/form-data/);
    assert.ok(engine.answers.slice(from, -1).every((a) => a.bytes < final.bytes), 'the final is the longest recording of this take');
    // the piece is in the textarea already, and the mirror shows it marked for a moment
    first = await composer(page);
    assert.strictEqual(first.value, final.text);
    assert.deepStrictEqual(first.caret, [final.text.length, final.text.length]);
    assert.strictEqual(first.focused, true);
    assert.strictEqual(await ui(page), 'done');
    assert.strictEqual(await page.evaluate(() => document.querySelector('.dict-live.dict-landed').textContent), final.text);
    await waitUi(page, 'idle');
    assert.strictEqual(await page.evaluate(() => document.getElementById('chat-dictation').hidden), true);
    assert.strictEqual(await page.evaluate(() => getComputedStyle(document.getElementById('chat-input')).opacity), '1');
    assert.deepStrictEqual(await composer(page), first);          // nothing moved when the mirror stepped aside
    assert.strictEqual(await page.evaluate(() => document.querySelectorAll('#chat-feed .msg.pending, #chat-feed .msg.captain.pending').length), 0);
  });

  await step(label + ': he edits by hand, then a second take goes in where he left the caret, and ↑ sends the whole message', async () => {
    await page.keyboard.type('!');                       // the keyboard was his all along
    const edited = (await composer(page)).value;
    assert.strictEqual(edited, first.value + '!');
    const words = edited.split(' ');
    assert.ok(words.length >= 2, 'the first take has a middle to put the caret in');
    const at = words[0].length;                       // "um| dois …"
    await page.evaluate((c) => { const i = document.getElementById('chat-input'); i.focus(); i.setSelectionRange(c, c); }, at);
    await tap('#chat-mic');
    await waitUi(page, 'rec');
    const shown = await page.evaluate(() => [document.querySelector('.dict-before').textContent, document.querySelector('.dict-after').textContent]);
    assert.deepStrictEqual(shown, [words[0] + ' ', ' ' + words.slice(1).join(' ')]);
    await page.waitForFunction(() => document.querySelector('.dict-live').textContent.length > 0, null, { timeout: 15000 });
    if (phone) await tap('#chat-send'); else await page.keyboard.press('Enter');
    await waitState(page, 'sent');
    const piece = engine.answers[engine.answers.length - 1].text;
    const whole = words[0] + ' ' + piece + ' ' + words.slice(1).join(' ');
    await page.waitForFunction((t) => [...document.querySelectorAll('#chat-feed .msg')].some((m) => m.textContent.includes(t)), whole, { timeout: 15000 });
    await page.waitForFunction(() => document.getElementById('chat-input').value === '', null, { timeout: 15000 });
    // sent: on a phone the keyboard goes and the sheet is one line again; a desktop keeps typing
    const c = await composer(page);
    assert.strictEqual(c.focused, !phone);
    assert.strictEqual((await flags(page)).compact, phone ? '1' : '0');
    assert.strictEqual(await ui(page), 'idle');
  });

  await step(label + ': ' + (phone ? '✕' : 'Escape') + ' discards — nothing asked for, the field as he left it', async () => {
    await tap('#chat-input');
    await page.keyboard.type('fica');
    await tap('#chat-mic');
    await waitUi(page, 'rec');
    await page.waitForFunction(() => document.querySelector('.dict-live').textContent.length > 0, null, { timeout: 15000 });
    const asked = engine.answers.length;
    if (phone) await tap('.dict-discard'); else await page.keyboard.press('Escape');
    assert.strictEqual(await micState(page), 'discarded');
    assert.strictEqual(await ui(page), 'idle');
    assert.strictEqual(await page.evaluate(() => document.getElementById('chat-dictation').hidden), true);
    await page.waitForTimeout(2500);                  // longer than a preview period
    assert.ok(engine.answers.length <= asked + 1, 'the live loop stopped (one request may have been in flight)');
    assert.strictEqual((await composer(page)).value, 'fica');
  });

  await step(label + ': a typed message sends with ' + (phone ? '↑' : 'Ctrl+Enter') + ', and the feed\'s copy and speak buttons are still there', async () => {
    await tap('#chat-input');
    await page.keyboard.type(' digitada');
    if (phone) await tap('#chat-send'); else await page.keyboard.press('Control+Enter');
    await page.waitForFunction(() => [...document.querySelectorAll('#chat-feed .msg')].some((m) => m.textContent.includes('fica digitada')), null, { timeout: 15000 });
    await page.waitForFunction(() => document.getElementById('chat-input').value === '', null, { timeout: 15000 });
    const n = await page.evaluate(() => [document.querySelectorAll('#chat-feed .msg-copy').length, document.querySelectorAll('#chat-feed .msg-speak').length]);
    assert.ok(n[0] > 0, 'copy buttons');
    // the newest message is in sight above the sheet, not under it
    const b = await page.evaluate(() => { const m = [...document.querySelectorAll('#chat-feed .msg')].pop().getBoundingClientRect(), s = document.getElementById('chat-form').getBoundingClientRect(); return [m.bottom, s.top]; });
    assert.ok(b[0] <= b[1] + 1, `the last bubble ends at ${b[0]}, the sheet starts at ${b[1]}`);
  });

  if (phone) {
    await step(label + ': the keyboard comes up (the visible viewport shrinks) — the page follows it and the Chat/Board row steps aside', async () => {
      const tabs = () => page.evaluate(() => getComputedStyle(document.getElementById('tabs')).display);
      assert.notStrictEqual(await tabs(), 'none');
      await tap('#chat-input');
      await page.setViewportSize({ width: 390, height: 508 });   // what a keyboard leaves of 844
      await page.waitForFunction(() => document.body.dataset.kb === '1', null, { timeout: 5000 });
      assert.strictEqual(await tabs(), 'none');
      const m = await page.evaluate(() => {
        const s = document.getElementById('chat-form').getBoundingClientRect(), t = document.getElementById('topbar').getBoundingClientRect(), vv = window.visualViewport;
        return { sheetBottom: Math.round(s.bottom), vvBottom: Math.round(vv.offsetTop + vv.height), topbarTop: Math.round(t.top), vvTop: Math.round(vv.offsetTop), body: getComputedStyle(document.body).position, vvh: getComputedStyle(document.documentElement).getPropertyValue('--vvh') };
      });
      assert.strictEqual(m.body, 'fixed');
      assert.strictEqual(m.vvh, '508px');
      near(m.sheetBottom, m.vvBottom, 1, 'the sheet sits on the keyboard');
      near(m.topbarTop, m.vvTop, 1, 'the header is still in sight');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => document.body.dataset.kb === '0', null, { timeout: 5000 });
      assert.notStrictEqual(await tabs(), 'none');
      assert.strictEqual(await page.evaluate(() => getComputedStyle(document.body).position), 'static');
    });

    // MNC-354: the mic worked, the app sat in the background, and the next tap
    // did nothing until the app was restarted. What a phone does to a page it
    // puts away is played here on a real AudioContext.
    const micErr = () => page.evaluate(() => { const e = document.getElementById('chat-mic-err'); return e.hidden ? '' : e.textContent; });
    const visible = (hidden) => page.evaluate((h) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    const debugLine = () => page.evaluate(() => { const d = document.querySelector('.mic-debug'); return d && !d.hidden ? d.textContent : null; });

    await step(label + ': "micdebug" in the field and a tap on the mic prints the mic\'s transitions in the sheet — no address bar needed', async () => {
      assert.strictEqual(await debugLine(), null);
      await tap('#chat-input');
      await page.keyboard.type('micdebug');
      await tap('#chat-mic');
      assert.strictEqual(await ui(page), 'idle');                 // the switch, not a take
      assert.ok(['idle', 'sent', 'edit', 'discarded'].includes(await micState(page)));
      assert.strictEqual((await composer(page)).value, '');
      assert.match(await debugLine(), /mic debug/);
      const box = await page.evaluate(() => { const d = document.querySelector('.mic-debug').getBoundingClientRect(), s = document.getElementById('chat-form').getBoundingClientRect(); return [d.top >= s.top, d.bottom <= s.bottom, d.width > 200]; });
      assert.deepStrictEqual(box, [true, true, true]);           // inside the sheet
    });

    await step(label + ': the app goes to the background mid-take — the microphone closes, what was heard is in the field, the next tap listens', async () => {
      await tap('#chat-mic');
      await waitUi(page, 'rec');
      await page.waitForFunction(() => document.querySelector('.dict-live').textContent.length > 0, null, { timeout: 15000 });
      await visible(true);
      assert.ok(['finalizing', 'edit'].includes(await micState(page)));   // ended inside the event, not after an answer
      await waitState(page, 'edit');
      const final = engine.answers[engine.answers.length - 1];
      assert.strictEqual((await composer(page)).value, final.text);
      assert.match(await micErr(), /background/);
      assert.match(await debugLine(), /hidden[\s\S]*edit: recording → finalizing[\s\S]*final: \d+ chars/);
      await visible(false);
      await tap('#chat-mic');
      await waitUi(page, 'rec');
      await page.waitForFunction(() => document.querySelector('.dict-live').textContent.length > 0, null, { timeout: 15000 });
      await tap('.dict-discard');
      assert.strictEqual((await composer(page)).value, final.text);
    });

    await step(label + ': an audio context that never runs — the take ends with the reason instead of listening to nothing, and the next tap records', async () => {
      // back from the background: the context is accepted, never produces a
      // sample, and resume() never answers
      await page.evaluate(() => {
        const Real = window.AudioContext;
        window.__RealAC = Real;
        window.AudioContext = class extends Real {
          constructor(...a) { super(...a); this.suspend(); }
          resume() { return new Promise(() => {}); }
        };
      });
      const asked = engine.answers.length;
      await tap('#chat-mic');
      await waitUi(page, 'rec');
      await waitState(page, 'idle');                             // SOUND_MS later, on its own
      assert.match(await micErr(), /no sound arrived \(audio: suspended\)/);
      assert.strictEqual(await ui(page), 'idle');
      assert.strictEqual(engine.answers.length, asked);          // nothing to ask about
      assert.match(await debugLine(), /no sound for \d+ms: audio suspended, 0 frames[\s\S]*deaf: recording → idle/);
      await page.evaluate(() => { window.AudioContext = window.__RealAC; });
      await tap('#chat-mic');
      await waitUi(page, 'rec');
      await page.waitForFunction(() => document.querySelector('.dict-live').textContent.length > 0, null, { timeout: 15000 });
      assert.strictEqual(await micErr(), '');
      await tap('.dict-discard');
    });

    await step(label + ': the debug line goes away the way it came', async () => {
      await page.evaluate(() => { const i = document.getElementById('chat-input'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); });
      await tap('#chat-input');
      await page.keyboard.type('micdebug');
      await tap('#chat-mic');
      assert.strictEqual(await debugLine(), null);
      assert.strictEqual(await page.evaluate(() => localStorage.getItem('bc.micdebug')), null);
    });
  }

  assert.deepStrictEqual(errors, [], 'no page errors');
  await ctx.close();
}

(async () => {
  const { chromium } = loadPlaywright();
  const engine = await startEngine();
  const dev = createDevServer({ sttUrl: engine.url });
  await new Promise((resolve) => dev.server.listen(0, '127.0.0.1', resolve));
  const plain = createDevServer();
  await new Promise((resolve) => plain.server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--no-sandbox'] });
  try {
    const base = 'http://127.0.0.1:' + dev.server.address().port;
    await scenario(browser, base, engine, 'phone 390', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await scenario(browser, base, engine, 'desktop', { viewport: { width: 1280, height: 800 } });
    await step('a board with no stt: the same sheet with no microphone in it, and it still sends', async () => {
      const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
      await page.goto('http://127.0.0.1:' + plain.server.address().port + '/');
      await page.waitForSelector('#chat-input');
      await page.waitForTimeout(800);                 // /api/config has answered by now
      assert.strictEqual(await page.evaluate(() => !!document.getElementById('chat-mic') || !!document.getElementById('chat-dictation') || !!document.querySelector('.dict-discard, .sheet-wing')), false);
      const b = await boxes(page, ['#chat-attach', '#chat-input', '#chat-send']);
      for (const s of Object.keys(b)) assert.strictEqual(b[s][3], 44, `${s} is ${b[s][3]}px tall`);
      await page.click('#chat-input');
      await page.keyboard.type('sem microfone');
      await page.click('#chat-send');
      await page.waitForFunction(() => [...document.querySelectorAll('#chat-feed .msg')].some((m) => m.textContent.includes('sem microfone')), null, { timeout: 15000 });
    });
    console.log(passed + ' steps passed');
  } finally {
    await browser.close();
    await dev.stop();
    await plain.stop();
    await new Promise((resolve) => engine.server.close(resolve));
  }
})().catch((e) => { console.error(e); process.exit(1); });
