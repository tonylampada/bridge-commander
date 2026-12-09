'use strict';
// ui/js/runsnippet.js — which chat code blocks get a ▶, and how a result
// reads. The rule that matters: the confirm dialog must show ALL of what runs,
// so a block the dialog could not show whole, or one carrying characters that
// do not show, gets no button. The click-through is e2e/runsnippet.e2e.js.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const mod = import(pathToFileURL(path.join(__dirname, '..', 'ui', 'js', 'runsnippet.js')).href);

test('shell fences and bare fences are runnable; other languages are not', async () => {
  const { runnableSnippet } = await mod;
  const cmd = 'gh pr merge 178 -R o/r --squash';
  for (const cls of ['language-bash', 'language-sh', 'language-shell', 'language-zsh', 'language-BASH', '', undefined]) {
    assert.strictEqual(runnableSnippet(cls, cmd + '\n'), cmd, String(cls));
  }
  for (const cls of ['language-python', 'language-js', 'language-text', 'language-diff', 'language-console', 'language-mermaid']) {
    assert.strictEqual(runnableSnippet(cls, cmd), '', cls);
  }
  // hljs writes its own classes beside the fence's: the fence still decides
  assert.strictEqual(runnableSnippet('hljs language-bash', cmd), cmd);
});

test('the command is the block as written, minus trailing whitespace', async () => {
  const { runnableSnippet } = await mod;
  assert.strictEqual(runnableSnippet('', '  a &&\n\tb  \n\n'), '  a &&\n\tb');
  assert.strictEqual(runnableSnippet('', ''), '');
  assert.strictEqual(runnableSnippet('', ' \n \n'), '');
});

test('a block the dialog could not show whole gets no button', async () => {
  const { runnableSnippet } = await mod;
  assert.ok(runnableSnippet('', 'x'.repeat(1000)));
  assert.strictEqual(runnableSnippet('', 'x'.repeat(1001)), '');
  assert.ok(runnableSnippet('', Array(10).fill('echo').join('\n')));
  assert.strictEqual(runnableSnippet('', Array(11).fill('echo').join('\n')), '');
});

test('nothing invisible may ride in what runs', async () => {
  const { runnableSnippet } = await mod;
  for (const [name, ch] of [
    ['zero-width space', '​'], ['right-to-left override', '‮'], ['bidi isolate', '⁦'],
    ['BOM', '﻿'], ['soft hyphen', '­'], ['carriage return', '\r'], ['escape', '\u001b'], ['NUL', '\u0000'],
  ]) {
    assert.strictEqual(runnableSnippet('language-bash', 'echo safe' + ch + '; rm -rf x'), '', name);
  }
  assert.ok(runnableSnippet('language-bash', 'echo "olá, capitão ✓"'), 'ordinary non-ASCII is fine');
});

test('a result reads as its exit, and says so when it never got one', async () => {
  const { runSummary } = await mod;
  assert.strictEqual(runSummary({ ok: true, code: 0, ms: 420 }), '✓ exit 0 · 0.4s');
  assert.strictEqual(runSummary({ ok: false, code: 3, ms: 1250 }), '✗ exit 3 · 1.3s');
  assert.strictEqual(runSummary({ ok: false, code: null, timedOut: true, signal: 'SIGKILL', ms: 120000 }), '✗ timed out, killed · 120.0s');
  assert.strictEqual(runSummary({ ok: false, code: null, signal: 'SIGTERM', ms: 900 }), '✗ killed by SIGTERM · 0.9s');
  assert.strictEqual(runSummary({ ok: false, code: null, error: 'spawn bash ENOENT', ms: 2 }), '✗ could not start: spawn bash ENOENT');
  assert.strictEqual(runSummary({ ok: false, failed: 'Failed to fetch', ms: -1 }), '✗ Failed to fetch');
});
