#!/usr/bin/env node
// dictation e2e — the 🎤 on the chat composer, end to end in a real browser:
// the dev playground serving this worktree's UI, Chromium's fake microphone
// (a tone — no audio file needed), and a scripted engine behind /api/stt that
// answers with more words the more audio it is sent. Once as a phone (390px,
// touch), once at a desktop size, where the chat is a side panel.
//
//   node e2e/mic.e2e.js
//
// What only a browser can say: that the view covers the CHAT PANEL and the text
// takes at least half of it, that every target is a thumb wide, that a real
// AudioContext feeds the live text, and where the caret is afterwards.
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
const waitState = (page, ...states) => page.waitForFunction((want) => want.includes(document.getElementById('chat-mic').dataset.state), states, { timeout: 15000 });
const liveText = (page) => page.evaluate(() => document.querySelector('.dict-live').textContent);
const composer = (page) => page.evaluate(() => {
  const i = document.getElementById('chat-input');
  return { value: i.value, caret: [i.selectionStart, i.selectionEnd], focused: document.activeElement === i };
});

async function scenario(browser, base, engine, label, contextOpts) {
  const ctx = await browser.newContext({ permissions: ['microphone'], ...contextOpts });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const tap = (sel) => (contextOpts.hasTouch ? page.tap(sel) : page.click(sel));
  const from = engine.answers.length;                 // this scenario's first take starts here
  await page.goto(base + '/');
  await page.waitForSelector('#chat-mic', { timeout: 15000 });

  await step(label + ': the view opens over the chat panel, the text at least half of it', async () => {
    assert.strictEqual(await page.evaluate(() => document.getElementById('chat-dictation').hidden), true);
    await tap('#chat-mic');
    await waitState(page, 'recording');
    const m = await page.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      const chat = box('#chat'), view = box('#chat-dictation'), text = box('.dict-text');
      return {
        chat: [chat.left, chat.top, chat.width, chat.height].map(Math.round),
        view: [view.left, view.top, view.width, view.height].map(Math.round),
        textH: text.height, chatH: chat.height, innerH: innerHeight,
        status: document.querySelector('.dict-status').textContent,
        hint: !document.querySelector('.dict-hint').hidden,
        dictFont: parseFloat(getComputedStyle(document.querySelector('.dict-text')).fontSize),
        inputFont: parseFloat(getComputedStyle(document.getElementById('chat-input')).fontSize),
        readFont: parseFloat(getComputedStyle(document.querySelector('#chat-feed .msg')).fontSize),
      };
    });
    // the panel's own box, give or take the 1px border it keeps on a desktop
    for (let i = 0; i < 4; i++) assert.ok(Math.abs(m.view[i] - m.chat[i]) <= 1, `the view ${m.view} is the chat panel ${m.chat}, not the viewport`);
    assert.ok(m.textH >= m.chatH * 0.5, `text ${m.textH}px of a ${m.chatH}px panel`);
    assert.strictEqual(m.status, 'listening');
    assert.strictEqual(m.hint, true);
    // the editing text is set larger than the reading text, and the same in both boxes
    assert.strictEqual(m.dictFont, contextOpts.hasTouch ? 20 : 18);
    assert.strictEqual(m.inputFont, m.dictFont);
    assert.ok(m.dictFont > m.readFont, `${m.dictFont} > ${m.readFont}`);
  });

  await step(label + ': every target is at least 44px', async () => {
    const sizes = await page.evaluate(() => ['.dict-discard', '.dict-stop', '.dict-send'].map((s) => {
      const b = document.querySelector(s).getBoundingClientRect();
      return [s, Math.round(b.width), Math.round(b.height)];
    }));
    for (const [s, w, h] of sizes) assert.ok(w >= 44 && h >= 44, `${s} is ${w}×${h}`);
  });

  await step(label + ': the text appears and grows while he speaks, and the clock runs', async () => {
    await page.waitForFunction(() => document.querySelector('.dict-live').textContent.length > 0, null, { timeout: 15000 });
    const first = await liveText(page);
    await page.waitForFunction((had) => document.querySelector('.dict-live').textContent.length > had, first.length, { timeout: 15000 });
    const later = await liveText(page);
    assert.ok(later.startsWith(first) && later.length > first.length, `${JSON.stringify(first)} → ${JSON.stringify(later)}`);
    assert.strictEqual(await page.evaluate(() => document.querySelector('.dict-hint').hidden), true);
    assert.match(await page.evaluate(() => document.querySelector('.dict-clock').textContent), /^0:0[1-9]$/);
    assert.strictEqual(await page.evaluate(() => document.getElementById('chat-input').value), '');
    const bars = await page.evaluate(() => [...document.querySelectorAll('.dict-bar-i')].filter((b) => b.style.transform !== 'scaleY(0.08)').length);
    assert.ok(bars > 0, 'the waveform moves');
  });

  let first;
  await step(label + ': ■ lands ONE transcription of the whole take in the composer, caret at its end', async () => {
    const before = engine.answers.length;
    await tap('.dict-stop');
    await waitState(page, 'edit');
    const final = engine.answers[engine.answers.length - 1];
    assert.ok(engine.answers.length > before, 'a final was asked');
    assert.match(final.type, /^multipart\/form-data/);
    assert.ok(engine.answers.slice(from, -1).every((a) => a.bytes < final.bytes), 'the final is the longest recording of this take');
    first = await composer(page);
    assert.strictEqual(first.value, final.text);
    assert.deepStrictEqual(first.caret, [final.text.length, final.text.length]);
    assert.strictEqual(first.focused, true);
    assert.strictEqual(await page.evaluate(() => document.getElementById('chat-dictation').hidden), true);
    assert.strictEqual(await page.evaluate(() => document.querySelectorAll('#chat-feed .msg.pending, #chat-feed .msg.captain.pending').length), 0);
  });

  await step(label + ': a second take goes in where he left the caret, and ↑ sends the whole message', async () => {
    const words = first.value.split(' ');
    assert.ok(words.length >= 2, 'the first take has a middle to put the caret in');
    const at = words[0].length;                       // "um| dois …"
    await page.evaluate((c) => { const i = document.getElementById('chat-input'); i.focus(); i.setSelectionRange(c, c); }, at);
    await tap('#chat-mic');
    await waitState(page, 'recording');
    const shown = await page.evaluate(() => [document.querySelector('.dict-before').textContent, document.querySelector('.dict-after').textContent]);
    assert.deepStrictEqual(shown, [words[0] + ' ', ' ' + words.slice(1).join(' ')]);
    await page.waitForFunction(() => document.querySelector('.dict-live').textContent.length > 0, null, { timeout: 15000 });
    if (contextOpts.hasTouch) await tap('.dict-send'); else await page.keyboard.press('Enter');
    await waitState(page, 'sent');
    const piece = engine.answers[engine.answers.length - 1].text;
    const whole = words[0] + ' ' + piece + ' ' + words.slice(1).join(' ');
    await page.waitForFunction((t) => [...document.querySelectorAll('#chat-feed .msg')].some((m) => m.textContent.includes(t)), whole, { timeout: 15000 });
    assert.strictEqual((await composer(page)).value, '');
  });

  await step(label + ': Escape discards — nothing asked for, nothing in the composer', async () => {
    await tap('#chat-mic');
    await waitState(page, 'recording');
    await page.waitForFunction(() => document.querySelector('.dict-live').textContent.length > 0, null, { timeout: 15000 });
    const asked = engine.answers.length;
    await page.keyboard.press('Escape');
    assert.strictEqual(await micState(page), 'discarded');
    assert.strictEqual(await page.evaluate(() => document.getElementById('chat-dictation').hidden), true);
    await page.waitForTimeout(2500);                  // longer than a preview period
    assert.ok(engine.answers.length <= asked + 1, 'the live loop stopped (one request may have been in flight)');
    assert.strictEqual((await composer(page)).value, '');
  });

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
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  try {
    const base = 'http://127.0.0.1:' + dev.server.address().port;
    await scenario(browser, base, engine, 'phone 390', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await scenario(browser, base, engine, 'desktop', { viewport: { width: 1280, height: 800 } });
    await step('a board with no stt: no microphone, no view', async () => {
      const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
      await page.goto('http://127.0.0.1:' + plain.server.address().port + '/');
      await page.waitForSelector('#chat-input');
      await page.waitForTimeout(800);                 // /api/config has answered by now
      assert.strictEqual(await page.evaluate(() => !!document.getElementById('chat-mic') || !!document.getElementById('chat-dictation')), false);
    });
    console.log(passed + ' steps passed');
  } finally {
    await browser.close();
    await dev.stop();
    await plain.stop();
    await new Promise((resolve) => engine.server.close(resolve));
  }
})().catch((e) => { console.error(e); process.exit(1); });
