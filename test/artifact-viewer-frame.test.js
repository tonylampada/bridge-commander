'use strict';
// The artifact viewer gives every open its own iframe (MNC-327).
//
// It used to keep ONE iframe and point it at each page in turn. A frame that
// already holds a page and is navigated again adds an entry to the board's
// session history, so Back — the edge swipe, on a phone — walked the viewer
// through the pages it had shown before, under the title of the one just
// opened; and what a second navigation of a hidden frame does was left to the
// browser. A frame's first load adds no entry, so: a fresh frame per open, the
// old one removed, and no frame is ever navigated twice.
//
// detail.js binds DOM at import time, so this drives it against a stub DOM
// (the artifact-viewer-live.test.js trick) whose iframes record what was done
// to them: every `src` assignment, and whether they are still in the document.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

function fakeNode() {
  const store = {
    style: {}, classList: { add() {}, remove() {}, toggle() {} }, dataset: {},
    querySelectorAll: () => [], querySelector: () => null, closest: () => null,
  };
  return new Proxy(store, {
    get(t, k) {
      if (k in t) return t[k];
      if (typeof k !== 'string') return undefined;
      return (t[k] = /^(on|append|remove|replace|add|focus|scroll|load|pause|play|insert|set|get|blur|click)/.test(k)
        ? () => fakeNode() : fakeNode());
    },
    set(t, k, v) { t[k] = v; return true; },
  });
}

// An iframe that remembers its life: each navigation (a `src` assignment, or
// the attribute being removed — which browsers treat as "go to about:blank"),
// and whether it is the one in the document.
const frames = [];
function fakeFrame(inDocument) {
  const f = {
    id: '', hidden: false, inDocument, navigations: [],
    set src(v) { this.navigations.push(String(v)); },
    get src() { return this.navigations[this.navigations.length - 1] || ''; },
    removeAttribute(name) { if (name === 'src') this.navigations.push('about:blank'); },
    replaceWith(next) { this.inDocument = false; next.inDocument = true; },
    remove() { this.inDocument = false; },
  };
  frames.push(f);
  return f;
}
const live = () => frames.filter((f) => f.inDocument);

const nodes = new Map();
const byId = (id) => {
  if (!nodes.has(id)) nodes.set(id, id === 'av-frame' ? Object.assign(fakeFrame(true), { id }) : fakeNode());
  return nodes.get(id);
};
globalThis.document = {
  getElementById: byId,
  createElement: (tag) => (tag === 'iframe' ? fakeFrame(false) : fakeNode()),
  addEventListener() {},
  body: fakeNode(),
  querySelector: () => fakeNode(),
  querySelectorAll: () => [],
};
globalThis.window = { innerWidth: 1200, addEventListener() {}, location: { pathname: '/', search: '' } };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ name: 'notes.md', version: 'v1', content: '# notes\n' }) });

const detail = import(pathToFileURL(path.join(__dirname, '..', 'ui', 'js', 'detail.js')).href);
const DIR = '/tmp/card pages';
const pageUrl = (file) => '/artifacts/' + encodeURIComponent(DIR) + '/' + encodeURIComponent(file);

test('three HTML artifacts in a row: each one loads in a frame of its own', async () => {
  const m = await detail;
  const shownIn = [];
  for (const file of ['one.html', 'two.html', 'three.html', 'one.html']) {
    await m.openArtifact('file://' + DIR + '/' + file);
    const now = live();
    assert.strictEqual(now.length, 1, 'exactly one viewer iframe is in the document');
    const f = now[0];
    assert.strictEqual(f.id, 'av-frame', 'the new frame keeps the id the stylesheet sizes');
    assert.strictEqual(f.hidden, false);
    assert.deepStrictEqual(f.navigations, [pageUrl(file)],
      file + ' is the first and only page this frame was ever pointed at');
    assert.ok(!shownIn.includes(f), 'a frame that showed an earlier artifact is not reused');
    shownIn.push(f);
    m.closeArtifact();
  }
  for (const f of frames) {
    assert.ok(f.navigations.length <= 1,
      'no frame is navigated a second time — that is what puts artifact pages in the board\'s Back history');
  }
});

test('a text artifact opened after a page leaves no frame holding that page', async () => {
  const m = await detail;
  await m.openArtifact('file://' + DIR + '/two.html');
  const page = live()[0];
  assert.deepStrictEqual(page.navigations, [pageUrl('two.html')]);

  await m.openArtifact('file://' + DIR + '/notes.md');
  assert.strictEqual(page.inDocument, false, 'the frame that held the page is gone, and its page with it');
  const now = live();
  assert.strictEqual(now.length, 1);
  assert.strictEqual(now[0].hidden, true, 'the markdown preview shows no frame');
  assert.deepStrictEqual(now[0].navigations, [], 'and the standby frame holds nothing');
});
