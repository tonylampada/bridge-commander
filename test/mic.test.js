'use strict';
// ui/js/mic.js — the microphone on the chat composer, and the dictation view it
// opens. How the view looks is a screenshot's problem; this is the part
// underneath: which state a take is in, what is asked of the engine and when,
// which answer is allowed to reach the composer, and what is let go of.
//
// mic.js imports only callcore.js's pure functions and takes its elements as
// arguments, which is why this test can exist — the rest of chat.js pulls in
// half the board. What it touches of the browser (getUserMedia, AudioContext,
// fetch) is stubbed below, so the state machine is driven rather than read.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MOD = pathToFileURL(path.join(__dirname, '..', 'ui', 'js', 'mic.js')).href;
const tick = () => new Promise((r) => setTimeout(r, 0));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// until(cond): the engine is a promise and the live loop a timer, so "after the
// next answer" is a condition to wait for, not a number of ticks to count.
async function until(cond, what) {
  for (let i = 0; i < 400; i++) { if (cond()) return; await wait(2); }
  assert.fail('never happened: ' + (what || cond));
}

// ---- the page, as far as mic.js can tell -----------------------------------

function el(tag) {
  const n = {
    tag, id: '', className: '', type: '', title: '', textContent: '', value: '',
    hidden: false, disabled: false, children: [], listeners: {}, attrs: {}, dataset: {}, style: {},
    focused: 0, blurred: 0, caret: null, scrollTop: 0, scrollHeight: 0,
    insertBefore(child, before) {
      const i = n.children.indexOf(before);
      n.children.splice(i < 0 ? n.children.length : i, 0, child);
      return child;
    },
    appendChild(child) { n.children.push(child); return child; },
    setAttribute(k, v) { n.attrs[k] = String(v); },
    addEventListener(ev, fn) { (n.listeners[ev] ||= []).push(fn); },
    dispatchEvent(e) { for (const fn of n.listeners[e.type] || []) fn(e); return true; },
    setSelectionRange(a, b) { n.caret = [a, b]; n.selectionStart = a; n.selectionEnd = b; },
    focus() { n.focused++; },
    blur() { n.blurred++; },
  };
  return n;
}
function find(root, cls) {
  if (String(root.className).split(' ').includes(cls)) return root;
  for (const c of root.children) { const hit = find(c, cls); if (hit) return hit; }
  return null;
}

const RATE = 16000;                  // the fake context's rate: one sample in, one sample out
const FRAME = 1024;
const WAV = (frames) => 44 + frames * FRAME * 2;

let docKeys = [];
let docOn = {};                      // every listener the page was given, by event
let winOn = {};
let store = null;                    // localStorage
let contexts = [];
let posted = [];
let tracksStopped = 0;
let gum = null;                      // what getUserMedia does this test
let engine = null;                   // what the engine answers: (n, size) → text | Response-ish

class FakeContext {
  constructor() { this.sampleRate = RATE; this.state = 'suspended'; this.destination = {}; this.closed = false; contexts.push(this); }
  resume() { this.state = 'running'; return Promise.resolve(); }
  close() { this.closed = true; this.state = 'closed'; return Promise.resolve(); }
  createMediaStreamSource(stream) { return { stream, connect() {}, disconnect() {} }; }
  createScriptProcessor(size) { this.proc = { size, onaudioprocess: null, connect() {}, disconnect() {} }; return this.proc; }
  createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
}
// n frames of sound at one level, as the processor would hand them over
function feed(n, amp = 0.2, ctx = contexts[contexts.length - 1]) {
  for (let i = 0; i < n; i++) {
    if (!ctx.proc || !ctx.proc.onaudioprocess) return;
    ctx.proc.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(FRAME).fill(amp) } });
  }
}

function fakeStream() {
  const track = { stop() { tracksStopped++; }, addEventListener(ev, fn) { track[ev] = fn; } };
  return { getTracks: () => [track], getAudioTracks: () => [track], track };
}

function fakeStore(had = {}) {
  const m = { ...had };
  return { m, getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: (k) => { delete m[k]; } };
}
// the page is put away, or handed back, the way a phone does it
function hide() { global.document.hidden = true; for (const fn of docOn.visibilitychange || []) fn({ type: 'visibilitychange' }); }
function show() { global.document.hidden = false; for (const fn of docOn.visibilitychange || []) fn({ type: 'visibilitychange' }); }

function fakePage() {
  docKeys = []; docOn = {}; winOn = {}; contexts = []; posted = []; tracksStopped = 0;
  gum = async () => fakeStream();
  engine = () => 'olá capitão';
  global.document = {
    hidden: false,
    createElement: (tag) => el(tag),
    addEventListener(ev, fn) { if (ev === 'keydown') docKeys.push(fn); (docOn[ev] ||= []).push(fn); },
  };
  global.window = { addEventListener(ev, fn) { (winOn[ev] ||= []).push(fn); } };
  store = fakeStore();
  Object.defineProperty(global, 'localStorage', { configurable: true, writable: true, value: store });
  delete global.location;
  Object.defineProperty(global, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: (c) => gum(c) } },
  });
  global.isSecureContext = true;
  global.AudioContext = FakeContext;
  delete global.webkitAudioContext;
  global.fetch = async (url, init) => {
    const file = init.body.get('file');
    const p = { url, init, name: file.name, type: file.type, size: file.size, n: posted.length };
    posted.push(p);
    const a = await engine(p.n, p.size, p);
    if (a && typeof a === 'object') return a;
    return { ok: true, status: 200, json: async () => ({ text: a }) };
  };
}

// The chat panel with the sheet in it — the control grid (`shell`) holding the
// field, the field holding the textarea — and a mic mounted on it. `doneMs: 0`
// skips the moment the landed piece stays highlighted, so a take is at rest the
// instant its text lands; the tests of that moment ask for it by name.
async function page(over = {}) {
  const { mountMic } = await import(MOD);
  const panel = el('section');
  const shell = el('div');
  const field = el('div');
  const input = el('textarea');
  const errEl = el('div');
  errEl.hidden = true;
  field.children.push(input);
  shell.children.push(field);
  panel.children.push(shell);
  const sent = [];
  const changes = [];
  const mic = mountMic({
    shell, field, input, errEl, panel, stt: true, partialMs: 4, doneMs: 0,
    onSend: () => sent.push(input.value),
    onChange: (m) => changes.push(m),
    telemetry: { add() {}, flush() {} },
    ...over,
  });
  const btn = mic ? mic.btn : null;
  const part = (cls) => find(shell, cls);
  const root = mic ? part('dict-mirror') : null;
  return {
    panel, shell, field, input, errEl, mic, btn, sent, changes, root,
    // ↑ is the composer's own button: chat.js hands its press to the take
    send: mic && { onclick: () => mic.send() },
    // ■ is the mic button itself, for as long as a take is on
    stop: btn, discard: mic && part('dict-discard'),
    live: mic && part('dict-live'), before: mic && part('dict-before'), after: mic && part('dict-after'),
    hint: mic && part('dict-hint'),
    // the whole message as the mirror shows it
    shown: () => part('dict-before').textContent + part('dict-live').textContent + part('dict-after').textContent,
    // he types: the box holds this, the caret (or selection) is here
    type(value, start = value.length, end = start) { input.value = value; input.selectionStart = start; input.selectionEnd = end; },
    status: mic && part('dict-status'), clock: mic && part('dict-clock'),
    state: () => btn.dataset.state,
    // what the page is told: data-mic on the panel
    ui: () => panel.dataset.mic,
    // tap, and wait for the microphone
    async open() { btn.onclick(); await until(() => btn.dataset.state !== 'opening', 'the microphone'); },
  };
}

