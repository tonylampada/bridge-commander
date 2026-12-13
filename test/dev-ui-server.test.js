'use strict';
// dev/ui-server.js — the frontend-only dev playground harness. These tests keep
// the fake board honest: static UI serve, fixture board shape, the board SSE,
// and a write route that mutates + rebroadcasts.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');

const { createDevServer } = require(path.join(__dirname, '..', 'dev', 'ui-server.js'));

let dev, port;
before(async () => {
  dev = createDevServer();
  await new Promise((resolve) => dev.server.listen(0, '127.0.0.1', resolve));
  port = dev.server.address().port;
});
after(async () => { await dev.stop(); });

const base = () => 'http://127.0.0.1:' + port;
async function getJson(p) {
  const r = await fetch(base() + p);
  assert.strictEqual(r.status, 200, p);
  return r.json();
}
async function postJson(p, body) {
  const r = await fetch(base() + p, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}
// collect SSE events from a path until pred(events) is satisfied (or timeout;
// with `quiet`, the timeout resolves with whatever arrived instead of failing)
function collectSse(p, pred, ms, quiet) {
  return new Promise((resolve, reject) => {
    const req = http.get(base() + p, (res) => {
      let buf = '';
      const events = [];
      res.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(block);
          const data = /^data: (.*)$/m.exec(block);
          if (ev) events.push({ event: ev[1], data: data ? JSON.parse(data[1]) : null });
        }
        if (pred(events)) { req.destroy(); resolve(events); }
      });
      res.on('error', () => {});
    });
    req.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
    setTimeout(() => { req.destroy(); quiet ? resolve(null) : reject(new Error('SSE timeout on ' + p)); }, ms || 5000).unref();
  });
}

test('serves the UI index from this worktree', async () => {
  const r = await fetch(base() + '/');
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.strictEqual(r.headers.get('cache-control'), 'no-cache');
  const html = await r.text();
  assert.match(html, /bridge/i);
  const js = await fetch(base() + '/ui/js/main.js');
  assert.strictEqual(js.status, 200);
});

test('GET /api/board serves the fixture board with derived fields', async () => {
  const doc = await getJson('/api/board');
  assert.ok(doc.boot.startsWith('dev-'));
  assert.strictEqual(doc.lieutenants.length, 4);
  assert.ok(doc.kinds.created.emoji, 'effective kinds map present');
  assert.ok(doc.kinds['pr-merged'], 'registered fixture kind merged in');
  for (const col of ['backlog', 'working', 'review', 'peer']) {
    assert.ok(doc.cards.some((c) => c.column === col), 'a card in ' + col);
  }
  const oauth = doc.cards.find((c) => c.id === 'oauth-token-refresh');
  assert.strictEqual(oauth.status.worker.state, 'working');
  assert.strictEqual(oauth.status.owedState, 'seen');
  assert.ok(oauth.activity, 'derived activity present');
  // the expired lease decays to idle at read time (the dead-lieutenant fixture)
  const dark = doc.cards.find((c) => c.id === 'dashboard-dark-mode');
  assert.strictEqual(dark.status.worker.state, 'idle');
  const quill = doc.lieutenants.find((l) => l.id === 'quill');
  assert.strictEqual(quill.chatOwed, true);
  assert.strictEqual(quill.chatQueued, true);
});

test('board SSE sends no board on connect (the UI fetches /api/board)', async () => {
  const events = await collectSse('/api/events', (evs) => evs.some((e) => /^board/.test(e.event)), 300, true);
  assert.strictEqual(events, null, 'nothing board-shaped arrived on connect');
});

test('a write route mutates the fixture and announces board-changed, like the real server', async () => {
  const before = (await getJson('/api/board')).rev;
  const seen = collectSse('/api/events', (evs) => evs.some((e) => e.event === 'board-changed'));
  await new Promise((r) => setTimeout(r, 50)); // let the subscriber attach first
  const r = await postJson('/api/feedback', { target: 'card:readme-overhaul', text: 'sse-proof' });
  assert.strictEqual(r.status, 200);
  const notice = (await seen).find((e) => e.event === 'board-changed').data;
  assert.ok(notice.rev > before && /^dev-/.test(notice.boot), JSON.stringify(notice));
  const doc = await getJson('/api/board');
  assert.ok(doc.rev >= notice.rev, 'the board fetched after the notice holds it');
  const card = doc.cards.find((c) => c.id === 'readme-overhaul');
  assert.strictEqual(card.thread.at(-1).text, 'sse-proof');
  assert.strictEqual(card.status.owed, true, 'captain message marks the target owed');
});

