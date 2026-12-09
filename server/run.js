'use strict';
// server/run.js — the ▶ on a chat code block: one shell snippet the captain
// clicked AND confirmed, run as the board's user in the workspace directory.
//
// Lieutenants hand the captain one-liners their own harness guard refuses to
// run (`gh pr merge …`). This is the door that saves him the trip to a
// terminal — so it is the captain's door only: nothing on the board calls it on
// its own, and the route refuses anything that is not a page of THIS board
// asking (originAllowed) from the tailnet (runRefusal).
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
//   - otherwise Origin must be the very host:port the request was sent to, and
//     that name must be one a rebinding attack cannot wear
// This is CSRF protection and nothing more. WHO may ask at all is runRefusal.
function originAllowed(origin, host) {
  let o;
  try { o = new URL(String(origin || '')); } catch (e) { return false; }
  if (o.protocol !== 'http:' && o.protocol !== 'https:') return false;
  return !!host && o.host === String(host).toLowerCase() && unforgeableHost(o.hostname);
}

// ---------- tailnet only ----------
// The board may also be published on a public https name behind a login proxy
// (config publicUrl — Cloudflare Access in front of a tunnel). That login is
// good enough for the board and not for a shell, so ▶ stops at the tailnet.
// Two checks, because the tunnel's connector runs on this machine and its
// requests arrive from loopback like the captain's own:

// Headers Cloudflare puts on everything it forwards.
const TUNNEL_HEADERS = ['cf-connecting-ip', 'cf-access-jwt-assertion', 'cf-ray'];
function viaTunnel(headers) {
  return TUNNEL_HEADERS.some((h) => headers && headers[h] != null);
}

// Loopback, or an address Tailscale hands out: 100.64.0.0/10 and
// fd7a:115c:a1e0::/48. Takes a socket's remoteAddress, IPv4-mapped form included.
function tailnetAddress(addr) {
  let a = String(addr || '').toLowerCase().replace(/%.*$/, '');
  if (a.startsWith('::ffff:') && net.isIPv4(a.slice(7))) a = a.slice(7);
  if (net.isIPv4(a)) {
    const p = a.split('.').map(Number);
    return p[0] === 127 || (p[0] === 100 && p[1] >= 64 && p[1] <= 127);
  }
  return net.isIPv6(a) && (a === '::1' || a.startsWith('fd7a:115c:a1e0:'));
}

// runRefusal(req) -> '' when this caller may run a snippet, else why not. Also
// what /api/config answers from, so a page that cannot run shows no ▶.
function runRefusal(req) {
  if (viaTunnel(req.headers)) return 'run is tailnet-only: this request came through the public address';
  const addr = req.socket && req.socket.remoteAddress;
  if (!tailnetAddress(addr)) return 'run is tailnet-only: ' + (addr || 'this address') + ' is neither loopback nor a tailnet address';
  return '';
}

module.exports = { runSnippet, originAllowed, runRefusal, viaTunnel, tailnetAddress, RUN_TIMEOUT_MS, RUN_COMMAND_MAX };
