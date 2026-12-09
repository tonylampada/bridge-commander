'use strict';
// POST /api/run (server/run.js) — the ▶ on a chat code block: one snippet the
// captain clicked and confirmed, `bash -lc` in the workspace, with a timeout.
// It is a shell on a board with no login, so half of this file is about who
// gets refused.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, sleep } = require('./helper');
const { originAllowed } = require('../server/run.js');

// A page of the board itself: Origin names the very address it posts to.
function run(s, command, headers) {
  return fetch(s.base + '/api/run', {
    method: 'POST',
    headers: headers || { 'Content-Type': 'application/json', Origin: s.base },
    body: typeof command === 'string' ? JSON.stringify({ command }) : command.raw,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };

test('a snippet runs in the workspace and answers with its output and exit code', async () => {
  const s = await startServer();
  try {
    const r = await run(s, 'echo hi');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, true);
    assert.strictEqual(r.body.code, 0);
    assert.strictEqual(r.body.timedOut, false);
    assert.match(r.body.output, /(^|\n)hi$/); // a login profile may talk first
    assert.ok(r.body.ms >= 0);

    const pwd = await run(s, 'pwd -P');
    assert.match(pwd.body.output, new RegExp('(^|\\n)' + fs.realpathSync(s.dir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'));
  } finally { await s.stop(); }
});

test('a non-zero exit is a result, not an error: 200 with the code and stderr', async () => {
  const s = await startServer();
  try {
    const r = await run(s, 'echo to-out; echo to-err >&2; exit 3');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, false);
    assert.strictEqual(r.body.code, 3);
    assert.strictEqual(r.body.timedOut, false);
    assert.match(r.body.output, /to-out/);
    assert.match(r.body.output, /to-err/);
  } finally { await s.stop(); }
});

test('the timeout kills the whole process tree and says so', async () => {
  const s = await startServer({ env: { BC_RUN_TIMEOUT_MS: '400' } });
  try {
    const pidFile = path.join(s.dir, 'child.pid');
    const t0 = Date.now();
    const r = await run(s, 'echo started; sleep 30 & echo $! > ' + JSON.stringify(pidFile) + '; wait');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, false);
    assert.strictEqual(r.body.timedOut, true);
    assert.strictEqual(r.body.code, null);
    assert.match(r.body.output, /started/, 'what it printed before the kill still comes back');
    assert.ok(Date.now() - t0 < 10000, 'answered at the timeout, not at the end of the sleep');
    const pid = parseInt(fs.readFileSync(pidFile, 'utf8'), 10);
    for (let i = 0; i < 40 && alive(pid); i++) await sleep(50);
    assert.strictEqual(alive(pid), false, 'the backgrounded child died with its group');
  } finally { await s.stop(); }
});

test('only a page of this board gets a shell', async () => {
  const s = await startServer();
  try {
    const marker = path.join(s.dir, 'ran');
    const cmd = 'touch ' + JSON.stringify(marker);
    const json = { 'Content-Type': 'application/json' };

    // no Origin at all: not a browser page (browsers always send it on a POST)
    assert.strictEqual((await run(s, cmd, json)).status, 403);
    // another site, aiming at the board's address
    assert.strictEqual((await run(s, cmd, Object.assign({ Origin: 'https://evil.example' }, json))).status, 403);
    // the classic no-preflight cross-site POST: a form's text/plain body
    assert.strictEqual((await run(s, cmd, { 'Content-Type': 'text/plain', Origin: s.base })).status, 415);
    assert.strictEqual(fs.existsSync(marker), false, 'none of them ran anything');

    assert.strictEqual((await run(s, '   ')).status, 400);
    assert.strictEqual((await run(s, { raw: '{"command": 7}' })).status, 400);
    assert.strictEqual((await run(s, { raw: 'not json' })).status, 400);
    assert.strictEqual((await run(s, 'x'.repeat(17 * 1024))).status, 413);
  } finally { await s.stop(); }
});

test('originAllowed: same host:port on a name nobody can rebind, or the configured publicUrl', () => {
  const ok = (origin, host, pub) => assert.strictEqual(originAllowed(origin, host, pub), true, origin + ' → ' + host);
  const no = (origin, host, pub) => assert.strictEqual(originAllowed(origin, host, pub), false, origin + ' → ' + host);

  ok('http://100.114.197.65:4780', '100.114.197.65:4780');
  ok('http://127.0.0.1:4780', '127.0.0.1:4780');
  ok('http://localhost:4780', 'localhost:4780');
  ok('http://[::1]:4780', '[::1]:4780');
  ok('http://devbox:4780', 'devbox:4780');                       // the machine's own short name
  ok('https://devbox.tail1234.ts.net', 'devbox.tail1234.ts.net'); // a tailnet name

  no(undefined, '127.0.0.1:4780');
  no('null', '127.0.0.1:4780');                                  // a sandboxed frame, a file:// page
  no('https://evil.example', '127.0.0.1:4780');
  no('http://127.0.0.1:9999', '127.0.0.1:4780');                 // same machine, another server's page
  no('http://6.6.6.6', '100.114.197.65:4780');                   // an IP-literal page elsewhere
  // DNS rebinding: the attacker's own name resolves to the board, so Origin and
  // Host agree — the name is what gives it away
  no('http://evil.example:4780', 'evil.example:4780');
  no('http://board.ts.net.evil.example:4780', 'board.ts.net.evil.example:4780');

  // the https address in config: let through whatever Host a proxy rewrote
  ok('https://board.example.com', '127.0.0.1:4780', 'https://board.example.com');
  ok('https://board.example.com', 'board.example.com', 'https://board.example.com/');
  no('https://board.example.com', 'board.example.com');          // …but only when configured
  no('http://board.example.com', '127.0.0.1:4780', 'https://board.example.com'); // scheme is part of an origin
  no('https://evil.example', '127.0.0.1:4780', 'https://board.example.com');
});