// A test that fails mid-take must not leave its clock running: the suite would
// never exit, and the failure would read as a hang.
test.afterEach(() => { for (const fn of docKeys) fn({ key: 'Escape' }); });

const key = (k, extra = {}) => {
  const e = { key: k, prevented: false, stopped: false, preventDefault() { e.prevented = true; }, stopPropagation() { e.stopped = true; }, ...extra };
  for (const fn of docKeys) fn(e);
  return e;
};

// ---- the state machine, on its own ------------------------------------------

test('a take: idle → opening → recording → finalizing → sent, or → edit', async () => {
  const { nextMicState: next } = await import(MOD);
  let s = 'idle';
  s = next(s, 'tap'); assert.equal(s, 'opening');
  s = next(s, 'ready'); assert.equal(s, 'recording');
  s = next(s, 'send'); assert.equal(s, 'finalizing');
  assert.equal(next(s, 'final', { intent: 'send' }), 'sent');
  assert.equal(next(s, 'final', { intent: 'edit' }), 'edit');
  assert.equal(next(next('recording', 'edit'), 'final', { intent: 'edit' }), 'edit');
});

test('discard ends a take from anywhere in it, and means nothing at rest', async () => {
  const { nextMicState: next } = await import(MOD);
  for (const s of ['opening', 'recording', 'finalizing', 'failed']) assert.equal(next(s, 'discard'), 'discarded', s);
  for (const s of ['idle', 'sent', 'edit', 'discarded']) assert.equal(next(s, 'discard'), s, s);
});

test('a final that fails keeps the take: failed, and ↑ or ■ asks again', async () => {
  const { nextMicState: next } = await import(MOD);
  assert.equal(next('finalizing', 'error'), 'failed');
  assert.equal(next('failed', 'send'), 'finalizing');
  assert.equal(next('failed', 'edit'), 'finalizing');
  assert.equal(next('recording', 'error'), 'recording');       // a failed preview is not a failed take
  assert.equal(next('finalizing', 'empty'), 'discarded');      // nothing was heard
});

test('the next tap starts from wherever the last take came to rest', async () => {
  const { nextMicState: next, micResting, MIC_STATES } = await import(MOD);
  for (const s of ['idle', 'sent', 'edit', 'discarded']) assert.equal(next(s, 'tap'), 'opening', s);
  for (const s of ['opening', 'recording', 'finalizing', 'failed']) assert.equal(next(s, 'tap'), s, s);
  assert.deepEqual(MIC_STATES.filter(micResting), ['idle', 'sent', 'edit', 'discarded']);
  assert.equal(next('opening', 'refused'), 'idle');
});

test('an event out of place changes nothing', async () => {
  const { nextMicState: next } = await import(MOD);
  assert.equal(next('idle', 'send'), 'idle');
  assert.equal(next('idle', 'final'), 'idle');
  assert.equal(next('opening', 'send'), 'opening');            // nothing recorded yet
  assert.equal(next('recording', 'final'), 'recording');       // a stale answer
  assert.equal(next('finalizing', 'send'), 'finalizing');      // a second press of ↑
  assert.equal(next('recording', 'ready'), 'recording');
  assert.equal(next('recording', 'nonsense'), 'recording');
});

test('a piece goes in at the caret, spaced from its neighbours, the caret left after it', async () => {
  const { insertAt, seam } = await import(MOD);
  assert.deepEqual(insertAt('', 0, 0, 'olá'), { value: 'olá', caret: 3 });
  assert.deepEqual(insertAt('ada,', 4, 4, 'olá'), { value: 'ada, olá', caret: 8 });            // at the end: today's append
  assert.deepEqual(insertAt('ada, ', 5, 5, 'olá'), { value: 'ada, olá', caret: 8 });
  assert.deepEqual(insertAt('um três', 2, 2, 'dois'), { value: 'um dois três', caret: 7 });      // "um| três"
  assert.deepEqual(insertAt('um três', 3, 3, 'dois'), { value: 'um dois três', caret: 7 });      // "um |três"
  assert.deepEqual(insertAt('três', 0, 0, 'dois'), { value: 'dois três', caret: 4 });            // at the start
  assert.deepEqual(insertAt('um XX três', 3, 5, 'dois'), { value: 'um dois três', caret: 7 });   // over a selection
  assert.deepEqual(insertAt('ok.', 2, 2, 'então'), { value: 'ok então.', caret: 8 });            // no space before a full stop
  assert.deepEqual(insertAt('abc', undefined, undefined, 'd'), { value: 'abc d', caret: 5 });    // no caret known: the end
  assert.deepEqual(insertAt('abc', 99, 99, 'd'), { value: 'abc d', caret: 5 });
  assert.deepEqual(seam('um três', 2, 2), { before: 'um', after: ' três', lead: ' ', trail: '' });
});

test('the small ones: where a segment is cut, how text joins, how the clock reads', async () => {
  const { quietest, joinText, clock } = await import(MOD);
  assert.equal(quietest([-20, -30, -60, -25, -70, -10], 1, 4), 2);   // the quietest INSIDE the window
  assert.equal(quietest([-20, -30], 1, 2), 1);
  assert.equal(joinText('ada,', 'olá'), 'ada, olá');
  assert.equal(joinText('ada, ', 'olá'), 'ada, olá');
  assert.equal(joinText('', 'olá'), 'olá');
  assert.equal(joinText('ada', ''), 'ada');
  assert.equal(clock(0), '0:00');
  assert.equal(clock(7900), '0:07');
  assert.equal(clock(125000), '2:05');
});

// ---- mounting ----------------------------------------------------------------

test('no stt on the board: no button, no mirror, nothing added to the sheet', async () => {
  fakePage();
  const p = await page({ stt: false });
  assert.equal(p.mic, null);
  assert.deepEqual(p.shell.children, [p.field]);      // the sheet's own controls and nothing else
  assert.deepEqual(p.field.children, [p.input]);      // the field is the textarea
  assert.equal(p.panel.dataset.mic, undefined);       // index.html's "idle" is never touched
  assert.equal(docKeys.length, 0);
});

