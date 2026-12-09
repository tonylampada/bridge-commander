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
const { originAllowed, tailnetAddress, viaTunnel } = require('../server/run.js');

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

test('on the tailnet, only a page of this board gets a shell', async () => {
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

test('tailnet only: a request that came through the public tunnel is refused, whatever else it says', async () => {
  const s = await startServer();
  try {
    const marker = path.join(s.dir, 'ran');
    const cmd = 'touch ' + JSON.stringify(marker);
    // a perfectly good request from a page of the board — plus what Cloudflare
    // stamps on everything it forwards. The connector runs on this machine, so
    // the socket says loopback; the headers are the only tell.
    for (const [name, value] of [
      ['Cf-Connecting-IP', '203.0.113.7'], ['Cf-Access-Jwt-Assertion', 'eyJhbGciOi.e30.sig'], ['Cf-Ray', '8f1e2d3c4b5a6978-GRU'],
    ]) {
      const r = await run(s, cmd, { 'Content-Type': 'application/json', Origin: s.base, [name]: value });
      assert.strictEqual(r.status, 403, name);
      assert.match(r.body.error, /tailnet-only.*public address/, name);
    }
    assert.strictEqual(fs.existsSync(marker), false, 'nothing ran');
    // the same request without them is the captain on the tailnet
    assert.strictEqual((await run(s, cmd)).body.ok, true);
    assert.strictEqual(fs.existsSync(marker), true);

    // …and the page is told up front, so it shows no ▶ it could not use
    const cfg = (h) => fetch(s.base + '/api/config', { headers: h || {} }).then((r) => r.json());
    assert.ok(!('run' in await cfg()), 'on the tailnet the answer is what it always was');
    assert.strictEqual((await cfg({ 'Cf-Ray': '8f1e2d3c4b5a6978-GRU' })).run, false);
  } finally { await s.stop(); }
});

test('tailnetAddress: loopback and the ranges Tailscale hands out, nothing else', () => {
  for (const a of ['127.0.0.1', '127.9.8.7', '::1', '::ffff:127.0.0.1', '100.64.0.1', '100.114.197.65', '100.127.255.254',
    '::ffff:100.114.197.65', 'fd7a:115c:a1e0::1', 'fd7a:115c:a1e0:ab12:4843:cd96:6272:4141']) {
    assert.strictEqual(tailnetAddress(a), true, a);
  }
  for (const a of ['', undefined, '100.63.255.255', '100.128.0.1', '10.0.0.5', '192.168.1.20', '172.16.0.1', '203.0.113.7',
    '::ffff:192.168.1.20', 'fd7a:115c:a1e1::1', 'fe80::1', '2606:4700::1111', '::', 'localhost']) {
    assert.strictEqual(tailnetAddress(a), false, String(a));
  }
});

test('viaTunnel: any one Cloudflare header is enough', () => {
  assert.strictEqual(viaTunnel({ host: 'x', origin: 'http://x' }), false);
  assert.strictEqual(viaTunnel({}), false);
  assert.strictEqual(viaTunnel({ 'cf-ray': '' }), true); // present is present
  assert.strictEqual(viaTunnel({ 'cf-connecting-ip': '1.2.3.4' }), true);
  assert.strictEqual(viaTunnel({ 'cf-access-jwt-assertion': 'x' }), true);
});

test('originAllowed: the very host:port it was sent to, on a name nobody can rebind', () => {
  const ok = (origin, host) => assert.strictEqual(originAllowed(origin, host), true, origin + ' → ' + host);
  const no = (origin, host) => assert.strictEqual(originAllowed(origin, host), false, origin + ' → ' + host);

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
  // a public name is never a page that may run, even when it IS the board's
  no('https://board.example.com', 'board.example.com');
  no('https://board.example.com', '127.0.0.1:4780');
});
