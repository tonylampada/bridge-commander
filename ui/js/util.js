// small shared helpers
export function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
export function ago(iso) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  return Math.floor(s / 86400) + 'd';
}
// "ago" labels are rendered as EMPTY spans carrying the timestamp, then filled
// in by refreshAgoLabels after every render pass (and on the periodic tick).
// Keeping the time-dependent text OUT of the markup keeps panel html strings
// stable, so the skip-identical render guards don't rebuild the DOM just
// because a minute passed.
export function agoSpanHtml(iso, cls) {
  return '<span' + (cls ? ' class="' + cls + '"' : '') + ' data-ago="' + esc(iso || '') + '"></span>';
}
export function refreshAgoLabels(root) {
  for (const el of (root || document).querySelectorAll('[data-ago]')) {
    const t = ago(el.dataset.ago);
    if (el.textContent !== t) el.textContent = t;
  }
}
// Assign innerHTML only when the markup actually changed since the LAST
// assignment through this helper (cached on the element — never read back from
// the live DOM, which post-passes like refreshAgoLabels mutate). Returns true
// when the DOM was rebuilt, so callers re-wire handlers only then.
export function setHtmlIfChanged(el, html) {
  if (el.__bcHtml === html) return false;
  el.__bcHtml = html;
  el.innerHTML = html;
  return true;
}
export function hhmm(iso) {
  try { return new Date(iso).toTimeString().slice(0, 5); } catch (e) { return ''; }
}
export function dayLabel(iso) {
  const d = new Date(iso), today = new Date();
  const key = d.toDateString();
  if (key === today.toDateString()) return 'today';
  const yd = new Date(today.getTime() - 86400000);
  if (key === yd.toDateString()) return 'yesterday';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// card `type` is first-class: plan | implementation | investigation.
// attributes.emoji still overrides for one-off flavor; unknown falls back to
// the neutral marker.
const TYPE_EMOJI = {
  plan: '🧠', implementation: '🔥', investigation: '🕵️',
};
export function cardEmoji(card) {
  const at = (card && card.attributes) || {};
  if (at.emoji) return String(at.emoji);
  if (card && card.type && TYPE_EMOJI[String(card.type).toLowerCase()]) return TYPE_EMOJI[String(card.type).toLowerCase()];
  return '▫️';
}

// The kanban tile carries the card's NUMBER, never the prefix: the owner's
// color already says whose card it is, so MNC- on forty tiles is noise. The
// rule is the trailing -<digits> of the id — an explicit id like
// pipeline-test-b6 has no number and gets no element at all, rather than a
// guess. (The table and the detail panel keep the full id — you copy ids there.)
export function cardNumHtml(id) {
  const m = /-(\d+)$/.exec(String(id || ''));
  return m ? '<span class="t-num">' + m[1] + '</span>' : '';
}

// attributes.prs — [{url, state: open|merged|closed}] — the only PR source on a card
const PR_STATES = new Set(['open', 'merged', 'closed']);
export function cardPrs(card) {
  const v = card && card.attributes && card.attributes.prs;
  if (!Array.isArray(v)) return [];
  return v.filter((e) => e && typeof e === 'object' && typeof e.url === 'string' && e.url);
}
// state is whitelisted before it reaches the class name (XSS-safe); unknown
// states render as open. withState adds the state word for the roomier detail view.
export function prChipHtml(pr, withState) {
  const state = PR_STATES.has(pr.state) ? pr.state : 'open';
  const m = /\/pull\/(\d+)\b/.exec(pr.url);
  const label = (m ? '#' + m[1] : 'PR') + (withState ? ' · ' + state : '');
  return '<a class="prchip pr-' + state + '" href="' + esc(pr.url) + '" target="_blank" rel="noopener"' +
    ' title="' + esc(pr.url) + ' (' + state + ')">' + esc(label) + '</a>';
}

// human file size (chat attachment chips)
export function fmtSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  return (n / (1024 * 1024)).toFixed(n < 10485760 ? 1 : 0) + ' MB';
}
export function isImageMime(m) { return /^image\//.test(String(m || '')); }
// 'audio' | 'video' | '' — what player a file gets, by mime first, then by the
// name's extension. A .webm plays in <video> whether or not it has a picture.
export function mediaKind(mime, name) {
  const m = /^(audio|video)\//.exec(String(mime || ''));
  if (m) return m[1];
  const n = String(name || '').split(/[?#]/)[0];
  if (/\.(mp3|wav|ogg|oga|m4a|aac|opus|flac)$/i.test(n)) return 'audio';
  if (/\.(mp4|webm|mov|m4v)$/i.test(n)) return 'video';
  return '';
}

// last path segment of a uri/path (query/hash stripped) — the artifact display name
export function uriBasename(uri) {
  const s = String(uri).replace(/[?#].*$/, '').replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

// The directory a file's relative references sit in — the absolute folder of a
// file:// (or bare absolute) uri, '' for anything without one (an attachment, an
// http url, a card body). What md() takes as its base, and what the /artifacts/
// directory serve keys on.
export function uriDir(uri) {
  const s = String(uri == null ? '' : uri).replace(/^file:\/\//, '');
  if (s[0] !== '/') return '';
  const i = s.lastIndexOf('/');
  return i > 0 ? s.slice(0, i) : '';
}

// The ARTIFACTS block: a two-column table (label | filename) so both columns
// line up down the whole list, wrapped in a container that scrolls SIDEWAYS
// when it does not fit. Filenames are never clipped to an ellipsis — the
// captain has to be able to read which file an entry points at.
// Lives here (not detail.js) because detail.js binds DOM at import time and
// this is the piece worth rendering in a test.
export function artifactsHtml(arts) {
  if (!arts.length) return '';
  return '<div class="dt-arts-head">artifacts</div><div class="arts-scroll"><table class="arts"><tbody>' +
    arts.map((a) => {
      const name = uriBasename(a.uri) || a.uri;
      const uri = /^https?:\/\//.test(a.uri)
        ? '<a class="a-uri" href="' + esc(a.uri) + '" target="_blank" rel="noopener" title="' + esc(a.uri) + '">' + esc(name) + '</a>'
        : '<code class="a-uri" data-view="' + esc(a.uri) + '" title="' + esc(a.uri) + ' — click to view">' + esc(name) + '</code>';
      return '<tr><td class="a-label">' + esc(a.label || name) + '</td><td>' + uri + '</td></tr>';
    }).join('') + '</tbody></table></div>';
}

// A card's timeline as the open detail shows it. The board card carries only
// its newest events (`eventsOmitted` counts the rest); `full` is the same card
// fetched whole (GET /api/cards/:id) when it was opened. The board's window is
// the fresher half, so it wins: the whole card contributes only what is older
// than the window. `missing` = events the merge still cannot show — the whole
// card is absent, belongs to another card, or ends before the window starts
// (more than a window's worth happened since it was fetched): fetch it again.
export function mergeCardEvents(boardCard, full) {
  const win = (boardCard && boardCard.events) || [];
  const omitted = (boardCard && boardCard.eventsOmitted) || 0;
  if (!omitted) return { events: win, missing: 0 };
  if (!full || full.id !== boardCard.id) return { events: win, missing: omitted };
  const all = full.events || [];
  const floor = win.length ? win[0].seq : Infinity;
  const older = all.filter((e) => e.seq < floor);
  const lastFull = all.length ? all[all.length - 1].seq : -Infinity;
  if (win.length && lastFull < floor) return { events: win, missing: omitted };
  return { events: older.concat(win), missing: 0 };
}

// The COLLAPSED LINE at the top of an open card. One row, filled in the order
// he reads it: the PR state first (the attribute he actually looks for), then
// as much of the last timeline event as the row has room for. The row never
// wraps — the CSS gives the event cell min-width:0 and an ellipsis, so a wide
// PR chip simply eats the room the event would have used, which IS the
// "drop whatever does not fit" rule.
// `emojiFor` resolves an event kind to its emoji (state.js owns the kinds map);
// passing it keeps this module import-free and testable.
// Lives here, not detail.js, for the same reason artifactsHtml does.
export function cardStripHtml(card, emojiFor) {
  const prs = cardPrs(card).map((pr) => prChipHtml(pr, true)).join('');
  const events = (card && card.events) || [];
  const last = events.length ? events[events.length - 1] : null;
  const em = last && emojiFor ? emojiFor(last.kind) : '';
  return '<span class="dt-strip-chev"></span>' +
    (prs ? '<span class="dt-strip-prs">' + prs + '</span>' : '') +
    (last
      ? '<span class="dt-strip-ev">' + (em ? esc(em) + ' ' : '') + esc(last.text || '') + '</span>'
      : '<span class="dt-strip-ev none">no events yet</span>');
}

// The PLAYBOOK chip on the card detail screen: which playbook card.start
// renders into the worker's brief. Shown on every card that can start — a card
// with none does not start, and that has to be visible before the drag, not
// discovered as an error after it. Plan cards never start, so they have none.
// `editable` buys the ✎ (the picker over /api/playbooks). It belongs to Backlog
// and only to Backlog: choosing the playbook is a decision made BEFORE the work,
// and a card that already started rendered its brief from the playbook it had —
// repointing it afterwards changes nothing about the running worker while
// reading as though it did. Outside Backlog (and on frozen snapshots) the chip
// shows the pointer and offers no editor.
// Lives here, not in detail.js, for the same reason artifactsHtml does.
export function playbookAttrHtml(card, editable) {
  if (card.type === 'plan') return '';
  return '<span class="attr attr-playbook' + (card.playbook ? '' : ' none') + '" data-card="' + esc(card.id) + '"' +
    (editable ? '' : ' title="the playbook is picked in Backlog, before the card starts"') + '>' +
    '<span class="k">playbook</span><span class="v">' + esc(card.playbook || 'none — cannot start') + '</span>' +
    (editable ? '<button type="button" class="owner-edit" title="pick the playbook">✎</button>' : '') +
    '</span>';
}

// Which lines of `next` the other hand touched, as 0-BASED line numbers: trim
// the identical head and the identical tail, and what is left in the middle is
// the change. Deliberately not a real diff — nothing here needs to know which
// old line a new line came from, and marking a couple of extra lines when a
// paragraph moves is a fine price for eight lines instead of an LCS. A pure
// deletion leaves no new lines to mark, so the seam gets the mark instead.
export function changedLines(prev, next) {
  const a = String(prev == null ? '' : prev).split('\n');
  const b = String(next == null ? '' : next).split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head &&
         a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const out = [];
  for (let i = head; i < b.length - tail; i++) out.push(i);
  if (!out.length && prev !== next) out.push(Math.min(head, b.length - 1));
  return out;
}

// human token count for the context bar tooltip (185709 → "186k", 1e6 → "1M")
export function fmtTokens(n) {
  if (!Number.isFinite(n)) return '?';
  if (n >= 1e6) return (n % 1e6 ? (n / 1e6).toFixed(1) : n / 1e6) + 'M';
  if (n >= 1000) return Math.round(n / 1000) + 'k';
  return String(n);
}

// context bar: used ÷ window from a lieutenant's/worker's agentStatus (the
// harness port's status(), refreshed at turn-end). Green → yellow (≥60%) →
// red (≥80% — auto-compact territory). No/partial status → no bar (graceful
// absence, like avatars).
export function ctxBarHtml(st) {
  if (!st || !(st.contextUsed > 0) || !(st.contextWindow > 0)) return '';
  const pct = Math.min(100, Math.round((st.contextUsed / st.contextWindow) * 100));
  const cls = pct >= 80 ? ' red' : pct >= 60 ? ' yellow' : '';
  const title = 'context: ' + fmtTokens(st.contextUsed) + ' / ' + fmtTokens(st.contextWindow)
    + ' tokens (' + pct + '%)' + (st.model ? ' — ' + st.model : '');
  return '<span class="ctx-bar" title="' + esc(title) + '">'
    + '<span class="ctx-fill' + cls + '" style="width:' + pct + '%"></span></span>';
}

// owed-reply indicator (chat header trigger + switcher rows): same tri-state
// visual language as the tile corner and the chat typing bubble — animated dots
// (owed, seen), static ⏳ (queued, not picked up), static amber ⚠ (stale).
export function owedIndHtml(state, stale) {
  if (!state) return '';
  if (stale) return '<span class="t-typing stale" title="no response yet — the lieutenant may be stuck">⚠</span>';
  if (state === 'queued') return '<span class="t-typing queued" title="delivered — not picked up yet">⏳</span>';
  return '<span class="t-typing" title="owes you a reply"><span class="tdot"></span><span class="tdot"></span><span class="tdot"></span></span>';
}

// green → yellow (≥60%) → red (≥80%) — the shared context-bar thresholds
function ctxFillCls(pct) { return pct >= 80 ? ' red' : pct >= 60 ? ' yellow' : ''; }
function barRowHtml(label, pct, val) {
  const bar = pct == null ? ''
    : '<span class="ctx-bar st-bar"><span class="ctx-fill' + ctxFillCls(pct) + '" style="width:' + pct + '%"></span></span>';
  return '<div class="st-row"><span class="st-lbl">' + esc(label) + '</span>'
    + bar + '<span class="st-val">' + esc(val) + '</span></div>';
}
// A rate-limit window's short label (10080min=1w, 1440min=1d, 60min=1h, else min),
// mirroring the server's fmtWindowLabel so codex limits read the same in-thread.
function windowLabel(minutes) {
  if (!Number.isFinite(minutes)) return 'rate';
  if (minutes % 10080 === 0) return (minutes / 10080) + 'w';
  if (minutes % 1440 === 0) return (minutes / 1440) + 'd';
  if (minutes % 60 === 0) return (minutes / 60) + 'h';
  return minutes + 'min';
}
// /status rich reply: model name, context usage as a real progress bar (reusing
// the chat-header context-bar visual language), plus rate-limit rows when present
// (codex). Fed the structured `status` payload the server attaches to the reply.
export function statusBlockHtml(st) {
  if (!st || typeof st !== 'object') return '';
  const rows = [];
  rows.push('<div class="st-model">' + esc(st.model || 'unknown') + (st.effort ? ' <span class="st-effort">(' + esc(st.effort) + ')</span>' : '') + '</div>');
  if (st.contextUsed > 0 && st.contextWindow > 0) {
    const pct = Math.min(100, Math.round((st.contextUsed / st.contextWindow) * 100));
    rows.push(barRowHtml('context', pct, fmtTokens(st.contextUsed) + ' / ' + fmtTokens(st.contextWindow) + ' · ' + pct + '%'));
  } else if (st.contextUsed > 0) {
    rows.push(barRowHtml('context', null, fmtTokens(st.contextUsed) + ' tokens'));
  }
  const rl = st.rateLimits || {};
  for (const key of ['primary', 'secondary']) {
    const w = rl[key];
    if (!w) continue;
    const pct = Number.isFinite(w.usedPercent) ? Math.min(100, Math.round(w.usedPercent)) : null;
    rows.push(barRowHtml(windowLabel(w.windowMinutes) + ' limit', pct, (pct == null ? '?' : pct) + '% used'));
  }
  return '<div class="status-block">' + rows.join('') + '</div>';
}

// attributes.artifacts — [{uri, label}] — resources hung on the card (briefs, docs)
export function cardArtifacts(card) {
  const v = card && card.attributes && card.attributes.artifacts;
  if (!Array.isArray(v)) return [];
  return v.filter((e) => e && typeof e === 'object' && typeof e.uri === 'string' && e.uri);
}