test('with stt: the mic, ✕ and the waveform join the control row, the mirror waits hidden in the field', async () => {
  fakePage();
  const p = await page();
  const [field, discard, left, btn, right] = p.shell.children;
  assert.equal(p.shell.children.length, 5);
  assert.equal(field, p.field);
  assert.equal(btn, p.btn);
  assert.equal(btn.id, 'chat-mic');
  assert.match(btn.innerHTML, /#i-mic/);
  assert.match(btn.innerHTML, /#i-stop/);             // the same button is ■ during a take
  assert.equal(discard, p.discard);
  assert.equal(discard.hidden, true);                 // nothing to throw away yet
  assert.ok(find(left, 'dict-wave') && find(right, 'dict-wave'));   // a wing of waveform either side of the mic
  assert.equal(find(right, 'dict-clock'), p.clock);
  assert.deepEqual(p.field.children, [p.input, p.root]);
  assert.equal(p.root.id, 'chat-dictation');
  assert.equal(p.root.hidden, true);
  assert.equal(p.state(), 'idle');
  assert.equal(p.ui(), 'idle');
  assert.equal(p.mic.active(), false);
});

// The captain's home-screen web app: `stt` is true, `navigator.mediaDevices` is
// not there. The button must still mount — a composer with no microphone and no
// explanation is the bug this replaced.
test('no getUserMedia: the button mounts, and the tap says why it cannot record', async () => {
  fakePage();
  Object.defineProperty(global, 'navigator', { configurable: true, value: {} });
  const p = await page();
  assert.ok(p.btn);
  p.btn.onclick();
  assert.match(p.errEl.textContent, /Safari/);
  assert.equal(p.errEl.hidden, false);
  assert.equal(contexts.length, 0);                   // nothing was opened
  assert.equal(p.state(), 'idle');
  assert.equal(p.root.hidden, true);
});

test('no getUserMedia off https: the tap blames the origin, not the browser', async () => {
  fakePage();
  Object.defineProperty(global, 'navigator', { configurable: true, value: {} });
  global.isSecureContext = false;
  const p = await page();
  p.btn.onclick();
  assert.match(p.errEl.textContent, /https/);
});

test('permission refused: the message says so, nothing stays open', async () => {
  fakePage();
  gum = async () => { const e = new Error('The request is not allowed'); e.name = 'NotAllowedError'; throw e; };
  const p = await page();
  await p.open();
  assert.match(p.errEl.textContent, /permission refused/);
  assert.equal(p.state(), 'idle');
  assert.doesNotMatch(p.btn.className, /busy/);
  assert.equal(p.root.hidden, true);
  assert.equal(p.ui(), 'idle');
  assert.equal(contexts[0].closed, true);             // the context made in the tap is not left behind
});

test('a refused microphone is one line in the sheet, gone on the next keystroke', async () => {
  fakePage();
  gum = async () => { throw new Error('Permission denied'); };
  const p = await page();
  await p.open();
  assert.equal(p.errEl.hidden, false);
  assert.match(p.errEl.textContent, /no microphone: Permission denied/);
  assert.equal(posted.length, 0);
  p.input.dispatchEvent({ type: 'input' });
  assert.equal(p.errEl.hidden, true);
  assert.equal(p.errEl.textContent, '');
});

// ---- the take ----------------------------------------------------------------

test('tap: the context is made inside the tap, and the mirror takes the field\'s place', async () => {
  fakePage();
  const p = await page();
  p.input.value = 'ada,';
  p.btn.onclick();
  assert.equal(contexts.length, 1);                   // before any await: iOS only wakes it in the gesture
  assert.equal(contexts[0].state, 'running');
  assert.equal(p.state(), 'opening');
  assert.match(p.btn.className, /busy/);              // it pulses until the browser hands the microphone over
  assert.equal(p.ui(), 'idle');                       // and the sheet has not moved yet
  assert.equal(p.mic.active(), true);
  await until(() => p.state() === 'recording');
  assert.doesNotMatch(p.btn.className, /busy/);
  assert.equal(p.root.hidden, false);
  assert.equal(p.ui(), 'rec');                        // what lifts the sheet and turns the mic into ■
  assert.equal(p.btn.attrs['aria-label'], 'stop and edit');
  assert.equal(p.discard.hidden, false);
  assert.equal(p.status.textContent, 'listening');
  assert.equal(p.clock.textContent, '0:00');
  assert.equal(p.before.textContent, 'ada, ');        // pre-filled with the composer, the words to land after it
  assert.equal(p.after.textContent, '');
  assert.equal(p.hint.hidden, true);                  // the invitation is for an empty box
  assert.equal(p.input.blurred, 1);                   // the keyboard gives the screen back
  assert.equal(p.root.focused, 1);
  key('Escape');
});

test('live text: the audio so far goes up as WAV, and each answer replaces the last', async () => {
  fakePage();
  const answers = ['olá', 'olá capitão', 'olá capitão, tudo bem'];
  engine = (n) => answers[Math.min(n, answers.length - 1)];
  const p = await page();
  await p.open();
  feed(10);
  await until(() => posted.length === 1);
  assert.equal(posted[0].url, '/api/stt/transcribe');
  assert.equal(posted[0].init.method, 'POST');
  assert.ok(posted[0].init.body instanceof FormData);
  assert.equal(posted[0].init.body.get('language'), 'pt');
  assert.equal(posted[0].name, 'speech.wav');
  assert.equal(posted[0].type, 'audio/wav');
  assert.equal(posted[0].size, WAV(10));
  await until(() => p.live.textContent === 'olá');
  feed(10);
  await until(() => posted.length === 2);
  assert.equal(posted[1].size, WAV(20));               // everything so far, not the new part
  await until(() => p.live.textContent === 'olá capitão');
  assert.equal(p.input.value, '');                     // a preview never touches the composer
  assert.equal(p.sent.length, 0);
  key('Escape');
});

test('a preview cut mid-sentence loses the "..." the engine closes it with; the final keeps its own', async () => {
  fakePage();
  engine = (n, size) => (size === WAV(8) ? 'e então...' : n === 0 ? 'confira se o texto aparece ao vivo enquanto...' : 'e depois…');
  const p = await page();
  await p.open();
  feed(4);
  await until(() => p.live.textContent === 'confira se o texto aparece ao vivo enquanto');
  feed(2);
  await until(() => p.live.textContent === 'e depois');
  feed(2);
  p.stop.onclick();
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'e então...');           // what he said, as the engine wrote it
});

test('nothing new was said: nothing is asked', async () => {
  fakePage();
  const p = await page();
  await p.open();
  await wait(30);                                      // several partial periods of silence from the processor
  assert.equal(posted.length, 0);
  feed(4);
  await until(() => posted.length === 1);
  await wait(30);
  assert.equal(posted.length, 1);                      // the same audio is not transcribed twice
  key('Escape');
});

test('requests never overlap: the next question waits for the last answer', async () => {
  fakePage();
  let release;
  let open = 0, most = 0;
  engine = async () => { open++; most = Math.max(most, open); await new Promise((r) => { release = r; }); open--; return 'olá'; };
  const p = await page();
  await p.open();
  feed(5);
  await until(() => posted.length === 1);
  feed(5);
  await wait(30);                                      // many periods pass while the engine thinks
  assert.equal(posted.length, 1);
  release();
  await until(() => posted.length === 2);
  assert.equal(most, 1);
  release();
  key('Escape');
});

test('a preview that fails changes nothing and the take goes on', async () => {
  fakePage();
  engine = (n) => (n === 0 ? { ok: false, status: 502, json: async () => ({}) } : 'olá capitão');
  const p = await page();
  await p.open();
  feed(5);
  await until(() => posted.length === 1);
  await tick();
  assert.equal(p.state(), 'recording');
  assert.equal(p.errEl.hidden, true);
  feed(5);
  await until(() => p.live.textContent === 'olá capitão');
  key('Escape');
});

test('↑ send: one transcription of the WHOLE recording is what is sent, not the previews', async () => {
  fakePage();
  // the previews and the final disagree, as they do: the engine hears more context
  engine = (n, size) => (size === WAV(30) ? 'Olá, capitão. Tudo certo.' : 'ola capitao ' + n);
  const p = await page();
  await p.open();
  feed(10);
  await until(() => p.live.textContent === 'ola capitao 0');
  feed(10);
  await until(() => p.live.textContent === 'ola capitao 1');
  feed(10);
  p.send.onclick();
  assert.equal(p.state(), 'finalizing');
  assert.equal(p.status.textContent, 'transcribing…');
  assert.equal(p.ui(), 'busy');                        // app.css takes ↑ and the mic out of reach on this
  p.send.onclick();                                    // and a second press would mean nothing anyway
  p.stop.onclick();
  assert.equal(p.state(), 'finalizing');
  assert.equal(tracksStopped, 1);                      // the microphone closes at the press, not at the answer
  assert.equal(contexts[0].closed, true);
  await until(() => p.state() === 'sent');
  const last = posted[posted.length - 1];
  assert.equal(last.size, WAV(30));                    // every frame, in one file
  assert.equal(last.name, 'speech.wav');
  assert.equal(p.input.value, 'Olá, capitão. Tudo certo.');
  assert.deepEqual(p.sent, ['Olá, capitão. Tudo certo.']);   // the composer's own send, once, with the text in place
  assert.equal(p.root.hidden, true);
  assert.equal(p.ui(), 'idle');
  assert.equal(p.btn.attrs['aria-label'], 'dictate');
  assert.equal(p.errEl.hidden, true);
  await wait(20);
  assert.equal(posted[posted.length - 1], last);       // and the live loop is over
});

test('↑ send with a draft in the composer: the words go after it', async () => {
  fakePage();
  const p = await page();
  p.input.value = 'ada,';
  await p.open();
  feed(5);
  p.send.onclick();
  await until(() => p.state() === 'sent');
  assert.deepEqual(p.sent, ['ada, olá capitão']);
});

test('■ stop & edit: the final text lands in the composer, caret at the end, NOT sent', async () => {
  fakePage();
  engine = (n, size) => (size === WAV(12) ? 'texto final' : 'prévia');
  const p = await page();
  p.input.value = 'ada,';
  await p.open();
  feed(8);
  await until(() => p.live.textContent === 'prévia');
  feed(4);
  p.stop.onclick();
  assert.equal(p.input.focused, 1);                    // inside the tap: iOS raises the keyboard only then
  assert.equal(p.state(), 'finalizing');
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'ada, texto final');
  assert.deepEqual(p.input.caret, [16, 16]);
  assert.equal(p.input.focused, 2);
  assert.equal(p.sent.length, 0);
  assert.equal(p.root.hidden, true);
  assert.equal(tracksStopped, 1);
  assert.equal(contexts[0].closed, true);
});

