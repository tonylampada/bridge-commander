'use strict';
// server/run.js — the ▶ on a chat code block: one shell snippet the captain
// clicked AND confirmed, run as the board's user in the workspace directory.
//
// Lieutenants hand the captain one-liners their own harness guard refuses to
// run (`gh pr merge …`). This is the door that saves him the trip to a
// terminal — so it is the captain's door only: nothing on the board calls it on
// its own, and the route refuses anything that is not a page of THIS board
// asking (originAllowed below).
//
// Deliberately not a terminal: no stdin, no tty, no streaming. `bash -lc`, a
// timeout that kills the whole process group, the tail of stdout+stderr.
const net = require('node:net');
const { runOne } = require('./hooks');

const RUN_TIMEOUT_MS = 120000;
const RUN_OUTPUT_CAP = 64 * 1024; // the tail kept — where a command says why it gave up
const RUN_COMMAND_MAX = 16 * 1024;

// runSnippet(command, cwd, timeoutMs?) -> { code, signal, timedOut, error?, output, truncated, ms }
// Never rejects: a command that fails is a result, not an exception.
async function runSnippet(command, cwd, timeoutMs) {
  const r = await runOne('run', 'bash', ['-lc', command], process.env, cwd,
    timeoutMs > 0 ? timeoutMs : RUN_TIMEOUT_MS, { tail: true, cap: RUN_OUTPUT_CAP });
  const out = { code: r.code, signal: r.signal, timedOut: r.timedOut, output: r.output, truncated: r.truncated, ms: r.ms };
  if (r.error) out.error = r.error;
  return out;
}

// A hostname no outside page can be made to answer for: an IP literal, a
// single-label name (the machine itself, `localhost`), or a tailnet name. A
// dotted public name is exactly what DNS rebinding points at this address.
function unforgeableHost(hostname) {
  const h = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  return net.isIP(h) > 0 || !h.includes('.') || h.endsWith('.ts.net');
}

// Is this POST coming from a page of this board? The board has no login — the
// network is the auth boundary — which is fine for moving a card and not fine
// for a shell: any site the captain has open can aim a form at the board's
// address. A browser names the page it posts from in Origin and a page cannot
// forge it, so:
//   - no Origin, or one that does not parse → no (browsers always send it on a POST)
//   - Origin is the board's configured publicUrl → yes (the https address,
//     where a proxy in front may have rewritten Host)
//   - otherwise Origin must be the very host:port the request was sent to, and
//     that name must be one a rebinding attack cannot wear
function originAllowed(origin, host, publicUrl) {
  let o;
  try { o = new URL(String(origin || '')); } catch (e) { return false; }
  if (o.protocol !== 'http:' && o.protocol !== 'https:') return false;
  if (publicUrl) {
    try { if (new URL(publicUrl).origin === o.origin) return true; } catch (e) {}
  }
  return !!host && o.host === String(host).toLowerCase() && unforgeableHost(o.hostname);
}

module.exports = { runSnippet, originAllowed, RUN_TIMEOUT_MS, RUN_COMMAND_MAX };
