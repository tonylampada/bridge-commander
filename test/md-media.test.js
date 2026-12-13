'use strict';
// `![x.mp3](attachment://id)` in board markdown is a player, not a broken image.
// Its own file: md.js configures marked + DOMPurify once per process, and this
// suite needs that first configure to land on its own DOMPurify stub.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

globalThis.marked = require(path.join(__dirname, '..', 'ui', 'vendor', 'marked.umd.js'));
const mdMod = import(pathToFileURL(path.join(__dirname, '..', 'ui', 'js', 'md.js')).href);

test('![x.mp3](attachment://id) renders a player, sanitized, with its src rewritten', async () => {
  const hooks = [];
  // A pass-through DOMPurify that drives the src hook the way the real one
  // does: once per src attribute of the tags it walks.
  globalThis.DOMPurify = {
    isSupported: true,
    addHook: (name, fn) => { if (name === 'uponSanitizeAttribute') hooks.push(fn); },
    sanitize(html) {
      return html.replace(/<(img|audio|video)([^>]*?) src="([^"]*)"/g, (all, tag, pre, src) => {
        const data = { attrName: 'src', attrValue: src };
        for (const h of hooks) h({ tagName: tag.toUpperCase() }, data);
        return '<' + tag + pre + ' src="' + data.attrValue + '"';
      });
    },
  };
  const { md } = await mdMod;
  const id = 'a1b2c3d4e5f60718';
  const out = md('![x.mp3](attachment://' + id + ')');
  assert.match(out, /<audio controls playsinline preload="metadata" src="\/api\/attachments\/a1b2c3d4e5f60718" title="x.mp3"><\/audio>/);
  assert.doesNotMatch(out, /<img/);
  // the extension can come from the source instead of the alt text
  assert.match(md('![listen](/media/reply.wav)'), /<audio [^>]*src="\/media\/reply.wav"/);
  for (const n of ['clip.mp4', 'clip.webm']) assert.match(md('![' + n + '](attachment://' + id + ')'), /<video controls/);
  for (const n of ['song.ogg', 'memo.m4a']) assert.match(md('![' + n + '](attachment://' + id + ')'), /<audio controls/);
  // an image stays an image
  assert.match(md('![shot.png](attachment://' + id + ')'), /<img src="\/api\/attachments\/a1b2c3d4e5f60718" alt="shot.png"/);
  delete globalThis.DOMPurify;
});

test('the vendored DOMPurify keeps <audio>/<video controls> (they are its own defaults)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'vendor', 'purify.min.js'), 'utf8');
  for (const w of ['"audio"', '"video"', '"controls"', '"preload"', '"playsinline"']) assert.ok(src.includes(w), w);
});