// ---- a take is a piece of the message, put where he left the caret -----------

test('insert at the caret mid-text: the view shows it there, ■ leaves the caret after the piece', async () => {
  fakePage();
  engine = (n, size) => (size === WAV(9) ? 'bem no meio' : 'bem no');
  const p = await page();
  p.type('começo e fim', 6);                            // "começo| e fim"
  await p.open();
  assert.equal(p.before.textContent, 'começo ');        // the whole composer, opened at the caret
  assert.equal(p.after.textContent, ' e fim');
  assert.equal(p.shown(), 'começo  e fim');
  feed(6);
  await until(() => p.live.textContent === 'bem no');
  assert.equal(p.shown(), 'começo bem no e fim');       // live words standing where they will land
  assert.equal(p.input.value, 'começo e fim');          // the composer itself waits for the final
  feed(3);
  p.stop.onclick();
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'começo bem no meio e fim');
  assert.deepEqual(p.input.caret, [18, 18]);            // right after "meio", not at the end
  assert.equal(p.sent.length, 0);
});

test('a selection is replaced by the piece', async () => {
  fakePage();
  engine = () => 'amanhã cedo';
  const p = await page();
  p.type('reunião HOJE às dez', 8, 12);                 // HOJE selected
  await p.open();
  assert.equal(p.before.textContent, 'reunião ');
  assert.equal(p.after.textContent, ' às dez');         // the selection is already out of the picture
  feed(5);
  await until(() => p.live.textContent === 'amanhã cedo');
  assert.equal(p.shown(), 'reunião amanhã cedo às dez');
  p.stop.onclick();
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'reunião amanhã cedo às dez');
  assert.deepEqual(p.input.caret, [19, 19]);
});

test('↑ send mid-text: the combined message is what goes', async () => {
  fakePage();
  engine = () => 'do meio';
  const p = await page();
  p.type('início fim', 6);
  await p.open();
  feed(5);
  p.send.onclick();
  await until(() => p.state() === 'sent');
  assert.deepEqual(p.sent, ['início do meio fim']);
});

test('discard or nothing heard mid-text: the composer and its selection are as he left them', async () => {
  fakePage();
  engine = () => '';
  const p = await page();
  p.type('reunião HOJE às dez', 8, 12);
  await p.open();
  feed(5);
  p.send.onclick();
  await until(() => p.state() === 'discarded');
  assert.equal(p.input.value, 'reunião HOJE às dez');   // an empty take does not delete what was selected
  await p.open();
  feed(5);
  key('Escape');
  assert.equal(p.input.value, 'reunião HOJE às dez');
  assert.equal(p.input.caret, null);
});

test('three cycles of dictate and edit: each piece lands where the caret was left', async () => {
  fakePage();
  const pieces = ['Primeiro ponto.', 'antes de tudo,', 'o segundo'];
  let cycle = 0;
  engine = () => pieces[cycle];
  const p = await page();

  // 1: an empty box — the piece is the message
  await p.open();
  assert.equal(p.hint.hidden, false);
  feed(5);
  p.stop.onclick();
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'Primeiro ponto.');
  assert.deepEqual(p.input.caret, [15, 15]);

  // he types on, then goes back to the very start and dictates there
  cycle = 1;
  p.type('Primeiro ponto. Depois o terceiro.', 0);
  await p.open();
  assert.equal(p.before.textContent, '');
  assert.equal(p.after.textContent, ' Primeiro ponto. Depois o terceiro.');
  feed(5);
  p.stop.onclick();
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'antes de tudo, Primeiro ponto. Depois o terceiro.');
  assert.deepEqual(p.input.caret, [14, 14]);

  // he fixes the capital, selects "o terceiro" and says what it should have been
  cycle = 2;
  const v = 'antes de tudo, primeiro ponto. Depois o terceiro.';
  p.type(v, v.indexOf('o terceiro'), v.indexOf('o terceiro') + 'o terceiro'.length);
  await p.open();
  feed(5);
  await until(() => p.shown() === 'antes de tudo, primeiro ponto. Depois o segundo.');
  p.send.onclick();
  await until(() => p.state() === 'sent');
  assert.deepEqual(p.sent, ['antes de tudo, primeiro ponto. Depois o segundo.']);

  // three takes, three short jobs: each final is that take's own recording
  const finals = posted.filter((q) => q.size === WAV(5));
  assert.ok(finals.length >= 3);
  assert.equal(contexts.length, 3);
  assert.ok(contexts.every((c) => c.closed));
});

test('he typed while the engine read the final: the piece goes to the caret he has now', async () => {
  fakePage();
  let release;
  engine = () => new Promise((r) => { release = () => r('ditado'); });
  const p = await page();
  p.type('abc', 3);
  await p.open();
  feed(5);
  p.stop.onclick();                                     // the composer has the focus again from here
  await until(() => posted.length === 1);
  p.type('abc xyz', 7);
  release();
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'abc xyz ditado');
});

test('✕ discard: nothing reaches the composer, the microphone closes, no final is asked', async () => {
  fakePage();
  const p = await page();
  p.input.value = 'ada,';
  await p.open();
  feed(5);
  await until(() => posted.length === 1);
  await tick();
  p.discard.onclick();
  assert.equal(p.state(), 'discarded');
  assert.equal(p.root.hidden, true);
  assert.equal(tracksStopped, 1);
  assert.equal(contexts[0].closed, true);
  await wait(20);
  assert.equal(posted.length, 1);
  assert.equal(p.input.value, 'ada,');
  assert.equal(p.sent.length, 0);
});

