'use strict';
// The version in the board's asset URLs.
//
// index.html goes out with every `/ui/…` reference of ours rewritten to
// `/ui/v/<ver>/…`, and the server answers `/ui/v/<ver>/<rel>` with `ui/<rel>`.
// The ES modules import each other by relative path, so one versioned entry
// carries the whole tree: `./mic.js` from `/ui/v/<ver>/js/chat.js` is
// `/ui/v/<ver>/js/mic.js`. A deploy is then a new set of URLs, and nothing that
// keeps a copy — Cloudflare's edge, an iOS home-screen app, a browser — has the
// new ones to be stale about. That lets them be kept forever (`immutable`).
//
// A UI-only deploy is a pull and no restart (OPERATIONS.md), so <ver> cannot be
// the commit the server read at boot. It is a hash over the ui/ tree as it is
// on disk now: every file's path, size and mtime.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Files that are replaced by adding a new path, never by changing one: the
// vendored builds, the room's sky, the keep-alive's loops. They are megabytes,
// they keep their plain `/ui/vendor/…` URLs across deploys, and they stay out
// of the hash. Anchored and cut at a separator: `ui/vendor/…` is one of them,
// a file merely spelled like it is ours.
const STABLE = /^(vendor|env|audio)([/\\]|$)/;

const VERSIONED = /^v\/([^/]+)\/(.+)$/;
// `/ui/v/<ver>/js/main.js` as serveStatic sees it (`v/<ver>/js/main.js`) →
// { ver, rel: 'js/main.js' }; a plain path comes back with ver null.
function split(rel) {
  const m = VERSIONED.exec(rel);
  return m ? { ver: m[1], rel: m[2] } : { ver: null, rel };
}

function compute(uiDir) {
  const h = crypto.createHash('sha1');
  (function walk(dir, rel) {
    let names;
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of names) {
      const r = rel ? rel + '/' + d.name : d.name;
      if (STABLE.test(r)) continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) { walk(full, r); continue; }
      let st;
      try { st = fs.statSync(full); } catch (e) { continue; } // gone mid-pull: the next look sees it
      h.update(r + '\0' + st.size + '\0' + st.mtimeMs + '\n');
    }
  })(uiDir, '');
  return h.digest('hex').slice(0, 12);
}

// tracker(uiDir) → current(fresh?). The tree is ~170 stats; an asset request
// reuses the answer for ttlMs, since a page asks for sixty modules at once. An
// HTML entry asks `fresh`: it is what hands the version out, so a pull shows
// in the very next page load, and the modules that load asks for then match.
function tracker(uiDir, ttlMs = 2000) {
  let ver = '';
  let at = -Infinity;
  return function current(fresh) {
    const now = Date.now();
    if (fresh || now - at > ttlMs) { ver = compute(uiDir); at = now; }
    return ver;
  };
}

// Every reference of ours in an HTML entry, moved under the version. Left
// alone: the stable trees (their URLs are their version), a reference that
// already has one, and the manifest — a home-screen app is identified by its
// manifest's URL, which therefore must not change with every deploy.
const OURS = /(["'(])\/ui\/(?!(?:v|vendor|env|audio)\/|manifest\.webmanifest)/g;
function stamp(html, ver) {
  return html.replace(OURS, '$1/ui/v/' + ver + '/');
}

module.exports = { STABLE, split, compute, tracker, stamp };
