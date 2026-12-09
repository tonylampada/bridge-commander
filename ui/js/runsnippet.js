// ▶ run on a chat code block: a lieutenant hands the captain a one-liner its
// own harness guard refuses to run (`gh pr merge …`), and this saves him the
// trip to a terminal. The click plus the confirm dialog showing the exact
// command IS the authorization — nothing here ever runs on its own. The server
// half is POST /api/run (server/run.js): `bash -lc` in the workspace, 120s.
//
// Not a terminal: no input, no streaming. The output and the exit code land
// under the block when the command ends, in a <details> that folds away.
import { api } from './api.js';
import { ansiToHtml } from './ansi.js';

const SHELL_LANGS = new Set(['bash', 'sh', 'shell', 'zsh']);
// The confirm dialog has to show ALL of what runs. Browsers cut a long dialog
// message short, so a block past these gets no ▶ at all — it is for snippets,
// and a script belongs in a terminal.
const MAX_CHARS = 1000, MAX_LINES = 10;
// …and nothing in it may be invisible or reorder what is displayed: zero-width
// and bidi controls, soft hyphen, control codes other than tab and newline.
const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f­​-‏‪-‮⁠-⁩﻿]/;

// runnableSnippet(code className, code text) -> the command ▶ would run, or ''
// for a block that gets no button. A fence with no language counts as shell:
// that is how most one-liners arrive.
export function runnableSnippet(className, text) {
  const lang = /\blanguage-(\S+)/.exec(className || '');
  if (lang && !SHELL_LANGS.has(lang[1].toLowerCase())) return '';
  const cmd = String(text == null ? '' : text).replace(/\s+$/, '');
  if (!cmd.trim() || cmd.length > MAX_CHARS || cmd.split('\n').length > MAX_LINES || UNSEEN.test(cmd)) return '';
  return cmd;
}

// What one result reads as, in the <summary>.
export function runSummary(r) {
  const secs = r.ms >= 0 ? ' · ' + (r.ms / 1000).toFixed(1) + 's' : '';
  if (r.failed) return '✗ ' + r.failed;
  if (r.error) return '✗ could not start: ' + r.error;
  if (r.timedOut) return '✗ timed out, killed' + secs;
  if (r.code == null) return '✗ killed' + (r.signal ? ' by ' + r.signal : '') + secs;
  return (r.code === 0 ? '✓' : '✗') + ' exit ' + r.code + secs;
}

// Runs by command text. The chat feed rebuilds its DOM on every push, so the
// state of a run cannot live on the node: a fresh block looks its command up
// here and shows the run in flight, or the last result, again.
const runs = new Map(); // command -> { running } | { res, open }
const MAX_RUNS = 50;

function paint(wrap) {
  const cmd = wrap.runCmd, run = runs.get(cmd);
  const btn = wrap.querySelector('.run-btn');
  if (btn) btn.disabled = !!(run && run.running);
  let out = wrap.querySelector('.run-out');
  if (!run) { if (out) out.remove(); return; }
  if (!out) {
    out = document.createElement('details');
    out.className = 'run-out';
    out.innerHTML = '<summary></summary><pre></pre>';
    wrap.appendChild(out);
  }
  const sum = out.querySelector('summary'), pre = out.querySelector('pre');
  out.ontoggle = null; // setting .open below must not read as the captain folding it
  if (run.running) {
    out.className = 'run-out running';
    sum.textContent = '⏳ running…';
    pre.hidden = true;
    out.open = false;
    return;
  }
  const r = run.res;
  out.className = 'run-out ' + (r.ok ? 'ok' : 'fail');
  sum.textContent = runSummary(r);
  pre.hidden = false;
  if (r.output) {
    pre.className = '';
    pre.innerHTML = (r.truncated ? '<span class="run-note">… earlier output dropped, this is the end of it\n</span>' : '')
      + ansiToHtml(r.output);
  } else {
    pre.className = 'run-note';
    pre.textContent = '(no output)';
  }
  out.open = run.open;
  out.ontoggle = () => { run.open = out.open; };
}

function repaint(cmd) {
  for (const wrap of document.querySelectorAll('.codewrap')) if (wrap.runCmd === cmd) paint(wrap);
}

async function runNow(cmd) {
  const cur = runs.get(cmd);
  if (cur && cur.running) return;
  // the exact text, and only OK runs it — Cancel, Esc and a dismissed dialog do not
  if (!confirm('Run this on the board\'s machine, in the workspace directory?\n\n' + cmd)) return;
  runs.delete(cmd); // re-insert at the end: the Map's order is the eviction order
  runs.set(cmd, { running: true });
  if (runs.size > MAX_RUNS) runs.delete(runs.keys().next().value);
  repaint(cmd);
  let res;
  try { res = await api.run(cmd); }
  catch (e) { res = { ok: false, failed: String((e && e.message) || e), output: '', ms: -1 }; }
  runs.set(cmd, { res, open: true });
  repaint(cmd);
}

// ▶ is for the tailnet, and for the logins config runEmails names
// (server/run.js): anyone else reaching the board through its public address
// would only ever get a 403, so they get no button. The server says
// which this page is, per request, in /api/config's `run`. Blocks drawn before
// the answer lands have their button taken back.
let blocked = false;
api.config().then((cfg) => {
  if (!cfg || cfg.run !== false) return;
  blocked = true;
  for (const wrap of document.querySelectorAll('.codewrap.runnable')) {
    wrap.classList.remove('runnable');
    for (const el of wrap.querySelectorAll('.run-btn, .run-out')) el.remove();
    delete wrap.runCmd;
  }
}, () => {}); // no answer: leave the button, the server refuses on its own

// mdEnhance's onCode hook (ui/js/md.js): called once per code block, when its
// wrapper is first built and BEFORE highlight.js runs — hljs writes the language
// it guessed back onto the class, and a guess must not decide what gets a ▶.
export function addRunButton(wrap, code) {
  const cmd = blocked ? '' : runnableSnippet(code.className, code.textContent);
  if (!cmd) return;
  wrap.runCmd = cmd;
  wrap.classList.add('runnable'); // buttons move under the code: nothing covers what is about to run
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'run-btn';
  btn.textContent = '▶ run';
  btn.title = 'run this on the board\'s machine (asks first)';
  btn.setAttribute('aria-label', 'run this command on the board\'s machine');
  btn.onclick = () => runNow(cmd);
  const btns = wrap.querySelector('.codebtns');
  btns.insertBefore(btn, btns.firstChild);
  paint(wrap);
}