test('Escape while the engine reads the final: the late answer goes nowhere', async () => {
  fakePage();
  let release;
  engine = () => new Promise((r) => { release = () => r('tarde demais'); });
  const p = await page();
  await p.open();
  feed(5);
  p.send.onclick();
  await until(() => posted.length === 1);
  const e = key('Escape');
  assert.equal(e.prevented, true);
  assert.equal(p.state(), 'discarded');
  assert.equal(posted[0].init.signal.aborted, true);   // and the request is let go of
  release();
  await wait(10);
  assert.equal(p.input.value, '');
  assert.equal(p.sent.length, 0);
  assert.equal(p.state(), 'discarded');
});

test('Escape while the permission prompt is up: the stream that arrives is closed', async () => {
  fakePage();
  let grant;
  gum = () => new Promise((r) => { grant = () => r(fakeStream()); });
  const p = await page();
  p.btn.onclick();
  assert.equal(p.state(), 'opening');
  key('Escape');
  assert.equal(p.state(), 'discarded');
  grant();
  await wait(5);
  assert.equal(tracksStopped, 1);
  assert.equal(p.root.hidden, true);
  assert.equal(p.state(), 'discarded');
});

test('keyboard: Enter sends, and the composer never sees the key', async () => {
  fakePage();
  const p = await page();
  await p.open();
  feed(5);
  const e = key('Enter', { target: p.input });
  assert.equal(e.prevented, true);
  assert.equal(e.stopped, true);
  assert.equal(p.state(), 'finalizing');
  await until(() => p.state() === 'sent');
  assert.deepEqual(p.sent, ['olá capitão']);
});

test('keyboard: a held Enter does not send, and Enter on a focused ■ or ✕ is that button\'s', async () => {
  fakePage();
  const p = await page();
  await p.open();
  feed(5);
  const held = key('Enter', { repeat: true });
  assert.equal(held.prevented, true);                  // still not a newline in the composer
  assert.equal(p.state(), 'recording');
  const onDiscard = key('Enter', { target: p.discard });
  assert.equal(onDiscard.prevented, false);            // the browser clicks ✕
  const onStop = key('Enter', { target: p.stop });
  assert.equal(onStop.prevented, false);
  assert.equal(p.state(), 'recording');
  key('Escape');
});

test('keyboard: at rest the keys are nobody\'s', async () => {
  fakePage();
  const p = await page();
  const enter = key('Enter');
  const esc = key('Escape');
  assert.equal(enter.prevented, false);
  assert.equal(esc.prevented, false);
  assert.equal(p.state(), 'idle');
  assert.equal(posted.length, 0);
});

test('the final fails: the take is kept, the view says so, and ↑ asks again', async () => {
  fakePage();
  let down = true;
  engine = () => (down ? { ok: false, status: 502, json: async () => ({}) } : 'agora sim');
  const p = await page();
  await p.open();
  feed(8);
  p.send.onclick();
  await until(() => p.state() === 'failed');
  assert.equal(p.root.hidden, false);                  // he is still looking at his words
  assert.equal(p.errEl.hidden, false);
  assert.match(p.errEl.textContent, /transcription failed: HTTP 502/);
  assert.equal(p.status.textContent, 'not transcribed');
  assert.equal(p.ui(), 'failed');                      // ↑, ■ and ✕ all still answer
  assert.equal(p.discard.hidden, false);
  p.input.dispatchEvent({ type: 'input' });            // a key he cannot see land does not dismiss the news
  assert.equal(p.errEl.hidden, false);
  assert.equal(p.input.value, '');
  assert.equal(p.sent.length, 0);
  down = false;
  p.send.onclick();
  assert.equal(p.errEl.hidden, true);
  await until(() => p.state() === 'sent');
  assert.equal(posted[posted.length - 1].size, WAV(8));   // the same recording, whole
  assert.deepEqual(p.sent, ['agora sim']);
});

test('the final fails, then ■: the retry lands in the composer instead', async () => {
  fakePage();
  let down = true;
  engine = () => (down ? Promise.reject(new Error('offline')) : 'agora sim');
  const p = await page();
  await p.open();
  feed(8);
  p.send.onclick();
  await until(() => p.state() === 'failed');
  assert.match(p.errEl.textContent, /offline/);
  down = false;
  p.stop.onclick();
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'agora sim');
  assert.equal(p.sent.length, 0);
});

test('nothing was heard: the view closes, the composer is left alone, nothing is sent', async () => {
  fakePage();
  engine = () => '';
  const p = await page();
  p.input.value = 'ada,';
  await p.open();
  feed(5);
  p.send.onclick();
  await until(() => p.state() === 'discarded');
  assert.equal(p.root.hidden, true);
  assert.equal(p.input.value, 'ada,');
  assert.equal(p.sent.length, 0);
  assert.equal(p.errEl.hidden, false);
  assert.match(p.errEl.textContent, /nothing was heard/);
});

test('ended before a single frame arrived: the engine is not asked about silence it was never sent', async () => {
  fakePage();
  const p = await page();
  await p.open();
  p.send.onclick();
  await until(() => p.state() === 'discarded');
  assert.equal(posted.length, 0);
  assert.match(p.errEl.textContent, /nothing was heard/);
  assert.equal(p.sent.length, 0);
});

test('a breath the engine signed off as "Obrigado." is not a message', async () => {
  fakePage();
  engine = () => 'Obrigado.';
  const p = await page();
  await p.open();
  feed(5);                                             // 320ms: too short to be taken at its word
  p.send.onclick();
  await until(() => p.state() === 'discarded');
  assert.equal(p.sent.length, 0);
  assert.match(p.errEl.textContent, /nothing was heard/);
});

test('the microphone goes away mid-take: what was heard lands in the composer', async () => {
  fakePage();
  let stream;
  gum = async () => (stream = fakeStream());
  const p = await page();
  await p.open();
  feed(6);
  stream.track.ended();
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'olá capitão');
  assert.equal(p.sent.length, 0);
});

test('a long take: previews go up a segment at a time, the final is still the whole of it', async () => {
  fakePage();
  // 64ms a frame at this rate: a 640ms segment is ten frames
  engine = (n, size) => (size === WAV(40) ? 'o texto inteiro' : 'parte' + n);
  const p = await page({ segmentMs: 640 });
  await p.open();
  feed(12);
  await until(() => p.live.textContent === 'parte0');   // 12 frames ≥ a segment: frozen
  assert.ok(posted[0].size <= WAV(12));
  feed(4);
  await until(() => p.live.textContent === 'parte0 parte1');
  assert.ok(posted[1].size <= WAV(5), 'only what came after the cut: ' + posted[1].size);
  feed(24);
  await until(() => posted.length >= 3);
  await until(() => /^parte0 parte1 parte2/.test(p.live.textContent));
  for (const q of posted) assert.ok(q.size < WAV(40), 'no preview carries the whole take');
  p.send.onclick();
  await until(() => p.state() === 'sent');
  assert.equal(posted[posted.length - 1].size, WAV(40));
  assert.deepEqual(p.sent, ['o texto inteiro']);        // not "parte0 parte1 parte2…"
});

test('a segment is cut where he was quietest, and nothing either side of the cut is lost', async () => {
  fakePage();
  const p = await page({ segmentMs: 640 });
  await p.open();
  feed(6, 0.2); feed(1, 0.0001); feed(5, 0.2);          // a pause at frame 7 of 12
  await until(() => posted.length === 1);
  assert.equal(posted[0].size, WAV(7));                 // up to and including the quiet frame
  await tick(); await tick();
  feed(1, 0.2);
  await until(() => posted.length === 2);
  assert.equal(posted[1].size, WAV(6));                 // the five after the cut, and the new one
  key('Escape');
});

