'use strict';
// POST /api/run (server/run.js) — the ▶ on a chat code block: one snippet the
// captain clicked and confirmed, `bash -lc` in the workspace, with a timeout.
// It is a shell on a board with no login, so half of this file is about who
// gets refused.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { startServer, sleep } = require('./helper');
const { originAllowed, tailnetAddress, viaTunnel, accessRefusal } = require('../server/run.js');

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

// ---------- through the public address (Cloudflare Access) ----------
// A stand-in for the team: an RSA key, its public half served the way
// https://<team>.cloudflareaccess.com/cdn-cgi/access/certs serves it, and
// tokens signed the way Access signs them.
const PUBLIC_URL = 'https://bc.example.com';
const TEAM = 'https://myteam.cloudflareaccess.com';
function accessTeam(kid) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const team = { kid: kid || 'key-1', hits: 0 };
  team.token = (claims, key) => {
    const body = b64({ alg: 'RS256', typ: 'JWT', kid: team.kid }) + '.' + b64(Object.assign(
      { iss: TEAM, aud: ['app'], email: 'captain@example.com', exp: Math.floor(Date.now() / 1000) + 600 }, claims));
    return body + '.' + crypto.sign('RSA-SHA256', Buffer.from(body), key || privateKey).toString('base64url');
  };
  team.server = http.createServer((req, res) => {
    team.hits++;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ keys: [Object.assign(publicKey.export({ format: 'jwk' }), { kid: team.kid, alg: 'RS256', use: 'sig' })] }));
  });
  team.listen = () => new Promise((r) => team.server.listen(0, '127.0.0.1', () => {
    team.url = 'http://127.0.0.1:' + team.server.address().port + '/cdn-cgi/access/certs';
    r(team);
  }));
  team.close = () => new Promise((r) => team.server.close(r));
  return team;
}
const config = (c) => (dir) => {
  fs.mkdirSync(path.join(dir, '.bridge-commander'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.bridge-commander', 'config.json'), JSON.stringify(c));
};
// what a page at the public address sends, after Cloudflare has stamped it
const tunnel = (token, more) => Object.assign({ 'Content-Type': 'application/json', Origin: PUBLIC_URL, 'Cf-Ray': '8f1e2d3c4b5a6978-GRU',
  'Cf-Connecting-IP': '203.0.113.7' }, token == null ? {} : { 'Cf-Access-Jwt-Assertion': token }, more);

test('through the public address: no runEmails, no shell — whatever the request says', async () => {
  const team = await accessTeam().listen();
  const s = await startServer({ env: { BC_ACCESS_CERTS_URL: team.url }, seed: config({ publicUrl: PUBLIC_URL, runTeam: 'myteam' }) });
  try {
    const marker = path.join(s.dir, 'ran');
    const cmd = 'touch ' + JSON.stringify(marker);
    // a perfectly good request from a page of the board — plus what Cloudflare
    // stamps on everything it forwards. The connector runs on this machine, so
    // the socket says loopback; the headers are the only tell.
    for (const [name, value] of [
      ['Cf-Connecting-IP', '203.0.113.7'], ['Cf-Access-Jwt-Assertion', team.token()], ['Cf-Ray', '8f1e2d3c4b5a6978-GRU'],
    ]) {
      const r = await run(s, cmd, { 'Content-Type': 'application/json', Origin: s.base, [name]: value });
      assert.strictEqual(r.status, 403, name);
      assert.match(r.body.error, /public address refused.*runEmails is empty/, name);
    }
    assert.strictEqual((await run(s, cmd, tunnel(team.token()))).status, 403, 'a real token for nobody on a list');
    assert.strictEqual(fs.existsSync(marker), false, 'nothing ran');
    assert.strictEqual(team.hits, 0, 'and nobody went looking for keys');
    // the same request without them is the captain on the tailnet
    assert.strictEqual((await run(s, cmd)).body.ok, true);
    assert.strictEqual(fs.existsSync(marker), true);

    // …and the page is told up front, so it shows no ▶ it could not use
    const cfg = (h) => fetch(s.base + '/api/config', { headers: h || {} }).then((r) => r.json());
    assert.ok(!('run' in await cfg()), 'on the tailnet the answer is what it always was');
    assert.strictEqual((await cfg({ 'Cf-Ray': '8f1e2d3c4b5a6978-GRU' })).run, false);
    assert.strictEqual((await cfg(tunnel(team.token()))).run, false);
  } finally { await s.stop(); await team.close(); }
});

test('through the public address: the Access token of an email in runEmails runs', async () => {
  const team = await accessTeam().listen();
  const s = await startServer({ env: { BC_ACCESS_CERTS_URL: team.url },
    seed: config({ publicUrl: PUBLIC_URL, runTeam: 'myteam', runEmails: ['someone@example.com', 'Captain@Example.com'] }) });
  try {
    const marker = path.join(s.dir, 'ran');
    const cmd = 'touch ' + JSON.stringify(marker);
    const cfg = (h) => fetch(s.base + '/api/config', { headers: h }).then((r) => r.json());
    const refused = async (headers, why, what) => {
      const r = await run(s, cmd, headers);
      assert.strictEqual(r.status, 403, what);
      assert.match(r.body.error, why, what);
      assert.strictEqual((await cfg(headers)).run, false, what + ': and the page shows no ▶');
    };
    const stranger = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const good = team.token();
    const [h, p, sig] = good.split('.');
    const claims = (c) => Buffer.from(JSON.stringify(Object.assign(JSON.parse(Buffer.from(p, 'base64url')), c))).toString('base64url');

    await refused(tunnel(null), /no Cloudflare Access token/, 'no token');
    await refused(tunnel('eyJhbGciOi.e30.sig'), /malformed/, 'not a token');
    await refused(tunnel(team.token({}, stranger)), /bad signature/, 'signed by somebody else');
    await refused(tunnel(h + '.' + claims({ exp: Math.floor(Date.now() / 1000) + 9999 }) + '.' + sig), /bad signature/, 'claims edited after signing');
    await refused(tunnel(team.token({ exp: Math.floor(Date.now() / 1000) - 5 })), /expired/, 'expired');
    await refused(tunnel(team.token({ exp: undefined })), /expired/, 'no exp at all');
    await refused(tunnel(team.token({ email: 'other@example.com' })), /other@example\.com is not in config runEmails/, 'another login');
    await refused(tunnel(team.token({ email: undefined, common_name: 'svc' })), /not in config runEmails/, 'a service token');
    await refused(tunnel(team.token({ iss: 'https://evil.example' })), /not from team myteam/, 'issued elsewhere');
    await refused(tunnel(team.token({ iss: 'https://theirs.cloudflareaccess.com' })), /not from team myteam/, "somebody else's Access team");
    await refused(tunnel(team.token({ iss: undefined })), /not from team myteam/, 'no issuer');
    await refused(tunnel(Buffer.from('{"alg":"none"}').toString('base64url') + '.' + p + '.'), /RS256/, 'alg none');
    assert.strictEqual(fs.existsSync(marker), false, 'none of them ran anything');

    // the captain's own token — but the page must be the public one
    for (const origin of ['https://evil.example', s.base, 'null']) {
      const r = await run(s, cmd, tunnel(good, { Origin: origin }));
      assert.strictEqual(r.status, 403, String(origin));
      assert.match(r.body.error, /page of this board/);
    }
    assert.strictEqual(fs.existsSync(marker), false);

    const hits = team.hits;
    const r = await run(s, cmd, tunnel(good));
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.ok, true);
    assert.strictEqual(fs.existsSync(marker), true, 'it ran');
    assert.ok(!('run' in await cfg(tunnel(good))), 'and /api/config offers ▶ to that page');
    assert.strictEqual(team.hits, hits, 'the keys were fetched once and kept');
    assert.strictEqual(hits, 1);
  } finally { await s.stop(); await team.close(); }
});

test('through the public address: no runTeam, no shell — a team must be named for its signature to count', async () => {
  const team = await accessTeam().listen();
  const s = await startServer({ env: { BC_ACCESS_CERTS_URL: team.url },
    seed: config({ publicUrl: PUBLIC_URL, runEmails: ['captain@example.com'] }) });
  try {
    const marker = path.join(s.dir, 'ran');
    const r = await run(s, 'touch ' + JSON.stringify(marker), tunnel(team.token()));
    assert.strictEqual(r.status, 403);
    assert.match(r.body.error, /public address refused.*runTeam is unset/);
    assert.strictEqual(fs.existsSync(marker), false, 'nothing ran');
    assert.strictEqual(team.hits, 0, 'and nobody went looking for keys');
    const cfg = await fetch(s.base + '/api/config', { headers: tunnel(team.token()) }).then((x) => x.json());
    assert.strictEqual(cfg.run, false);
  } finally { await s.stop(); await team.close(); }
});

test('accessRefusal: only the team config runTeam names, however it is spelled', async () => {
  const team = await accessTeam().listen();
  process.env.BC_ACCESS_CERTS_URL = team.url;
  try {
    const emails = ['captain@example.com'];
    assert.strictEqual(await accessRefusal(team.token(), { emails, team: 'myteam' }), '');
    assert.strictEqual(await accessRefusal(team.token(), { emails, team: 'MyTeam.cloudflareaccess.com' }), '');
    assert.strictEqual(await accessRefusal(team.token(), { emails, team: 'https://myteam.cloudflareaccess.com/' }), '');
    assert.match(await accessRefusal(team.token(), { emails, team: 'theirs' }), /not from team theirs/);
    for (const unset of [undefined, '', '  ', 7, null]) {
      assert.match(await accessRefusal(team.token(), { emails, team: unset }), /runTeam is unset/, String(unset));
    }
    // a name that could send the key fetch somewhere else is no team at all
    for (const bad of ['evil.example/x', 'a.b', 'evil.example#', '-x', 'my team']) {
      assert.match(await accessRefusal(team.token(), { emails, team: bad }), /not a Cloudflare Access team name/, bad);
    }
    assert.match(await accessRefusal(team.token(), { emails: [], team: 'myteam' }), /runEmails is empty/);
    // a key id the team does not publish: nothing to check against
    const other = accessTeam('key-2');
    assert.match(await accessRefusal(other.token(), { emails, team: 'myteam' }), /no key/);
  } finally { delete process.env.BC_ACCESS_CERTS_URL; await team.close(); }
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

  // through the tunnel: publicUrl's origin and no other, whatever Host says
  const pub = (origin, publicUrl) => originAllowed(origin, '127.0.0.1:4780', publicUrl);
  assert.strictEqual(pub('https://board.example.com', 'https://board.example.com'), true);
  assert.strictEqual(pub('https://board.example.com', 'https://board.example.com/'), true);
  assert.strictEqual(pub('http://board.example.com', 'https://board.example.com'), false);
  assert.strictEqual(pub('https://board.example.com:8443', 'https://board.example.com'), false);
  assert.strictEqual(pub('https://evil.example', 'https://board.example.com'), false);
  assert.strictEqual(pub('http://127.0.0.1:4780', 'https://board.example.com'), false, 'not even the tailnet page');
  assert.strictEqual(pub('https://board.example.com', ''), false, 'no publicUrl configured: no page is the public one');
  assert.strictEqual(pub(undefined, 'https://board.example.com'), false);
});