test('archive list + restore round-trip (the table view backing)', async () => {
  const a = await getJson('/api/archive');
  assert.ok(a.archive.length >= 3, 'fixture archived cards present');
  assert.ok(a.archive.every((r) => r.card && r.card.id && (r.reason === 'merged' || r.reason === 'killed')));
  // pagination over the append-only log: windows + total, newest first
  assert.ok(a.total >= 40, 'archiveFill made the log paginate (' + a.total + ')');
  const p1 = await getJson('/api/archive?limit=20&offset=0');
  const p2 = await getJson('/api/archive?limit=20&offset=20');
  assert.strictEqual(p1.archive.length, 20);
  assert.strictEqual(p2.archive.length, 20);
  assert.notStrictEqual(p1.archive[0].card.id, p2.archive[0].card.id, 'pages differ');
  assert.ok(p1.archive[0].ts >= p1.archive.at(-1).ts, 'newest first');
  assert.ok(p1.archive.at(-1).ts >= p2.archive[0].ts, 'page 2 is older than page 1');
  const r = await postJson('/api/cards/websocket-transport-spike/restore', { actor: 'user' });
  assert.strictEqual(r.status, 200);
  const doc = await getJson('/api/board');
  const card = doc.cards.find((c) => c.id === 'websocket-transport-spike');
  assert.ok(card, 'restored card is live');
  assert.strictEqual(card.column, 'backlog', 'frozen Working snapshot restores to backlog');
  assert.strictEqual(card.status.worker.state, 'absent', 'lease starts absent');
  assert.strictEqual(card.events.at(-1).kind, 'resurrected');
  const again = await postJson('/api/cards/websocket-transport-spike/restore', {});
  assert.strictEqual(again.status, 409, 'restore refuses a live card');
});

test('a drag to working becomes a start-order (pendingOrder, no move)', async () => {
  const r = await postJson('/api/cards/refactor-queue-backoff/move', { column: 'working', actor: 'user' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.ordered, 'start-order');
  const doc = await getJson('/api/board');
  const card = doc.cards.find((c) => c.id === 'refactor-queue-backoff');
  assert.strictEqual(card.column, 'backlog', 'order does not move the card');
  assert.strictEqual(card.pendingOrder.kind, 'start-order');
});

// --stt with a url: the composer's microphone has a real engine behind it, so
// dictation can be driven end to end in the playground.
test('--stt URL: /api/config claims an engine and /api/stt/* is served from it', async () => {
  const seen = [];
  const engine = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: 'olá' }));
    });
  });
  await new Promise((resolve) => engine.listen(0, '127.0.0.1', resolve));
  const withStt = createDevServer({ sttUrl: 'http://127.0.0.1:' + engine.address().port + '/' });
  await new Promise((resolve) => withStt.server.listen(0, '127.0.0.1', resolve));
  const at = 'http://127.0.0.1:' + withStt.server.address().port;
  try {
    assert.strictEqual((await (await fetch(at + '/api/config')).json()).stt, true);
    const r = await fetch(at + '/api/stt/transcribe?x=1', { method: 'POST', body: 'AUDIO' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(await r.json(), { text: 'olá' });
    assert.deepStrictEqual(seen, [{ method: 'POST', url: '/transcribe?x=1', body: 'AUDIO' }]);
  } finally {
    await withStt.stop();
    await new Promise((resolve) => engine.close(resolve));
  }
  // and without the flag there is neither: the playground's default is unchanged
  assert.strictEqual((await getJson('/api/config')).stt, undefined);
  assert.strictEqual((await fetch(base() + '/api/stt/transcribe', { method: 'POST', body: 'x' })).status, 404);
});