test('one take after another: each opens its own microphone and closes it', async () => {
  fakePage();
  const p = await page();
  await p.open();
  feed(5);
  p.send.onclick();
  await until(() => p.state() === 'sent');
  await p.open();
  assert.equal(p.state(), 'recording');
  assert.equal(p.live.textContent, '');                 // the last take's words are not this one's
  feed(5);
  p.stop.onclick();
  await until(() => p.state() === 'edit');
  assert.equal(contexts.length, 2);
  assert.ok(contexts.every((c) => c.closed));
  assert.equal(tracksStopped, 2);
  assert.equal(p.sent.length, 1);
});

// ---- the take lives in the sheet ----------------------------------------------

test('the page is told every change, in order: rec → busy → idle, and the sheet re-measures on each', async () => {
  fakePage();
  const p = await page();
  assert.deepEqual(p.changes, ['idle']);               // mounted
  await p.open();
  feed(5);
  p.send.onclick();
  await until(() => p.state() === 'sent');
  assert.deepEqual(p.changes, ['idle', 'idle', 'rec', 'busy', 'idle']);   // the second idle is `opening`: the button pulses, the sheet stays
  assert.equal(p.mic.active(), false);
});

test('■: the landed piece stays highlighted in the mirror for a moment, then the textarea takes over', async () => {
  fakePage();
  engine = (n, size) => (size === WAV(6) ? 'dois' : 'prévia');
  const p = await page({ doneMs: 30 });
  p.type('um três', 2);                                // "um| três"
  await p.open();
  feed(6);
  p.stop.onclick();
  await until(() => p.state() === 'edit');
  // at rest as far as the machine goes: the text is in the box, the caret after the piece, the keyboard his
  assert.equal(p.input.value, 'um dois três');
  assert.deepEqual(p.input.caret, [7, 7]);
  assert.equal(p.mic.active(), false);
  // and the mirror still shows it, the piece marked
  assert.equal(p.ui(), 'done');
  assert.equal(p.root.hidden, false);
  assert.equal(p.shown(), 'um dois três');
  assert.equal(p.live.textContent, 'dois');
  assert.match(p.live.className, /dict-landed/);
  assert.equal(p.status.textContent, 'in the text');
  assert.equal(p.discard.hidden, true);                // there is no take left to throw away
  await until(() => p.ui() === 'idle', 'the highlight to pass');
  assert.equal(p.root.hidden, true);
  assert.doesNotMatch(p.live.className, /dict-landed/);
  assert.equal(p.input.value, 'um dois três');         // nothing moved when the mirror stepped aside
  assert.deepEqual(p.input.caret, [7, 7]);
  assert.equal(p.changes[p.changes.length - 2], 'done');
});

test('the highlight ends the moment he types, or taps the text', async () => {
  fakePage();
  const p = await page({ doneMs: 5000 });
  await p.open();
  feed(5);
  p.stop.onclick();
  await until(() => p.ui() === 'done');
  p.input.value = 'olá capitão!';
  p.input.dispatchEvent({ type: 'input' });            // a key
  assert.equal(p.ui(), 'idle');
  assert.equal(p.root.hidden, true);
  assert.equal(p.input.value, 'olá capitão!');

  await p.open();                                      // a second take, ended the same way
  feed(5);
  p.stop.onclick();
  await until(() => p.ui() === 'done');
  const focused = p.input.focused;
  p.root.onclick();                                    // a tap on the highlighted text
  assert.equal(p.ui(), 'idle');
  assert.equal(p.input.focused, focused + 1);          // is a tap on the field
});

test('the mic tapped during the highlight starts the next take at once', async () => {
  fakePage();
  const p = await page({ doneMs: 5000 });
  await p.open();
  feed(5);
  p.stop.onclick();
  await until(() => p.ui() === 'done');
  p.type(p.input.value, 3);                            // "olá| capitão"
  await p.open();
  assert.equal(p.state(), 'recording');
  assert.equal(p.ui(), 'rec');
  assert.equal(p.before.textContent, 'olá ');          // the mirror is this take's, not the last one's highlight
  assert.equal(p.live.textContent, '');
  assert.doesNotMatch(p.live.className, /dict-landed/);
  key('Escape');
  await wait(20);
  assert.equal(p.ui(), 'idle');                        // and the old highlight's clock does not come back for it
});

test('he types while the engine reads the final: the mirror follows the box, the piece lands at his caret', async () => {
  fakePage();
  let answer;
  engine = (n, size) => (size === WAV(6) ? new Promise((r) => { answer = r; }) : 'prévia');
  const p = await page();
  p.type('um', 2);
  await p.open();
  feed(3);
  await until(() => p.live.textContent === 'prévia');
  feed(3);
  p.stop.onclick();                                    // ■: the textarea has the keyboard, under the mirror
  await until(() => !!answer);
  p.type('um e meio,', 10);
  p.input.dispatchEvent({ type: 'input' });
  assert.equal(p.before.textContent, 'um e meio, ');   // what he typed shows, with the live words after it
  assert.equal(p.live.textContent, 'prévia');
  answer({ ok: true, status: 200, json: async () => ({ text: 'dois' }) });
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'um e meio, dois');
  assert.deepEqual(p.input.caret, [15, 15]);
});

test('he types while the permission prompt is up: the take goes where his caret is when recording starts', async () => {
  fakePage();
  let grant;
  gum = () => new Promise((r) => { grant = () => r(fakeStream()); });
  const p = await page();
  p.type('a', 1);
  p.btn.onclick();
  assert.equal(p.state(), 'opening');
  p.type('a b c', 3);                                  // "a b| c"
  grant();
  await until(() => p.state() === 'recording');
  assert.equal(p.before.textContent, 'a b ');
  assert.equal(p.after.textContent, ' c');
  feed(5);
  p.stop.onclick();
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'a b olá capitão c');
});

test('the waveform spreads from the mic: the newest bar is the one next to it on both sides', async () => {
  fakePage();
  engine = () => new Promise(() => {});                // the text is not the point here
  const p = await page();
  const [, , left, , right] = p.shell.children;
  const bars = (wing) => find(wing, 'dict-wave').children.map((b) => b.style.transform);
  await p.open();
  await wait(100);                                     // a meter tick with nothing heard yet
  feed(3, 0.5);
  await until(() => bars(left)[23] !== 'scaleY(0.08)', 'a loud bar');
  const l = bars(left), r = bars(right);
  assert.equal(l.length, 24);
  assert.equal(l[23], r[0]);                           // the newest, either side of the button
  assert.equal(l[0], 'scaleY(0.08)');                  // the far ends have not been reached yet
  assert.equal(r[23], 'scaleY(0.08)');
  assert.deepEqual(l.slice().reverse(), r);            // mirrored
  key('Escape');
});

test('at the end of a take a desktop gets its field back; a phone gets no keyboard it did not ask for', async () => {
  fakePage();
  const p = await page();
  await p.open();
  feed(5);
  p.send.onclick();
  await until(() => p.state() === 'sent');
  assert.equal(p.input.focused, 1);                    // ↑ on a desktop: carry on typing
  await p.open();
  key('Escape');
  assert.equal(p.input.focused, 2);                    // ✕ too

  fakePage();
  global.matchMedia = (q) => ({ matches: q === '(pointer: coarse)' });
  try {
    const q = await page();
    await q.open();
    feed(5);
    q.send.onclick();
    await until(() => q.state() === 'sent');
    await q.open();
    key('Escape');
    assert.equal(q.input.focused, 0);                  // only ■ raises the keyboard
    await q.open();
    feed(5);
    q.stop.onclick();
    assert.equal(q.input.focused, 1);                  // inside the tap
    await until(() => q.state() === 'edit');
  } finally { delete global.matchMedia; }
});

