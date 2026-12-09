#!/usr/bin/env node
// run-snippet e2e — the ▶ on a chat code block, end to end in a real browser:
// a real server on a throwaway workspace, a lieutenant message carrying shell
// snippets, and Chromium clicking ▶, reading the confirm dialog, and reading
// the output that lands under the block. Once at a desktop size, once as a
// phone (touch, no hover).
//
//   node e2e/runsnippet.e2e.js
//
// The one script here that is NOT built-ins only: it drives the browser with
// Playwright, which this repo does not ship. It is found wherever Node can
// resolve it, or where PLAYWRIGHT_MODULE points:
//
//   PLAYWRIGHT_MODULE=/path/to/node_modules/playwright node e2e/runsnippet.e2e.js
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startServerWithLieutenant, LT } = require('../test/helper');

function loadPlaywright() {
  for (const id of [process.env.PLAYWRIGHT_MODULE, 'playwright', 'playwright-core'].filter(Boolean)) {
    try { return require(id); } catch (e) {}
  }
  console.error('playwright not found — install it anywhere and point PLAYWRIGHT_MODULE at it');
  process.exit(2);
}

const FENCE = '```';
const MESSAGE = [
  'Merge it with:',
  FENCE + 'bash', 'echo hi', FENCE,
  'and this one fails:',
  FENCE, 'echo out; echo oops >&2; exit 3', FENCE,
  'not shell, so no button:',
  FENCE + 'python', 'print("hi")', FENCE,
].join('\n');

let passed = 0;
async function step(name, fn) {
  try { await fn(); passed++; console.log('  ✔ ' + name); }
  catch (e) { console.error('  ✖ ' + name); throw e; }
}

// One pass over the feature in one browser context.
async function scenario(browser, s, label, contextOpts) {
  const ctx = await browser.newContext(contextOpts);
  const page = await ctx.newPage();
  const runPosts = [];
  page.on('request', (r) => { if (r.url().endsWith('/api/run')) runPosts.push(r.postDataJSON()); });
  // every dialog the page raises, and the answer this test gives the next one
  const dialogs = [];
  let answer = 'accept';
  page.on('dialog', (d) => { dialogs.push({ type: d.type(), message: d.message() }); d[answer](); });

  await page.goto(s.base + '/');
  const blocks = page.locator('#chat-feed .msg.agent .codewrap');
  await blocks.first().waitFor({ state: 'visible', timeout: 15000 });

  await step(label + ': ▶ run sits beside copy on shell snippets only', async () => {
    assert.strictEqual(await blocks.count(), 3);
    for (const i of [0, 1]) {
      assert.deepStrictEqual(await blocks.nth(i).locator('.codebtns button').allTextContents(), ['▶ run', 'copy']);
    }
    assert.deepStrictEqual(await blocks.nth(2).locator('.codebtns button').allTextContents(), ['copy']);
  });

  const echo = blocks.nth(0), failing = blocks.nth(1);

  await step(label + ': the dialog shows the exact command, and Cancel runs nothing', async () => {
    answer = 'dismiss';
    await echo.locator('.run-btn').click();
    assert.strictEqual(dialogs.length, 1);
    assert.strictEqual(dialogs[0].type, 'confirm');
    assert.ok(dialogs[0].message.endsWith('\n\necho hi'), dialogs[0].message);
    await page.waitForTimeout(300);
    assert.strictEqual(runPosts.length, 0, 'no request left the page');
    assert.strictEqual(await echo.locator('.run-out').count(), 0);
  });

  await step(label + ': OK runs it — output and exit code land under the block', async () => {
    answer = 'accept';
    await echo.locator('.run-btn').click();
    const out = echo.locator('.run-out.ok');
    await out.waitFor({ timeout: 15000 });
    assert.deepStrictEqual(runPosts, [{ command: 'echo hi' }]);
    assert.match(await out.locator('summary').textContent(), /^✓ exit 0 · \d+\.\ds$/);
    assert.match(await out.locator('pre').textContent(), /(^|\n)hi$/);
    assert.ok(await out.locator('pre').isVisible());
  });

  await step(label + ': the output folds away and back', async () => {
    const out = echo.locator('.run-out');
    await out.locator('summary').click();
    assert.strictEqual(await out.locator('pre').isVisible(), false);
    await out.locator('summary').click();
    assert.strictEqual(await out.locator('pre').isVisible(), true);
  });

  await step(label + ': a failing command shows its exit code and stderr', async () => {
    await failing.locator('.run-btn').click();
    const out = failing.locator('.run-out.fail');
    await out.waitFor({ timeout: 15000 });
    assert.match(await out.locator('summary').textContent(), /^✗ exit 3 · /);
    const text = await out.locator('pre').textContent();
    assert.match(text, /out/);
    assert.match(text, /oops/);
    assert.strictEqual(await echo.locator('.run-out.ok').count(), 1, 'the other block keeps its own result');
  });

  await step(label + ': the results stay put when the next message arrives', async () => {
    await s.api('POST', '/api/message', { target: 'lieutenant:' + LT, text_md: 'done? (' + label + ')' });
    await page.locator('#chat-feed .msg.agent', { hasText: 'done? (' + label + ')' }).waitFor({ timeout: 15000 });
    assert.strictEqual(await page.locator('#chat-feed .run-out.ok').count(), 1);
    assert.strictEqual(await page.locator('#chat-feed .run-out.fail').count(), 1);
  });

  if (process.env.SHOTS) {
    fs.mkdirSync(process.env.SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(process.env.SHOTS, 'runsnippet-' + label + '.png') });
  }
  await ctx.close();
}

// The same board reached through its public address: Cloudflare stamps every
// request it forwards, the server answers `run: false` in /api/config, and the
// page shows no ▶ — the copy button is all a snippet gets.
async function publicScenario(browser, s) {
  const ctx = await browser.newContext({ extraHTTPHeaders: { 'Cf-Ray': '8f1e2d3c4b5a6978-GRU' } });
  const page = await ctx.newPage();
  await page.goto(s.base + '/');
  const blocks = page.locator('#chat-feed .msg.agent .codewrap');
  await blocks.first().waitFor({ state: 'visible', timeout: 15000 });
  await step('public address: no ▶ anywhere, copy stays', async () => {
    await page.waitForFunction(() => !document.querySelector('.run-btn'), null, { timeout: 5000 });
    assert.strictEqual(await page.locator('.run-btn').count(), 0);
    assert.strictEqual(await page.locator('.codewrap.runnable').count(), 0);
    assert.strictEqual(await blocks.locator('.copy-btn').count(), 3);
  });
  await step('public address: the route refuses even a hand-made request from the page', async () => {
    const r = await page.evaluate(() => fetch('/api/run', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command: 'echo hi' }),
    }).then(async (x) => ({ status: x.status, body: await x.json() })));
    assert.strictEqual(r.status, 403);
    assert.match(r.body.error, /public address refused/);
  });
  await ctx.close();
}

(async () => {
  const { chromium, devices } = loadPlaywright();
  const s = await startServerWithLieutenant();
  let browser;
  try {
    const said = await s.api('POST', '/api/message', { target: 'lieutenant:' + LT, text_md: MESSAGE });
    assert.strictEqual(said.status, 200);
    browser = await chromium.launch();
    await scenario(browser, s, 'desktop', { viewport: { width: 1280, height: 800 } });
    await scenario(browser, s, 'phone', devices['iPhone 13']);
    await publicScenario(browser, s);
    console.log('\n' + passed + ' steps passed');
  } catch (e) {
    console.error(e && e.stack ? e.stack : e);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    await s.stop();
  }
})();
