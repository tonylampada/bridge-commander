'use strict';
// What the board tells a browser — and Cloudflare's edge in front of it — to
// keep, and under which URL.
//
// Every file of ours is served under a versioned path, /ui/v/<ver>/…, that
// index.html hands out and the modules' relative imports inherit. A deploy is a
// new <ver>, so a kept copy is never the wrong one and can be kept forever. The
// entries that hand the version out are never kept at all.
//
// It replaced `no-cache` + ETag on plain /ui/ paths, through which a phone
// behind Cloudflare kept running yesterday's JavaScript after a deploy.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startServer } = require('./helper');
const uiversion = require('../server/uiversion.js');

const UI = path.join(__dirname, '..', 'ui');
const FOREVER = 'public, max-age=31536000, immutable';
const verOf = (html) => (/\/ui\/v\/([^/"']+)\//.exec(html) || [])[1];

// A ui/ tree the test owns, so it can change a file without touching the
// repo's (BC_UI_DIR, the server's test-only seam).
function fakeUi() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-ui-'));
  fs.mkdirSync(path.join(dir, 'js'));
  fs.mkdirSync(path.join(dir, 'vendor'));
  fs.writeFileSync(path.join(dir, 'index.html'),
    '<link rel="stylesheet" href="/ui/app.css">\n<script type="module" src="/ui/js/main.js"></script>\n');
  fs.writeFileSync(path.join(dir, 'app.css'), 'body { color: red; }\n');
  fs.writeFileSync(path.join(dir, 'js', 'main.js'), "import './dep.js';\n");
  fs.writeFileSync(path.join(dir, 'js', 'dep.js'), 'export const n = 1;\n');
  fs.writeFileSync(path.join(dir, 'vendor', 'lib.js'), '// lib 1.0\n');
  return dir;
}

test('index.html carries the version on every reference of ours, and is never kept', async () => {
  const s = await startServer();
  try {
    const r = await fetch(s.base + '/');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('cache-control'), 'no-store');
    assert.strictEqual(r.headers.get('etag'), null, 'nothing to revalidate against');
    const html = await r.text();
    const ver = verOf(html);
    assert.match(ver, /^[0-9a-f]{12}$/);
    const P = '/ui/v/' + ver + '/';
    assert.ok(html.includes('<link rel="stylesheet" href="' + P + 'app.css">'), 'the stylesheet');
    assert.ok(html.includes('<script type="module" src="' + P + 'js/main.js">'), 'the entry module');
    assert.ok(html.includes('<link rel="modulepreload" href="' + P + 'js/state.js">'), 'the preloads');
    assert.ok(html.includes('href="' + P + 'img/favicon-32.png"'), 'the icons');
    // one version on the page, and nothing of ours left on a plain path
    const refs = [...html.matchAll(/["'(](\/ui\/[^"')]+)/g)].map((m) => m[1]);
    assert.ok(refs.length > 60, 'the page names its modules');
    for (const u of refs) {
      if (u.startsWith(P)) continue;
      assert.match(u, /^\/ui\/(vendor\/|manifest\.webmanifest$)/, u + ' is ours and has no version');
    }
    // every versioned reference is a file the server has
    for (const u of refs.filter((x) => x.startsWith(P))) {
      assert.ok(fs.existsSync(path.join(UI, u.slice(P.length))), u);
    }
  } finally { await s.stop(); }
});

test('a versioned path serves the file, to be kept for a year', async () => {
  const s = await startServer();
  try {
    const ver = verOf(await (await fetch(s.base + '/')).text());
    for (const rel of ['js/main.js', 'js/bridge3d/main.js', 'app.css', 'img/avatars.png']) {
      const r = await fetch(s.base + '/ui/v/' + ver + '/' + rel);
      assert.strictEqual(r.status, 200, rel);
      assert.strictEqual(r.headers.get('cache-control'), FOREVER, rel);
      assert.deepStrictEqual(Buffer.from(await r.arrayBuffer()), fs.readFileSync(path.join(UI, rel)), rel);
    }
    const js = await fetch(s.base + '/ui/v/' + ver + '/js/main.js');
    assert.match(js.headers.get('content-type'), /^text\/javascript/);
    // a path out of ui/ is still no path at all, versioned or not
    assert.strictEqual((await fetch(s.base + '/ui/v/' + ver + '/%2e%2e/server/server.js')).status, 404);
    assert.strictEqual((await fetch(s.base + '/ui/v/' + ver + '/js/nope.js')).status, 404);
  } finally { await s.stop(); }
});

test('an old version still serves the current file, and is not kept under the old name', async () => {
  const s = await startServer();
  try {
    for (const old of ['0123456789ab', 'whatever']) {
      const r = await fetch(s.base + '/ui/v/' + old + '/js/state.js');
      assert.strictEqual(r.status, 200, old);
      assert.strictEqual(r.headers.get('cache-control'), 'no-store', old);
      assert.strictEqual(await r.text(), fs.readFileSync(path.join(UI, 'js', 'state.js'), 'utf8'));
    }
  } finally { await s.stop(); }
});

test('a plain /ui/ path of ours still serves, and is never kept', async () => {
  const s = await startServer();
  try {
    // the manifest, an icon a push names, the /lt/ SDK, a module an old tab asks for
    for (const p of ['/ui/manifest.webmanifest', '/ui/img/icon-192.png', '/lt/_bc.js', '/ui/js/main.js', '/sw.js']) {
      const r = await fetch(s.base + p);
      assert.strictEqual(r.status, 200, p);
      assert.strictEqual(r.headers.get('cache-control'), 'no-store', p);
    }
  } finally { await s.stop(); }
});

test('every HTML entry is stamped and never kept, at any path', async () => {
  const s = await startServer();
  try {
    const ver = verOf(await (await fetch(s.base + '/')).text());
    for (const p of ['/ui/bridge3d.html', '/ui/v/' + ver + '/bridge3d.html']) {
      const r = await fetch(s.base + p);
      assert.strictEqual(r.status, 200, p);
      assert.strictEqual(r.headers.get('cache-control'), 'no-store', p);
      const html = await r.text();
      assert.ok(html.includes('<script type="module" src="/ui/v/' + ver + '/js/bridge3d/main.js">'), p);
      // our modules' relative imports of the vendored stack land on the one unversioned copy
      assert.ok(html.includes('"/ui/v/' + ver + '/js/../vendor/": "./vendor/"'), p);
      assert.ok(html.includes('"three": "./vendor/three/three.module.min.js"'), 'the vendored targets are left alone');
      assert.ok(html.includes('href="/ui/manifest.webmanifest"'), 'the manifest keeps its URL: it is the app identity');
    }
  } finally { await s.stop(); }
});

test('a vendored build is kept for a year at its own path — its version is in it', async () => {
  const s = await startServer();
  try {
    const ver = verOf(await (await fetch(s.base + '/')).text());
    for (const p of ['/ui/vendor/three/three.module.min.js', '/ui/audio/void.m4a',
      '/ui/v/' + ver + '/vendor/marked.umd.js', '/ui/v/long-gone/vendor/marked.umd.js']) {
      const r = await fetch(s.base + p);
      assert.strictEqual(r.status, 200, p);
      assert.strictEqual(r.headers.get('cache-control'), FOREVER, p);
      await r.arrayBuffer();
    }
  } finally { await s.stop(); }
});

test('a ui file changes: the version changes with it, with no restart', async () => {
  const ui = fakeUi();
  const s = await startServer({ env: { BC_UI_DIR: ui } });
  try {
    const page = async () => verOf(await (await fetch(s.base + '/')).text());
    const v1 = await page();
    assert.strictEqual(await page(), v1, 'an untouched tree keeps its version');
    const dep1 = await fetch(s.base + '/ui/v/' + v1 + '/js/dep.js');
    assert.strictEqual(dep1.headers.get('cache-control'), FOREVER);
    assert.strictEqual(await dep1.text(), 'export const n = 1;\n');

    // the deploy: a pull rewrites one module the page does not name itself
    fs.writeFileSync(path.join(ui, 'js', 'dep.js'), 'export const n = 2;\n');
    const v2 = await page();
    assert.notStrictEqual(v2, v1, 'the very next page load hands out a new version');

    const dep2 = await fetch(s.base + '/ui/v/' + v2 + '/js/dep.js');
    assert.strictEqual(dep2.headers.get('cache-control'), FOREVER);
    assert.strictEqual(await dep2.text(), 'export const n = 2;\n');
    // the tab that was open through the deploy asks under the old version
    const stale = await fetch(s.base + '/ui/v/' + v1 + '/js/dep.js');
    assert.strictEqual(stale.status, 200);
    assert.strictEqual(stale.headers.get('cache-control'), 'no-store');
    assert.strictEqual(await stale.text(), 'export const n = 2;\n');

    // same size, later mtime — a one-character fix is a deploy too
    const css = path.join(ui, 'app.css');
    const later = new Date(fs.statSync(css).mtimeMs + 5000);
    fs.writeFileSync(css, 'body { color: tan; }\n');
    fs.utimesSync(css, later, later);
    const v3 = await page();
    assert.notStrictEqual(v3, v2);
    // a new file and a removed one
    fs.writeFileSync(path.join(ui, 'js', 'new.js'), '');
    const v4 = await page();
    assert.notStrictEqual(v4, v3);
    fs.rmSync(path.join(ui, 'js', 'new.js'));
    assert.notStrictEqual(await page(), v4);
  } finally { await s.stop(); fs.rmSync(ui, { recursive: true, force: true }); }
});

test('the vendored trees stay out of the version: adding a build is not a deploy of ours', () => {
  const ui = fakeUi();
  try {
    const v = uiversion.compute(ui);
    fs.writeFileSync(path.join(ui, 'vendor', 'lib2.js'), '// lib 2.0\n');
    fs.mkdirSync(path.join(ui, 'audio'));
    fs.writeFileSync(path.join(ui, 'audio', 'x.m4a'), 'x');
    assert.strictEqual(uiversion.compute(ui), v);
    // a file merely spelled like one of them is ours
    fs.writeFileSync(path.join(ui, 'vendored.js'), '');
    assert.notStrictEqual(uiversion.compute(ui), v);
  } finally { fs.rmSync(ui, { recursive: true, force: true }); }
});

test('between page loads an asset request reuses the version instead of walking the tree', () => {
  const ui = fakeUi();
  try {
    const current = uiversion.tracker(ui, 60000);
    const v1 = current();
    fs.writeFileSync(path.join(ui, 'js', 'dep.js'), 'export const n = 22;\n');
    assert.strictEqual(current(), v1, 'inside the ttl: the answer it has');
    const v2 = current(true);
    assert.notStrictEqual(v2, v1, 'an HTML entry asks fresh');
    assert.strictEqual(current(), v2, 'and what it found is what the assets then match');
    const eager = uiversion.tracker(ui, -1);
    fs.writeFileSync(path.join(ui, 'js', 'dep.js'), 'export const n = 333;\n');
    assert.notStrictEqual(eager(), v2, 'past the ttl it looks again');
  } finally { fs.rmSync(ui, { recursive: true, force: true }); }
});

test('stamp moves our references and only ours', () => {
  const st = (h) => uiversion.stamp(h, 'VER');
  assert.strictEqual(st('<link href="/ui/app.css">'), '<link href="/ui/v/VER/app.css">');
  assert.strictEqual(st("<script src='/ui/js/main.js'>"), "<script src='/ui/v/VER/js/main.js'>");
  assert.strictEqual(st('url(/ui/img/a.png)'), 'url(/ui/v/VER/img/a.png)');
  for (const keep of ['"/ui/vendor/marked.umd.js"', '"/ui/env/sky.hdr"', '"/ui/audio/void.m4a"',
    '"/ui/manifest.webmanifest"', '"/ui/v/OLD/js/main.js"', 'see ui/js/main.js', '"/api/ui/x"', '"https://x/ui/y"']) {
    assert.strictEqual(st(keep), keep);
  }
  assert.strictEqual(st('"/ui/vendored.js"'), '"/ui/v/VER/vendored.js"', 'spelled like vendor, but ours');
  assert.deepStrictEqual(uiversion.split('v/abc/js/main.js'), { ver: 'abc', rel: 'js/main.js' });
  assert.deepStrictEqual(uiversion.split('js/v/main.js'), { ver: null, rel: 'js/v/main.js' });
  assert.deepStrictEqual(uiversion.split('v/main.js'), { ver: null, rel: 'v/main.js' });
});

// A module or a stylesheet that names a file of ours by its full /ui/ path
// steps out of the version: that file would be fetched from a path no deploy
// renames, on every load. Relative paths inherit the version; the stable trees
// have their own.
test('nothing of ours names another file of ours by an absolute /ui/ path', () => {
  const bad = [];
  (function walk(dir) {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, d.name);
      const rel = path.relative(UI, full);
      if (uiversion.STABLE.test(rel)) continue;
      if (d.isDirectory()) { walk(full); continue; }
      // sw.js is served from /sw.js, outside any version, and names the push icon
      if (!/\.(js|css)$/.test(d.name) || rel === 'sw.js') continue;
      const src = fs.readFileSync(full, 'utf8');
      for (const m of src.matchAll(/["'`(]\/ui\/(?!(?:vendor|env|audio)\/)[^"'`)\s]*/g)) bad.push(rel + ': ' + m[0].slice(1));
    }
  })(UI);
  assert.deepStrictEqual(bad, []);
});