// ---- nothing waits forever (MNC-354) -------------------------------------------
// The captain's phone: the mic worked, the app sat in the background a while,
// and the next tap did nothing until the app was restarted. A page back from the
// background gets promises that never settle and an audio context that makes no
// sound; each of these is one of those, and each has to end at rest with the
// reason on screen and the button answering.

const never = () => new Promise(() => {});

// A context iOS will not run: resume() is accepted and never answers, the state
// stays where the interruption left it, and the processor is never called.
function deadContext(state = 'interrupted') {
  return class extends FakeContext {
    constructor() { super(); this.state = state; this.resumes = 0; }
    resume() { this.resumes++; return never(); }
  };
}

test('deaf: a recording that never heard a thing goes back to idle; nothing else is deaf', async () => {
  const { nextMicState: next, MIC_STATES } = await import(MOD);
  assert.equal(next('recording', 'deaf'), 'idle');
  for (const s of MIC_STATES.filter((x) => x !== 'recording')) assert.equal(next(s, 'deaf'), s, s);
});

test('getUserMedia never answers: the wait ends, the sheet says why, and the next tap opens the microphone', async () => {
  fakePage();
  gum = never;
  const p = await page({ openMs: 20 });
  p.btn.onclick();
  assert.equal(p.state(), 'opening');
  await until(() => p.state() === 'idle', 'the opening to give up');
  assert.equal(p.errEl.hidden, false);
  assert.match(p.errEl.textContent, /microphone did not answer/);
  assert.doesNotMatch(p.btn.className, /busy/);
  assert.equal(contexts[0].closed, true);             // the context made in the tap went with it
  assert.equal(p.mic.active(), false);
  gum = async () => fakeStream();
  await p.open();
  assert.equal(p.state(), 'recording');
  assert.equal(p.errEl.hidden, true);
  assert.equal(contexts.length, 2);
});

test('getUserMedia answers after the wait ran out: the stream is closed and nothing opens', async () => {
  fakePage();
  let grant;
  gum = () => new Promise((r) => { grant = () => r(fakeStream()); });
  const p = await page({ openMs: 10 });
  p.btn.onclick();
  await until(() => p.state() === 'idle');
  grant();
  await wait(5);
  assert.equal(tracksStopped, 1);
  assert.equal(p.state(), 'idle');
  assert.equal(p.ui(), 'idle');
  assert.equal(p.root.hidden, true);
});

test('a second tap on a mic that is still opening starts over inside that tap; a double tap does not', async () => {
  fakePage();
  let asks = 0;
  gum = () => { asks++; return asks === 1 ? never() : Promise.resolve(fakeStream()); };
  const p = await page({ retapMs: 15 });
  p.btn.onclick();
  p.btn.onclick();                                    // the double tap: still one opening
  assert.equal(asks, 1);
  assert.equal(contexts.length, 1);
  await wait(25);
  assert.equal(p.state(), 'opening');                 // nothing ended it on its own yet
  p.btn.onclick();
  assert.equal(asks, 2);
  assert.equal(contexts.length, 2);                   // a new context, made in the tap
  assert.equal(contexts[0].closed, true);
  await until(() => p.state() === 'recording');
  assert.equal(contexts[1].closed, false);
});

test('the context never runs (resume never answers): no deaf take — idle, the reason shown, the mic and context let go', async () => {
  fakePage();
  global.AudioContext = deadContext('interrupted');
  const p = await page({ soundMs: 100 });
  await p.open();
  assert.equal(p.state(), 'recording');               // the stream came; the sound never does
  await until(() => p.state() === 'idle', 'the deaf take to end');
  assert.equal(p.errEl.hidden, false);
  assert.match(p.errEl.textContent, /no sound arrived \(audio: interrupted\)/);
  assert.equal(p.ui(), 'idle');
  assert.equal(p.root.hidden, true);
  assert.equal(tracksStopped, 1);
  assert.equal(contexts[0].closed, true);
  assert.ok(contexts[0].resumes >= 3, 'asked to run in the tap, after the microphone opened, and while it stayed quiet');
  assert.equal(posted.length, 0);                     // nothing to ask the engine about
  assert.equal(p.input.value, '');
  // the next tap is a gesture and builds everything again
  global.AudioContext = FakeContext;
  await p.open();
  feed(4);
  p.stop.onclick();
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'olá capitão');
});

test('opening the microphone interrupts the context: it is asked to run again, then and whenever it stops', async () => {
  fakePage();
  let resumes = 0;
  global.AudioContext = class extends FakeContext {
    resume() { resumes++; return super.resume(); }
  };
  gum = async () => { contexts[0].state = 'interrupted'; return fakeStream(); };   // the session moved under it
  const p = await page();
  await p.open();
  assert.equal(contexts[0].state, 'running');
  assert.equal(resumes, 2);                           // in the tap, and again once the stream arrived
  contexts[0].state = 'interrupted';
  contexts[0].onstatechange();
  assert.equal(contexts[0].state, 'running');
  assert.equal(resumes, 3);
  key('Escape');
  assert.equal(contexts[0].onstatechange, null);      // a closed take answers nothing
});

test('the sound stops mid-take: it ends as ■ would, with what was heard', async () => {
  fakePage();
  const p = await page({ soundMs: 100, partialMs: 5000 });
  await p.open();
  feed(6);
  await until(() => p.state() === 'edit', 'the quiet take to land');
  assert.equal(p.input.value, 'olá capitão');
  assert.equal(posted[posted.length - 1].size, WAV(6));
  assert.match(p.errEl.textContent, /went quiet/);
  assert.equal(tracksStopped, 1);
  assert.equal(contexts[0].closed, true);
});

test('sound that keeps arriving is never mistaken for quiet', async () => {
  fakePage();
  const p = await page({ soundMs: 100, partialMs: 5000 });
  await p.open();
  for (let i = 0; i < 8; i++) { feed(1); await wait(45); }
  assert.equal(p.state(), 'recording');
});

test('hidden mid-take on a phone: the microphone closes at once, what was heard lands, the mic is tappable', async () => {
  fakePage();
  const p = await page({ hideEnds: true });
  await p.open();
  feed(8);
  hide();
  assert.equal(tracksStopped, 1);                     // before any answer: the page may be frozen next
  assert.equal(contexts[0].closed, true);
  assert.equal(p.state(), 'finalizing');
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'olá capitão');
  assert.equal(posted[posted.length - 1].size, WAV(8));
  assert.equal(p.sent.length, 0);                     // kept, not sent
  assert.match(p.errEl.textContent, /background/);
  show();
  assert.equal(p.mic.active(), false);
  await p.open();
  assert.equal(p.state(), 'recording');
});

test('the final was in flight while the page was away: asked again on return, and the lost answer lands nowhere', async () => {
  fakePage();
  let late;
  engine = (n) => (n === 0 ? new Promise((r) => { late = () => r('a resposta perdida'); }) : 'de volta');
  const p = await page({ hideEnds: true, partialMs: 5000 });
  await p.open();
  feed(8);
  hide();
  await until(() => posted.length === 1);
  await wait(10);
  assert.equal(p.state(), 'finalizing');              // frozen with the request out
  show();
  await until(() => p.state() === 'edit');
  assert.equal(posted.length, 2);
  assert.equal(posted[1].size, WAV(8));               // the same recording, whole
  assert.equal(p.input.value, 'de volta');
  late();
  await wait(5);
  assert.equal(p.input.value, 'de volta');
});

