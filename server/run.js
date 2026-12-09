'use strict';
// server/run.js — the ▶ on a chat code block: one shell snippet the captain
// clicked AND confirmed, run as the board's user in the workspace directory.
//
// Lieutenants hand the captain one-liners their own harness guard refuses to
// run (`gh pr merge …`). This is the door that saves him the trip to a
// terminal — so it is the captain's door only: nothing on the board calls it on
// its own, and the route refuses anything that is not a page of THIS board
// asking (originAllowed) from the tailnet — or through the public address as
// one of the people config runEmails names (runRefusal).
//
// Deliberately not a terminal: no stdin, no tty, no streaming. `bash -lc`, a
// timeout that kills the whole process group, the tail of stdout+stderr.
const crypto = require('node:crypto');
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
//   - on the tailnet, Origin must be the very host:port the request was sent
//     to, and that name must be one a rebinding attack cannot wear
//   - through the tunnel (`publicUrl` given), Origin must be publicUrl's and
//     nothing else: the page is the one Cloudflare serves under that name
// This is CSRF protection and nothing more. WHO may ask at all is runRefusal.
function originAllowed(origin, host, publicUrl) {
  let o;
  try { o = new URL(String(origin || '')); } catch (e) { return false; }
  if (o.protocol !== 'http:' && o.protocol !== 'https:') return false;
  if (publicUrl != null) {
    try { return o.origin === new URL(String(publicUrl)).origin; } catch (e) { return false; }
  }
  return !!host && o.host === String(host).toLowerCase() && unforgeableHost(o.hostname);
}

// ---------- who may ask ----------
// The tailnet, as ever. The board may also be published on a public https name
// behind a login proxy (config publicUrl — Cloudflare Access in front of a
// tunnel). Passing that login is good enough for the board and not for a
// shell, so a request that came through it runs only for an email config
// runEmails names, proven by the token our Access team signs (accessRefusal).
// The tunnel's connector runs on this machine and its requests arrive from
// loopback like the captain's own, so the headers are the only tell:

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

// ---------- through Cloudflare Access ----------
// Access puts a JWT on every request it lets through: RS256, signed by the
// team's own keys, with the email that logged in. Anyone can open a team of
// their own and have it sign any email, so a signature counts only from the
// team config runTeam names: `iss` must be https://<runTeam>.cloudflareaccess.com
// and the keys come from that address and no other — nothing in the token
// chooses where we look.
const ACCESS_TEAM = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CERTS_TTL_MS = 60 * 60 * 1000;
const CERTS_RETRY_MS = 60 * 1000;   // an unknown kid, or a fetch that failed: not before this
const CERTS_FETCH_MS = 5000;
const certCache = new Map();        // certs url -> { at, keys: Map(kid -> KeyObject) }

// BC_ACCESS_CERTS_URL replaces the team's address — for tests, and for nothing
// else: whoever serves those keys signs for everyone.
function certsUrl(team) {
  return process.env.BC_ACCESS_CERTS_URL || 'https://' + team + '.cloudflareaccess.com/cdn-cgi/access/certs';
}

// -> Map(kid -> KeyObject), or null when the keys could not be had.
async function fetchCerts(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(CERTS_FETCH_MS), redirect: 'error' });
    if (!r.ok) return null;
    const keys = new Map();
    for (const jwk of (await r.json()).keys || []) {
      if (!jwk || jwk.kty !== 'RSA' || typeof jwk.kid !== 'string') continue;
      try { keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' })); } catch (e) {}
    }
    return keys;
  } catch (e) { return null; }
}

// The team's key with this kid, from the cache when it can be. Keys rotate, so
// a kid the cache has never seen earns one fresh look — at most one a minute.
async function accessKey(team, kid) {
  const url = certsUrl(team);
  let c = certCache.get(url);
  const age = c ? Date.now() - c.at : Infinity;
  if (age > CERTS_TTL_MS || (!c.keys.has(kid) && age > CERTS_RETRY_MS)) {
    const got = await fetchCerts(url);
    // a failed fetch keeps what we had and comes back in a minute, not an hour
    c = { at: Date.now() - (got ? 0 : CERTS_TTL_MS - CERTS_RETRY_MS), keys: got || (c && c.keys) || new Map() };
    certCache.set(url, c);
  }
  return c.keys.get(kid) || null;
}

const b64json = (s) => JSON.parse(Buffer.from(String(s), 'base64url').toString('utf8'));

// accessRefusal(token, { emails, team }) -> '' when the token is one our team
// signed, still valid, for an email on the list; else why not.
//   emails: config runEmails. Empty means nobody runs through the tunnel.
//   team:   config runTeam (`myteam`, or the whole myteam.cloudflareaccess.com).
//           Unset means nobody, too.
// The cheap checks come first, so only a token that claims an allowed email
// costs a look at the keys.
async function accessRefusal(token, opts) {
  const o = opts || {};
  const emails = (Array.isArray(o.emails) ? o.emails : [])
    .filter((e) => typeof e === 'string' && e.trim()).map((e) => e.trim().toLowerCase());
  if (!emails.length) return 'nobody is allowed (config runEmails is empty)';
  const team = typeof o.team === 'string' ? o.team.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\.cloudflareaccess\.com\/?$/, '') : '';
  if (!ACCESS_TEAM.test(team)) return 'nobody is allowed (config runTeam is ' + (team ? 'not a Cloudflare Access team name' : 'unset') + ')';
  if (typeof token !== 'string' || !token) return 'no Cloudflare Access token on the request';
  const parts = token.split('.');
  let head, claims;
  try { head = b64json(parts[0]); claims = b64json(parts[1]); } catch (e) {}
  if (parts.length !== 3 || !head || !claims || typeof head !== 'object' || typeof claims !== 'object') return 'the Access token is malformed';
  if (head.alg !== 'RS256' || typeof head.kid !== 'string') return 'the Access token is not RS256 with a key id';
  if (claims.iss !== 'https://' + team + '.cloudflareaccess.com') return 'the Access token is not from team ' + team;
  const now = Date.now() / 1000;
  if (typeof claims.exp !== 'number' || claims.exp <= now) return 'the Access token has expired';
  if (typeof claims.nbf === 'number' && claims.nbf > now + 60) return 'the Access token is not valid yet';
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  if (!email || !emails.includes(email)) return (email || 'a token with no email') + ' is not in config runEmails';
  const key = await accessKey(team, head.kid);
  if (!key) return 'no key to check the Access token against';
  let good = false;
  try {
    good = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), key, Buffer.from(parts[2], 'base64url'));
  } catch (e) {}
  return good ? '' : 'the Access token has a bad signature';
}

// runRefusal(req, { emails, team }) -> '' when this caller may run a snippet,
// else why not. Also what /api/config answers from, so a page that cannot run
// shows no ▶. The connection is loopback or tailnet either way; one that
// Cloudflare forwarded must also carry a token accessRefusal takes.
async function runRefusal(req, opts) {
  const addr = req.socket && req.socket.remoteAddress;
  if (!tailnetAddress(addr)) return 'run is tailnet-only: ' + (addr || 'this address') + ' is neither loopback nor a tailnet address';
  if (!viaTunnel(req.headers)) return '';
  const why = await accessRefusal(req.headers['cf-access-jwt-assertion'], opts);
  return why ? 'run through the public address refused: ' + why : '';
}

module.exports = { runSnippet, originAllowed, runRefusal, accessRefusal, viaTunnel, tailnetAddress, RUN_TIMEOUT_MS, RUN_COMMAND_MAX };