test('he ended the take, then the page went away with the final out: the same — asked again on return', async () => {
  fakePage();
  engine = (n) => (n === 0 ? never() : 'de volta');
  const p = await page({ hideEnds: true, partialMs: 5000 });
  await p.open();
  feed(8);
  p.send.onclick();
  await until(() => posted.length === 1);
  hide();
  show();
  await until(() => p.state() === 'sent');
  assert.deepEqual(p.sent, ['de volta']);
  assert.equal(posted.length, 2);
});

test('hidden while the microphone is still opening: back to idle with the reason, and the late stream is closed', async () => {
  fakePage();
  let grant;
  gum = () => new Promise((r) => { grant = () => r(fakeStream()); });
  const p = await page({ hideEnds: true });
  p.btn.onclick();
  hide();
  assert.equal(p.state(), 'idle');
  assert.match(p.errEl.textContent, /background/);
  assert.equal(contexts[0].closed, true);
  grant();
  await wait(5);
  assert.equal(tracksStopped, 1);
  assert.equal(p.state(), 'idle');
});

test('a desktop tab in the background keeps recording; pagehide ends the take anywhere', async () => {
  fakePage();
  const p = await page();                             // no coarse pointer: hidden is not being put away
  await p.open();
  feed(4);
  hide();
  assert.equal(p.state(), 'recording');
  assert.equal(tracksStopped, 0);
  show();
  assert.equal(p.state(), 'recording');
  for (const fn of winOn.pagehide) fn({ type: 'pagehide' });
  assert.equal(tracksStopped, 1);
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'olá capitão');
});

test('the final never answers: the wait ends in failed, the recording is kept, and ■ asks again', async () => {
  fakePage();
  let up = false;
  engine = () => (up ? 'agora sim' : never());
  const p = await page({ finalWaitMs: 30, partialMs: 5000 });
  await p.open();
  feed(8);
  p.stop.onclick();
  await until(() => p.state() === 'failed', 'the final to time out');
  assert.match(p.errEl.textContent, /transcription failed: no answer in/);
  assert.equal(p.discard.hidden, false);
  assert.equal(p.input.value, '');
  up = true;
  p.stop.onclick();
  await until(() => p.state() === 'edit');
  assert.equal(p.input.value, 'agora sim');
  assert.equal(posted[posted.length - 1].size, WAV(8));
});

test('a preview that never answers is abandoned, and the live text goes on', async () => {
  fakePage();
  engine = (n) => (n === 0 ? never() : 'segue o texto');
  const p = await page({ partialWaitMs: 20 });
  await p.open();
  feed(3);
  await until(() => posted.length === 1);
  feed(3);
  await until(() => p.live.textContent === 'segue o texto', 'the next preview');
  assert.equal(p.state(), 'recording');
});

// ---- ?micdebug -------------------------------------------------------------------

test('?micdebug=1 turns the debug line on and is remembered; ?micdebug=0 forgets', async () => {
  const { micDebugWanted } = await import(MOD);
  const st = fakeStore();
  assert.equal(micDebugWanted('', st), false);
  assert.equal(micDebugWanted('?micdebug=1', st), true);
  assert.equal(micDebugWanted('', st), true);          // the home-screen app starts at "/"
  assert.equal(micDebugWanted('?x=1', st), true);
  assert.equal(micDebugWanted('?micdebug=0', st), false);
  assert.equal(micDebugWanted('', st), false);
  assert.equal(micDebugWanted('?micdebug=1', null), true);   // no storage: this page only
  assert.equal(micDebugWanted('', null), false);
});

test('without it there is no debug line; the handle still knows what happened', async () => {
  fakePage();
  const p = await page();
  await p.open();
  feed(4);
  p.stop.onclick();
  await until(() => p.state() === 'edit');
  assert.equal(find(p.shell, 'mic-debug'), null);
  const log = p.mic.log().join('\n');
  assert.match(log, /tap: idle → opening/);
  assert.match(log, /microphone open: .*audio running/);
  assert.match(log, /ready: opening → recording/);
  assert.match(log, /first sound after/);
  assert.match(log, /final: 11 chars/);
});

test('with it the sheet prints every transition, and why an opening failed', async () => {
  fakePage();
  global.AudioContext = deadContext('interrupted');
  const p = await page({ debug: true, soundMs: 100 });
  const line = find(p.shell, 'mic-debug');
  assert.ok(line);
  assert.match(line.textContent, /mic debug/);
  await p.open();
  await until(() => p.state() === 'idle');
  assert.match(line.textContent, /tap: idle → opening/);
  assert.match(line.textContent, /no sound for \d+ms: audio interrupted, 0 frames/);
  assert.match(line.textContent, /deaf: recording → idle/);
  hide();
  assert.match(line.textContent, /hidden/);
});

test('no address bar: "micdebug" in the field and a tap on the mic switches the line, and starts no take', async () => {
  fakePage();
  const p = await page();
  p.type('MicDebug ');
  p.btn.onclick();
  assert.equal(p.state(), 'idle');
  assert.equal(contexts.length, 0);
  assert.equal(p.input.value, '');
  assert.equal(store.m['bc.micdebug'], '1');
  const line = find(p.shell, 'mic-debug');
  assert.equal(line.hidden, false);
  p.type('micdebug');
  p.btn.onclick();
  assert.equal(line.hidden, true);
  assert.equal(store.m['bc.micdebug'], undefined);
  assert.equal(contexts.length, 0);
  p.type('micdebug is a word I can still dictate after');
  await p.open();
  assert.equal(p.state(), 'recording');
});

test('mic telemetry follows a tap through an interruption and beacons the hide transitions in order', async () => {
  fakePage();
  const beacons = [];
  navigator.sendBeacon = (url, blob) => { beacons.push({ url, blob }); return true; };
  const stream = fakeStream();
  gum = async () => stream;
  const p = await page({ telemetry: undefined, hideEnds: true });
  p.type('private draft');
  for (const type of ['pointerdown', 'click']) {
    for (const fn of docOn[type]) fn({ type, target: { closest: () => p.btn } });
  }
  await p.open();
  contexts[0].state = 'interrupted';
  contexts[0].onstatechange();
  stream.track.mute();
  stream.track.unmute();
  hide();
  assert.equal(beacons.length, 1);
  assert.equal(beacons[0].url, '/api/mic/log');
  const raw = await beacons[0].blob.text();
  assert.doesNotMatch(raw, /private draft/);
  const { events } = JSON.parse(raw);
  assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1));
  assert.match(events.map(e => e.msg).join('|'),
    /pointerdown mic.*click mic.*handler.*getUserMedia call.*recording.*audio interrupted.*track mute.*track unmute.*hidden.*finalizing.*discarded/);
});

test('late getUserMedia rejection and timeout survive a refused beacon without sending exception text', async () => {
  fakePage();
  let fail;
  gum = () => new Promise((_, reject) => { fail = reject; });
  navigator.sendBeacon = () => false;
  const posts = [];
  global.fetch = async (url, init) => posts.push({ url, ...init });
  const p = await page({ telemetry: undefined, openMs: 5 });
  await p.open();
  fail(new DOMException('private reason', 'NotAllowedError'));
  await tick();
  for (const fn of winOn.pagehide) fn({ persisted: true });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].keepalive, true);
  assert.match(posts[0].body, /no answer.*late getUserMedia failed NotAllowedError.*pagehide persisted/);
  assert.doesNotMatch(posts[0].body, /private reason/);
});
