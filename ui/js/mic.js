// mic.js — the microphone in the chat composer. The composer is a sheet
// (sheet.js) and the mic is its centre control: tap it and the sheet lifts, the
// words he speaks are written at his caret IN THE SAME FIELD he types in, and
// he ends the take one of three ways — ↑ sends the message, ■ keeps the text
// and hands him the keyboard, ✕ throws the take away.
//
// ## A take is a piece, put where the caret was
//
// He dictates in small pieces on purpose — one huge recording cannot fail and
// take everything with it — and edits between them. So a take does not replace
// the field's text and does not go to its end: it goes in AT THE CARET he left
// (or over the selection), and ■ leaves the caret right after it, the keyboard
// up, ready for the next correction or the next take.
//
// ## One field, two layers
//
// A textarea cannot colour the words that are still arriving, so while a take
// is on screen a mirror stands in the textarea's place: the same text, the
// same type, with the live words and a caret at the spot they are landing. The
// textarea stays in the page underneath, unseen (app.css) — never `display:
// none` — because ■ has to focus it inside the tap for a phone to raise the
// keyboard. When the final text has landed the mirror shows it highlighted for
// a moment, then steps aside.
//
// **It imports only callcore.js's pure functions** (the WAV encoder, the level
// meter, the phantom filter), for the same reason `bridge3d/talk.js` imports
// nothing: what can be wrong in here is the state machine (a microphone left
// open, a stale transcript answering after a discard, a partial passed off as
// the final text), and none of that shows in a screenshot. Everything from the
// page — the sheet's control row, the field, the textarea, the error line, the
// panel whose data-mic the CSS reads, the send — is handed in, so a test can
// drive it with a fake DOM and a fake `AudioContext`.
//
// ## The sound, and why it is not a MediaRecorder
//
// The call (call.js) already takes the microphone as raw samples through a
// ScriptProcessor and posts 16 kHz WAV, on every Safari the captain has. This
// does the same, because live text needs what a recorder cannot give:
//
//   - "the audio so far" is a slice of an array, with no container to keep valid;
//   - the same samples draw the waveform;
//   - a long take can be cut at a quiet frame (below).
//
// ## Live text is a preview; the final text is one transcription of everything
//
// While he speaks, every PARTIAL_MS the current *segment* goes to the engine
// and its transcript replaces the live text. Requests never overlap: the next
// one is scheduled when the last one answers, so a slow engine paces itself.
//
// A segment that passes SEGMENT_MS is frozen — its transcript kept, the next
// segment starting at the quietest frame near its end — so a five-minute take
// uploads fifteen seconds at a time rather than the whole five minutes every
// two seconds over a phone's uplink. The seams that makes are in the preview
// only: when he ends the take, the WHOLE recording is transcribed once more,
// and that answer alone is what is sent or left in the field.
//
// ## One take
//
//   idle ─tap→ opening ─ready→ recording ─send|edit→ finalizing ─final→ sent | edit
//                 │                │   └─deaf→ idle      │  └─error→ failed ─send|edit→ finalizing
//                 └─refused→ idle  └──────── discard ────┴──────────────→ discarded
//
// `sent`, `edit` and `discarded` are where a take comes to rest; the next tap
// starts from any of them exactly as it does from `idle`. A failed final keeps
// the recording: ↑ or ■ asks the engine again, so a 502 does not cost him three
// minutes of talking.
//
// What the page sees of that is `data-mic` on the chat panel — idle, rec, busy,
// failed, and `done` for the moment the landed piece is highlighted.
//
// Only the take that is current when an answer arrives may touch the page:
// `drop()` clears `take`, and every continuation checks it first.
//
// ## Nothing waits forever
//
// A phone puts the page away (the screen locks, he switches apps) and hands it
// back with promises that never settle and an audio session that makes no
// sound. Every state but the resting ones is therefore on a clock, and every
// one of them says why it ended:
//
//   - opening: `getUserMedia` has OPEN_MS, and a second tap on a mic that has
//     been opening for RETAP_MS starts over — the tap is the gesture iOS wants;
//   - recording: the frames are counted. A take that never got one is `deaf`
//     and goes back to idle; one that had some and lost them ends as ■ would,
//     with what was heard. The context is resumed again after `getUserMedia`
//     and whenever it reports it stopped — opening the microphone is itself an
//     interruption of the context that was resumed inside the tap;
//   - a request to the engine has a time limit, the final one included;
//   - the page going away ends the take: the microphone is let go at once and
//     the recording is transcribed. A final that was in flight across the
//     absence is asked again on return rather than trusted.
//
// `?micdebug=1` (remembered; `?micdebug=0` forgets) prints the last
// transitions in the sheet. The home-screen app has no address bar: there,
// type `micdebug` in the field and tap the mic.

import { encodeWav16k, rmsDb, isPhantom } from './callcore.js';

const ROUTE = '/api/stt/transcribe';
const LANG = 'pt';
const PARTIAL_MS = 1500;     // the pause between one live answer and the next question
const SEGMENT_MS = 15000;    // a segment this long is frozen and a new one begins
const SEAM_MS = 1200;        // how far back from the end the quietest frame is looked for
const FRAME = 1024;          // ScriptProcessor grain: ~21ms at 48k
const BARS = 24;            // waveform bars on each side of the mic
const METER_MS = 80;
const DONE_MS = 1500;       // how long the piece that just landed stays highlighted
const OPEN_MS = 10000;      // getUserMedia may sit behind a permission prompt; past this it is not coming
const RETAP_MS = 1200;      // a tap on a mic that has been opening this long starts the opening over
const SOUND_MS = 4000;      // a recording with no new frame for this long has lost its microphone (a Bluetooth route takes a second or two to start)
const PARTIAL_WAIT_MS = 20000;   // a preview the engine has not answered by now is abandoned
const FINAL_WAIT_MS = 45000;     // the final gets this, plus half the take's own length
const DEBUG_KEY = 'bc.micdebug';
const DEBUG_WORD = 'micdebug';   // typed in the field, then the mic tapped: the switch with no address bar
const LOG_MAX = 14;

// One sequence per mounted composer. Keep the version of the module the
// phone loaded, even if the server has moved on by the time it wakes up.
function micLog() {
  const ui = /\/ui\/v\/([a-f0-9]+)\//.exec(import.meta.url)?.[1] || 'unversioned';
  const page = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  const events = [];
  let seq = 0, timer;
  function flush(hiding = false) {
    clearTimeout(timer);
    timer = null;
    if (!events.length) return;
    const body = JSON.stringify({ ui, page, events: events.splice(0) });
    const url = '/api/mic/log';
    try {
      if (hiding && navigator.sendBeacon?.(url, new Blob([body], { type: 'application/json' }))) return;
    } catch {}
    try {
      fetch(url, { method: 'POST', body, headers: { 'Content-Type': 'application/json' }, keepalive: true }).catch(() => {});
    } catch {}
  }
  return {
    add(state, msg) {
      events.push({ seq: ++seq, at: Date.now(), state, msg: msg.slice(0, 180) });
      if (events.length >= 24) flush();
      else if (!timer) timer = setTimeout(flush, 500);
    },
    flush,
  };
}

// Browser errors can quote arbitrary response content. Only send the class,
// HTTP status or our own timeout, never error text, audio or composer contents.
function fault(e) {
  if (/^(HTTP \d{3}|no answer in \d+s)$/.test(e?.message)) return e.message;
  return /^[A-Za-z]+Error$/.test(e?.name) ? e.name : 'Error';
}

// ── the state machine ───────────────────────────────────────────────────────
export const MIC_STATES = ['idle', 'opening', 'recording', 'finalizing', 'failed', 'sent', 'edit', 'discarded'];
const RESTING = new Set(['idle', 'sent', 'edit', 'discarded']);
export const micResting = (state) => RESTING.has(state);

// The next state, or the same one when the event means nothing here — the
// controller acts only on a change, so a double tap or a late answer is a no-op
// by construction. `intent` is what he asked for when he ended the take.
export function nextMicState(state, event, { intent = 'edit' } = {}) {
  switch (event) {
    case 'tap': return RESTING.has(state) ? 'opening' : state;
    case 'ready': return state === 'opening' ? 'recording' : state;
    case 'refused': return state === 'opening' ? 'idle' : state;
    case 'deaf': return state === 'recording' ? 'idle' : state;   // it opened and never heard a thing
    case 'send':
    case 'edit': return state === 'recording' || state === 'failed' ? 'finalizing' : state;
    case 'final': return state === 'finalizing' ? (intent === 'send' ? 'sent' : 'edit') : state;
    case 'empty': return state === 'finalizing' ? 'discarded' : state;
    case 'error': return state === 'finalizing' ? 'failed' : state;
    case 'discard': return RESTING.has(state) ? state : 'discarded';
    default: return state;
  }
}

// Index of the quietest level in [from, to) — where a segment is cut.
export function quietest(levels, from, to) {
  let at = Math.max(0, from);
  for (let i = at + 1; i < to; i++) if (levels[i] < levels[at]) at = i;
  return at;
}

// The composer's text around the caret (or selection) a take goes into, with
// the spaces that keep the piece from running into its neighbours: one before
// it unless it starts the text or follows whitespace, one after it unless it
// ends the text or is followed by whitespace or closing punctuation.
export function seam(value, start, end) {
  const v = String(value || '');
  const a = Math.max(0, Math.min(v.length, start == null ? v.length : start));
  const b = Math.max(a, Math.min(v.length, end == null ? a : end));
  const before = v.slice(0, a), after = v.slice(b);
  return {
    before, after,
    lead: before && !/\s$/.test(before) ? ' ' : '',
    trail: after && !/^[\s.,;:!?)\]]/.test(after) ? ' ' : '',
  };
}

// The piece put in at [start, end): {value, caret}, the caret right after it.
export function insertAt(value, start, end, text) {
  const s = seam(value, start, end);
  const head = s.before + s.lead + text;
  return { value: head + s.trail + s.after, caret: head.length };
}

// One segment's words after another's, space-separated.
export function joinText(had, text) {
  const a = had || '', b = text || '';
  if (!a || !b) return a + b;
  return /\s$/.test(a) ? a + b : a + ' ' + b;
}

export function clock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

// Whether the debug line is wanted: the address says so once and the browser
// remembers, because a home-screen app always starts at "/".
export function micDebugWanted(search, store) {
  let q = null;
  try { q = new URLSearchParams(search || '').get('micdebug'); } catch (e) {}
  try {
    if (q === '1') store.setItem(DEBUG_KEY, '1');
    if (q === '0') store.removeItem(DEBUG_KEY);
    if (q !== '1' && q !== '0') return store.getItem(DEBUG_KEY) === '1';
  } catch (e) {}
  return q === '1';
}

// shell: the sheet's control grid — the mic, ✕ and the waveform are added to
// it, and app.css places them by name. field: the box around the textarea,
// where the mirror goes. input, errEl: the textarea and the sheet's line of bad
// news. panel: the chat panel; `data-mic` is written on it. onSend: the
// composer's own send. onChange: called whenever data-mic changes, so the sheet
// can re-measure. stt: whether the board has a transcription engine at all
// (from /api/config).
//
// Returns the take's handle — { btn, active(), send(), discard() } — or null
// only when the board has no engine. `send()` is what the composer's ↑ calls
// while a take is on: the same button sends a typed message and a spoken one.
//
// A browser with no `getUserMedia` still gets the button: it mounts, and the tap
// says why it cannot record. Returning null there left the captain's home-screen
// web app with a composer that silently had no microphone and no explanation.
//
// hideEnds: whether a hidden page ends the take. A phone suspends a page it
// has put away; a desktop tab in the background keeps recording, so there it
// is only `pagehide` and `freeze` that end one. debug: the ?micdebug line.
export function mountMic({
  shell, field, input, errEl, stt, panel, onSend, onChange,
  partialMs = PARTIAL_MS, segmentMs = SEGMENT_MS, doneMs = DONE_MS,
  openMs = OPEN_MS, retapMs = RETAP_MS, soundMs = SOUND_MS,
  partialWaitMs = PARTIAL_WAIT_MS, finalWaitMs = FINAL_WAIT_MS,
  hideEnds, debug, telemetry = micLog(),
}) {
  if (!stt || !shell || !input) return null;

  const view = buildView(shell, field || shell);
  const btn = view.btn;
  const host = panel || shell;   // where data-mic lives
  let state = 'idle';
  let take = null;     // { ctx, stream, src, proc, sink, frames, levels, rate, … }
  let landed = null;   // the timer, while the piece that just landed is highlighted

  // A fine pointer has a keyboard under it: when a take ends, the field gets
  // the focus back. On a phone a focus() outside a tap raises nothing on iOS
  // and a keyboard nobody asked for on Android, so there only ■ focuses.
  const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  if (hideEnds == null) hideEnds = touch;
  const store = (() => { try { return globalThis.localStorage || null; } catch (e) { return null; } })();
  if (debug == null) debug = micDebugWanted(typeof location !== 'undefined' ? location.search : '', store);
  let away = false;    // the page is put away (hidden on a phone, or frozen anywhere)

  // What happened, in the order it happened — kept always (it is a dozen
  // strings), shown only when he asked for it.
  const log = [];
  const trace = (msg) => telemetry.add(state, msg);
  const note = (msg, remote = msg) => {
    trace(remote);
    log.push(new Date().toTimeString().slice(0, 8) + ' ' + msg);
    if (log.length > LOG_MAX) log.shift();
    if (debug) view.debug(log, errEl);
  };
  const audioOf = (t) => (t && t.ctx && t.ctx.state) || 'none';
  const refocus = () => { if (!touch) { try { input.focus({ preventScroll: true }); } catch (e) {} } };

  const say = (msg) => {
    if (!errEl) return;
    errEl.textContent = msg || '';
    errEl.hidden = !msg;
  };

  // The page's view of the take: one word on the panel, and everything that
  // shows or hides is CSS reading it.
  function paint() {
    const mic = state === 'recording' ? 'rec' : state === 'finalizing' ? 'busy' : state === 'failed' ? 'failed' : landed ? 'done' : 'idle';
    const stops = mic === 'rec' || mic === 'failed';
    btn.dataset.state = state;
    btn.className = MIC_CLASS + (state === 'opening' ? ' busy' : '');
    btn.title = stops ? 'stop — keep the text and finish it by typing' : 'dictate — your words appear as you speak (Enter sends, Esc discards)';
    btn.setAttribute('aria-label', stops ? 'stop and edit' : 'dictate');
    host.dataset.mic = mic;
    view.paint(mic);
    if (onChange) onChange(mic);
  }

  // One door for every change of state: the reducer decides, and the page
  // repaints from what it decided. False = the event meant nothing.
  function go(event, intent) {
    const next = nextMicState(state, event, { intent: intent || (take && take.intent) });
    if (next === state) return false;
    note(event + ': ' + state + ' → ' + next);
    state = next;
    paint();
    return true;
  }
  paint();
  if (debug) view.debug(log, errEl);

  // The highlight is over: the mirror steps aside and the textarea — which has
  // had the text, the caret and the focus all along — is what he sees.
  function settle() {
    if (!landed) return;
    clearTimeout(landed);
    landed = null;
    view.close(input);
    paint();
  }

  input.addEventListener('input', () => {
    if (landed) return settle();          // he is already typing over the highlight
    // He typed while the engine reads the final: the mirror is what he sees, so
    // it follows the box, and the piece will land at the caret he has now.
    if (take && (state === 'finalizing' || state === 'failed')) {
      take.at = { value: input.value || '', start: input.selectionStart, end: input.selectionEnd };
      return view.around(seam(take.at.value, take.at.start, take.at.end));
    }
    // The error is his to dismiss by carrying on typing, which is also the only
    // moment we can be sure he has read it — so not while a take covers the box.
    if (micResting(state) && errEl && !errEl.hidden) say('');
  });

  // Stop listening, keep what was heard. The microphone indicator must not
  // outlive the utterance, so the tracks and the context go here — at the end of
  // the take, not when the engine has answered.
  function release(t) {
    if (t.openTimer) { clearTimeout(t.openTimer); t.openTimer = null; }
    if (t.partialTimer) { clearTimeout(t.partialTimer); t.partialTimer = null; }
    if (t.meterTimer) { clearInterval(t.meterTimer); t.meterTimer = null; }
    if (t.req) { cancel(t.req); t.req = null; }
    if (t.proc) { t.proc.onaudioprocess = null; try { t.proc.disconnect(); } catch (e) {} }
    if (t.src) { try { t.src.disconnect(); } catch (e) {} }
    if (t.sink) { try { t.sink.disconnect(); } catch (e) {} }
    if (t.stream) { for (const tr of t.stream.getTracks()) { try { tr.stop(); } catch (e) {} } t.stream = null; }
    if (t.ctx) {
      try { t.ctx.onstatechange = null; } catch (e) {}
      const closed = () => trace('audio closed for ' + t.tapped);
      const failed = (e) => trace('close failed ' + fault(e));
      try { t.ctx.close()?.then(closed, failed); } catch (e) { failed(e); }
      t.ctx = null;
    }
    if (!t.ended) t.ended = Date.now();
  }

  // Let go of the take altogether: nothing of it reaches the page after this.
  function drop() {
    const t = take;
    take = null;
    if (t) release(t);
  }

  // The opening came to nothing: back to idle, the reason on screen, the
  // button his to tap again.
  function refuse(msg) {
    drop();
    go('refused');
    say(msg);
  }

  // Ask the context to run. iOS starts one suspended, parks it `interrupted`
  // when the audio session is taken (the screen locking, a call — and the
  // microphone opening), and a resume() that is refused or never answers is
  // simply asked again at the next occasion.
  function wake(t) {
    const c = t.ctx;
    if (!c || !c.resume || c.state === 'running' || c.state === 'closed') return;
    const failed = (e) => trace('resume failed ' + fault(e));
    try { c.resume()?.catch(failed); } catch (e) { failed(e); }
  }

  async function begin() {
    settle();
    say('');
    if (!go('tap')) return;
    // Checked per tap rather than at mount: whether the browser hands out a
    // microphone at all is the answer he is owed when he taps, and `mediaDevices`
    // is simply absent — off https, and on some iOS home-screen web apps.
    const md = typeof navigator !== 'undefined' && navigator.mediaDevices;
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!md || !md.getUserMedia || !AC) {
      go('refused');
      note('no getUserMedia or no AudioContext');
      return say(typeof isSecureContext !== 'undefined' && !isSecureContext
        ? 'no microphone outside https — open the board over https to dictate'
        : 'this browser gives no microphone here — open the board in Safari to dictate');
    }
    const t = {
      ctx: null, stream: null, src: null, proc: null, sink: null,
      frames: [], levels: [], rate: 48000, frameMs: 21,
      started: 0, ended: 0, intent: 'edit',
      cut: 0, asked: 0, frozen: '', live: '',
      partialTimer: null, meterTimer: null, req: null, metered: 0, bars: [],
      openTimer: null, tapped: Date.now(), seen: 0, quiet: 0,
    };
    // Where the piece goes, read at the tap: a textarea keeps its selection
    // when it loses focus, and the take is about to take the focus away.
    t.at = { value: input.value || '', start: input.selectionStart, end: input.selectionEnd };
    take = t;
    // The context is made and resumed inside the tap, before the first await:
    // iOS starts one suspended, and only a gesture may wake it.
    try {
      t.ctx = new AC();
      t.ctx.onstatechange = () => {
        if (t !== take || !t.ctx) return;
        note('audio ' + audioOf(t));
        if (t.stream) wake(t);
      };
      wake(t);
    } catch (e) {
      note('AudioContext threw: ' + why(e), 'AudioContext threw: ' + fault(e));
      return refuse('the recorder refused: ' + why(e));
    }
    note('audio ' + audioOf(t) + ', getUserMedia call for ' + t.tapped);
    // A getUserMedia that never answers (a phone back from the background can
    // do that) must not own the button: the wait has an end, and it says so.
    t.openTimer = setTimeout(() => {
      t.openTimer = null;
      if (t !== take || state !== 'opening') return;
      note('getUserMedia: no answer in ' + openMs + 'ms, audio ' + audioOf(t));
      refuse('the microphone did not answer in ' + Math.round(openMs / 1000) + 's — tap the mic to try again');
    }, openMs);
    let stream;
    try {
      stream = await md.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch (e) {
      if (t !== take) return trace('late getUserMedia failed ' + fault(e) + ' for ' + t.tapped);
      note('getUserMedia failed: ' + ((e && e.name) || '') + ' ' + why(e), 'getUserMedia failed: ' + fault(e));
      return refuse(e && e.name === 'NotAllowedError'
        ? 'microphone permission refused — allow it for this site, then tap again'
        : 'no microphone: ' + why(e));
    }
    // Escape landed while the permission prompt was up, or the wait ran out:
    // the stream is nobody's.
    if (t !== take) {
      trace('late getUserMedia resolved for ' + t.tapped);
      for (const tr of stream.getTracks()) { try { tr.stop(); } catch (e) {} }
      return;
    }
    clearTimeout(t.openTimer); t.openTimer = null;
    try {
      t.stream = stream;
      // AirPods taken out, the input unplugged: what was heard is kept, and lands
      // in the field as if he had pressed ■.
      const track = stream.getAudioTracks && stream.getAudioTracks()[0];
      for (const kind of ['mute', 'unmute', 'ended']) {
        track?.addEventListener?.(kind, () => {
          if (t !== take || !t.stream) return;
          note('track ' + kind);
          if (kind === 'ended') finish('edit');
        });
      }
      note('microphone open: track ' + ((track && track.readyState) || '?') + (track && track.muted ? ' MUTED' : '') + ', audio ' + audioOf(t));
      t.rate = t.ctx.sampleRate || 48000;
      t.frameMs = FRAME / t.rate * 1000;
      t.src = t.ctx.createMediaStreamSource(stream);
      // ScriptProcessor, not a worklet: deprecated, and the one that runs on
      // every Safari the captain might have (call.js made the same choice).
      t.proc = t.ctx.createScriptProcessor(FRAME, 1, 1);
      t.sink = t.ctx.createGain();
      t.sink.gain.value = 0;
      t.proc.onaudioprocess = (e) => {
        if (t !== take || state !== 'recording') return;
        const f = new Float32Array(e.inputBuffer.getChannelData(0));
        t.frames.push(f);
        if (!t.signal && f.some((sample) => sample !== 0)) {
          t.signal = true;
          trace('first nonzero frame ' + t.frames.length);
        }
        t.levels.push(rmsDb(f));
        if (t.frames.length === 1) note('first sound after ' + (Date.now() - t.started) + 'ms');
      };
      t.src.connect(t.proc);
      t.proc.connect(t.sink);
      t.sink.connect(t.ctx.destination);   // a processor nobody listens to is never run
      // Opening the microphone moved the phone's audio session, and the context
      // resumed inside the tap may be standing still again: ask once more now,
      // and every time it says it stopped.
      wake(t);
    } catch (e) {
      note('recorder threw: ' + why(e), 'recorder threw: ' + fault(e));
      return refuse('the recorder refused: ' + why(e));
    }
    // He may have typed while the permission prompt was up: the caret that
    // counts is the one he has as the recording starts.
    t.at = { value: input.value || '', start: input.selectionStart, end: input.selectionEnd };
    t.started = Date.now();
    view.open(seam(t.at.value, t.at.start, t.at.end));
    go('ready');
    // The keyboard gives the screen back to the text (phone), and Enter stops
    // meaning "newline in the field".
    try { input.blur(); } catch (e) {}
    try { view.mirror.focus({ preventScroll: true }); } catch (e) {}
    meter(t);
    t.meterTimer = setInterval(() => { meter(t); watch(t); }, METER_MS);
    t.partialTimer = setTimeout(() => partial(t), partialMs);
  }

  // Is sound still arriving? Counted in ticks of the meter rather than read off
  // a clock: a page that was frozen, or a main thread that was busy, made no
  // ticks, so neither can pass for a microphone that went quiet.
  function watch(t) {
    if (t !== take || state !== 'recording') return;
    if (t.frames.length !== t.seen) { t.seen = t.frames.length; t.quiet = 0; return; }
    t.quiet++;
    wake(t);
    if (t.quiet * METER_MS < soundMs) return;
    const audio = audioOf(t);
    note('no sound for ' + t.quiet * METER_MS + 'ms: audio ' + audio + ', ' + t.frames.length + ' frames');
    if (t.frames.length) return finish('edit', 'the microphone went quiet (audio: ' + audio + ') — what was heard is kept');
    // It opened and never heard a thing: there is nothing to keep, and a new
    // tap — a gesture, which is what iOS wants — builds it all again.
    drop();
    view.close(input);
    go('deaf');
    say('the microphone opened but no sound arrived (audio: ' + audio + ') — tap the mic to try again');
  }

  // The clock and the waveform. One bar per tick, the loudest frame since the
  // last one, so a consonant between two ticks still shows.
  function meter(t) {
    if (t !== take) return;
    if (state === 'recording') {
      let peak = -100;
      for (let i = t.metered; i < t.levels.length; i++) if (t.levels[i] > peak) peak = t.levels[i];
      t.metered = t.levels.length;
      t.bars.push(Math.max(0.08, Math.min(1, (peak + 62) / 45)));
      if (t.bars.length > BARS) t.bars.shift();
      view.wave(t.bars);
    }
    view.time(clock((t.ended || Date.now()) - t.started));
  }

  // The live text: the segment since the last cut, asked of the engine again.
  async function partial(t) {
    t.partialTimer = null;
    if (t !== take || state !== 'recording') return;
    const end = t.frames.length;
    const again = () => { if (t === take && state === 'recording') t.partialTimer = setTimeout(() => partial(t), partialMs); };
    if (end === t.asked || end === t.cut) return again();   // nothing new to ask about
    // Past the limit, this request is the segment's last: cut it where he was
    // quietest in the final stretch, so the seam is least likely inside a word.
    const freeze = (end - t.cut) * t.frameMs >= segmentMs;
    const stop = freeze
      ? quietest(t.levels, Math.max(t.cut + 1, end - Math.ceil(SEAM_MS / t.frameMs)), end) + 1
      : end;
    t.asked = end;
    let text = null;
    const req = t.req = request();
    try {
      text = await answer(req, transcribe(t.frames.slice(t.cut, stop), t.rate, req.signal), partialWaitMs);
    } catch (e) {
      if (t.req === req) trace('preview failed: ' + fault(e));
    }
    if (t.req === req) t.req = null;
    if (t !== take || state !== 'recording') return;
    if (text !== null) {
      if (isPhantom(text, (stop - t.cut) * t.frameMs)) text = '';
      // Whisper closes audio that stops mid-sentence with "..." — true of every
      // preview, and noise in a text that is about to grow.
      text = text.replace(/\s*(?:\.{3}|…)$/, '');
      t.live = joinText(t.frozen, text);
      if (freeze) { t.frozen = t.live; t.cut = stop; }
      view.text(t.live);
    }
    again();
  }

  // He chose: ↑ (send) or ■ (edit). The microphone closes now, and the whole
  // recording is transcribed once — the live text is not the answer.
  // `because`: what ended the take when it was not him (the page went away, the
  // microphone went quiet) — it stays on screen with the text it left.
  function finish(intent, because) {
    const t = take;
    if (!t || !go(intent)) return;
    t.intent = intent;
    t.because = because || '';
    release(t);
    meter(t);
    say(t.because);
    return ask(t);
  }

  // The whole recording, asked of the engine. Called again for the same take
  // when the answer was lost while the page was away.
  async function ask(t) {
    const intent = t.intent;
    let text;
    const req = t.req = request();
    req.crossed = away;
    const began = Date.now();
    const limit = finalWaitMs + t.frames.length * t.frameMs / 2;
    note('final: ' + clock(t.frames.length * t.frameMs) + ' of sound' + (away ? ', page away' : ''));
    try {
      // ended before the first frame arrived: there is nothing to ask about
      text = t.frames.length ? await answer(req, transcribe(t.frames, t.rate, req.signal), limit) : '';
    } catch (e) {
      if (t !== take || t.req !== req) return;   // ✕ landed, or the take was asked again
      t.req = null;
      const prefix = 'final failed after ' + (Date.now() - began) + 'ms: ';
      note(prefix + why(e), prefix + fault(e));
      if (go('error')) say('transcription failed: ' + why(e) + ' — ↑ or ■ tries again, ✕ discards');
      return;
    }
    if (t !== take || t.req !== req) return;     // ✕ landed while the engine was thinking
    t.req = null;
    note('final: ' + text.length + ' chars in ' + (Date.now() - began) + 'ms');
    if (!text || isPhantom(text, t.frames.length * t.frameMs)) {
      take = null;
      view.close(input);
      go('empty');
      if (intent === 'send') refocus();
      return say(joinText(t.because, 'nothing was heard'));
    }
    take = null;
    const piece = place(t, text, intent === 'edit');
    if (intent === 'edit' && doneMs > 0) {
      // The piece is in the textarea; the mirror shows it highlighted until he
      // types, taps it, or the moment passes.
      view.landed(piece);
      landed = setTimeout(settle, doneMs);
    } else {
      view.close(input);
    }
    go('final', intent);
    if (intent === 'send') {
      if (onSend) onSend();
      refocus();
    }
  }

  function discard() {
    if (!go('discard')) return;
    drop();
    view.close(input);
    say('');
    refocus();
  }

  // Into the field where the caret was when he tapped, the caret left right
  // after the piece. If the box changed under the take (he typed while the
  // engine read the final), the place he saved is gone: the caret he has now is
  // the one that counts. Returns the text either side of the piece, as placed.
  function place(t, text, focus) {
    const now = input.value || '';
    const same = now === t.at.value;
    const start = same ? t.at.start : input.selectionStart, end = same ? t.at.end : input.selectionEnd;
    const s = seam(now, start, end);
    const r = insertAt(now, start, end, text);
    input.value = r.value;
    try { input.setSelectionRange(r.caret, r.caret); } catch (e) {}
    if (focus) { try { input.focus({ preventScroll: true }); } catch (e) {} }
    // The textarea grows with its content everywhere else it is written to.
    try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
    return { before: s.before + s.lead, piece: text, after: s.trail + s.after };
  }

  // The page is being put away. A phone suspends it within moments: the
  // microphone is let go now, while this code still runs, and what was heard is
  // on its way to the engine. Nothing here waits for an answer.
  function leave(kind, sure) {
    try { putAway(kind, sure); } finally { telemetry.flush(true); }
  }
  function putAway(kind, sure) {
    note(kind);
    if (!sure && !hideEnds) return;
    away = true;
    const t = take;
    if (!t) return;
    if (state === 'opening') return refuse('the app went to the background before the microphone opened — tap the mic again');
    if (state === 'recording') return finish('edit', 'the app went to the background — what was heard is kept');
    if (t.req) t.req.crossed = true;
  }
  // …and handed back. A final that was in flight across the absence may never
  // answer: it is asked again now rather than waited for.
  function back(kind) {
    note(kind);
    buttonStatus();
    permission();
    const was = away;
    away = false;
    const t = take;
    if (!t) return;
    if (state === 'recording') return wake(t);
    if (was && state === 'finalizing' && t.req && t.req.crossed) {
      note('final: asked again');
      cancel(t.req);
      ask(t);
    }
  }
  if (document.addEventListener) {
    document.addEventListener('visibilitychange', () => (document.hidden ? leave('hidden') : back('visible')));
    document.addEventListener('freeze', () => leave('freeze', true));
    document.addEventListener('resume', () => back('resume'));
  }
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('pagehide', (e) => leave(e.persisted ? 'pagehide persisted' : 'pagehide', true));
    window.addEventListener('pageshow', (e) => { if (e?.persisted) back('pageshow persisted'); else trace('pageshow'); });
  }

  // The debug line's switch for a page with no address bar: the word in the
  // field, then the mic.
  function debugSwitch() {
    if ((input.value || '').trim().toLowerCase() !== DEBUG_WORD) return false;
    debug = !debug;
    try { if (debug) store.setItem(DEBUG_KEY, '1'); else store.removeItem(DEBUG_KEY); } catch (e) {}
    input.value = '';
    try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
    note('debug ' + (debug ? 'on' : 'off'));
    view.debug(debug ? log : null, errEl);
    say(debug ? '' : 'mic debug off');
    return true;
  }

  function permission() {
    try {
      navigator.permissions?.query({ name: 'microphone' }).then(
        (p) => trace('permission ' + p.state), () => trace('permission unknown'));
    } catch {}
  }
  function buttonStatus() {
    trace('button connected=' + btn.isConnected + ' disabled=' + btn.disabled + ' bound=' + (btn.onclick === tap));
  }
  // Capture independently of onclick, including a replacement button or an
  // overlay intercepting a touch in the mic's rectangle.
  function capture(e) {
    const target = e.target?.closest?.('#chat-mic');
    if (!target) {
      if (e.type !== 'pointerdown' || !btn.isConnected) return;
      const r = btn.getBoundingClientRect();
      if (!r.width || e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
    }
    trace(e.type + (target === btn ? ' mic' : target ? ' replacement' : ' covered'));
    buttonStatus();
  }
  document.addEventListener?.('pointerdown', capture, true);
  document.addEventListener?.('click', capture, true);
  btn.onclick = tap;
  trace('mounted');
  permission();

  // The centre button is the mic at rest and ■ during a take.
  function tap() {
    trace('handler');
    if (micResting(state)) return debugSwitch() || begin();
    // Still opening after this long, and he tapped again: that microphone is
    // not coming. This tap is a gesture — start over inside it.
    if (state === 'opening') {
      if (!take || Date.now() - take.tapped < retapMs) return;
      note('tapped again while opening, audio ' + audioOf(take));
      drop();
      go('refused');
      return begin();
    }
    if (state !== 'recording' && state !== 'failed') return;
    // Inside the tap, not after the engine answers: iOS raises the keyboard
    // only for a focus() it can trace to a gesture, and "ready to type" means
    // the keyboard is up when the text lands.
    try { input.focus({ preventScroll: true }); } catch (e) {}
    finish('edit');
  }
  view.discard.onclick = () => discard();
  // A tap on the highlighted text is a tap on the field.
  view.mirror.onclick = () => {
    if (!landed) return;
    settle();
    try { input.focus({ preventScroll: true }); } catch (e) {}
  };

  // While a take is open the keyboard is the dictation's: Enter sends, Escape
  // discards, wherever the caret is. Capture phase, so the composer's own Enter
  // handling never sees the key.
  const onKey = (e) => {
    if (micResting(state)) return;
    if (e.key === 'Escape') {
      swallow(e);
      return discard();
    }
    if (e.key !== 'Enter' || state === 'opening') return;
    // A focused ■ or ✕ is pressed by its own Enter; anything else sends.
    if (e.target === btn || e.target === view.discard) return;
    swallow(e);
    if (e.repeat) return;            // the Enter that tapped the mic, still held down
    finish('send');
  };
  if (document.addEventListener) document.addEventListener('keydown', onKey, true);

  return {
    btn,
    state: () => state,
    // a take is on: the composer's ↑ belongs to it
    active: () => !micResting(state),
    send: () => finish('send'),
    discard,
    // what happened lately, oldest first (the ?micdebug line)
    log: () => log.slice(),
  };
}

async function transcribe(frames, rate, signal) {
  const wav = encodeWav16k(frames, rate);
  const fd = new FormData();
  fd.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
  fd.append('language', LANG);
  const r = await fetch(ROUTE, { method: 'POST', body: fd, signal });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const d = await r.json();
  return typeof d.text === 'string' ? d.text.trim() : '';
}

// One question to the engine: something to abort it by, the clock it is on,
// and whether the page went away while it was out (`crossed`).
function request() {
  const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
  return { ac, signal: ac ? ac.signal : undefined, timer: null, crossed: false };
}
// Its answer, or a rejection when `ms` have passed — a fetch a phone suspended
// may never settle on its own, and the take must not wait on it for ever.
function answer(req, promise, ms) {
  return new Promise((resolve, reject) => {
    req.timer = setTimeout(() => {
      req.timer = null;
      cancel(req);
      reject(new Error('no answer in ' + Math.round(ms / 1000) + 's'));
    }, ms);
    const done = (fn) => (v) => { if (req.timer) { clearTimeout(req.timer); req.timer = null; } fn(v); };
    promise.then(done(resolve), done(reject));
  });
}
// Nobody is waiting for it any more: the clock goes with it.
function cancel(req) {
  if (!req) return;
  if (req.timer) { clearTimeout(req.timer); req.timer = null; }
  if (req.ac) { try { req.ac.abort(); } catch (e) {} }
}
function swallow(e) {
  if (e.preventDefault) e.preventDefault();
  if (e.stopPropagation) e.stopPropagation();
}
function why(e) { return String((e && e.message) || e); }

// ── the view ────────────────────────────────────────────────────────────────
// Built once, into the sheet. Into the control row: ✕ (where attach stands at
// rest), a wing of waveform either side of the mic, the clock and the status
// word. Into the field: the mirror. Nothing here decides what shows — paint()
// is told the panel's data-mic and app.css reads the same word.
const MIC_CLASS = 'sheet-btn tonal sheet-mic';
const STATUS = { rec: 'listening', busy: 'transcribing…', failed: 'not transcribed', done: 'in the text' };
const icon = (name) => '<svg class="sheet-ic i-' + name + '" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-' + name + '"/></svg>';

function buildView(shell, field) {
  const mk = (tag, cls, text) => {
    const n = document.createElement(tag);
    n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const wing = (side) => {
    const box = mk('div', 'sheet-wing ' + side);
    const wave = mk('span', 'dict-wave');
    wave.setAttribute('aria-hidden', 'true');
    const bars = [];
    for (let i = 0; i < BARS; i++) { const b = mk('i', 'dict-bar-i'); bars.push(b); wave.appendChild(b); }
    box.appendChild(wave);
    return { box, bars };
  };

  const btn = mk('button', MIC_CLASS);
  btn.type = 'button';
  btn.id = 'chat-mic';
  btn.innerHTML = icon('mic') + icon('stop') + '<span class="sheet-cap">EDIT</span>';

  const discard = mk('button', 'sheet-btn ghost dict-discard');
  discard.type = 'button';
  discard.title = 'discard this take (Esc)';
  discard.setAttribute('aria-label', 'discard this take');
  discard.innerHTML = icon('x');
  discard.hidden = true;

  const left = wing('wl'), right = wing('wr');
  const time = mk('b', 'dict-clock', '0:00');
  const status = mk('span', 'dict-status');
  status.setAttribute('role', 'status');
  right.box.appendChild(mk('i', 'dict-dot'));
  right.box.appendChild(time);
  right.box.appendChild(mk('i', 'dict-spin'));
  right.box.appendChild(status);

  // The mirror: the field's text with the take in it. `before` and `after` are
  // what he had either side of the caret, `live` the words arriving between.
  const mirror = mk('div', 'dict-mirror');
  mirror.id = 'chat-dictation';
  mirror.hidden = true;
  mirror.tabIndex = -1;
  mirror.setAttribute('aria-live', 'polite');
  const before = mk('span', 'dict-before');
  const live = mk('span', 'dict-live');
  const caret = mk('span', 'dict-caret');
  const hint = mk('span', 'dict-hint', 'Listening…');
  const after = mk('span', 'dict-after');
  for (const n of [before, live, caret, hint, after]) mirror.appendChild(n);

  shell.appendChild(discard);
  shell.appendChild(left.box);
  shell.appendChild(btn);
  shell.appendChild(right.box);
  field.appendChild(mirror);

  const scale = (b, v) => { if (b.style) b.style.transform = 'scaleY(' + v.toFixed(2) + ')'; };
  // The spot the words are arriving at stays in sight: in a long draft that
  // spot is not the bottom of the box.
  const follow = () => {
    const top = caret.offsetTop || 0, bottom = top + (caret.offsetHeight || 0), h = mirror.clientHeight || 0;
    if (bottom > mirror.scrollTop + h - 6) mirror.scrollTop = bottom - h + 10;
    else if (top < mirror.scrollTop) mirror.scrollTop = Math.max(0, top - 10);
  };
  let empty = true;
  let dbg = null;
  return {
    btn, discard, mirror,
    // s: the field's text either side of the caret (seam()).
    open(s) {
      before.textContent = s.before + s.lead;
      after.textContent = s.trail + s.after;
      empty = !s.before && !s.after;
      live.textContent = '';
      live.className = 'dict-live';
      hint.hidden = !empty;
      time.textContent = '0:00';
      for (const b of left.bars) scale(b, 0.08);
      for (const b of right.bars) scale(b, 0.08);
      follow();
    },
    // The textarea takes over where the mirror was scrolled to.
    close(input) {
      if (input && mirror.scrollTop) { try { input.scrollTop = mirror.scrollTop; } catch (e) {} }
      live.className = 'dict-live';
    },
    paint(mic) {
      mirror.hidden = mic === 'idle';
      mirror.dataset.state = mic;
      discard.hidden = mic === 'idle' || mic === 'done';
      status.textContent = STATUS[mic] || '';
    },
    text(t) {
      live.textContent = t;
      hint.hidden = !empty || !!t;
      follow();
    },
    // the box changed under the take: the same live words, new neighbours
    around(s) {
      before.textContent = s.before + s.lead;
      after.textContent = s.trail + s.after;
      empty = !s.before && !s.after;
      hint.hidden = !empty || !!live.textContent;
    },
    // the final text, in place, highlighted
    landed(p) {
      const top = mirror.scrollTop;
      before.textContent = p.before;
      live.textContent = p.piece;
      live.className = 'dict-live dict-landed';
      after.textContent = p.after;
      hint.hidden = true;
      mirror.scrollTop = top;
    },
    time(t) { if (time.textContent !== t) time.textContent = t; },
    // The ?micdebug line: made the first time it is asked for, beside the
    // sheet's line of bad news. null takes it away.
    debug(lines, near) {
      if (!lines && !dbg) return;
      if (!dbg) {
        dbg = mk('pre', 'mic-debug');
        dbg.setAttribute('aria-hidden', 'true');
        ((near && near.parentNode) || field).appendChild(dbg);
      }
      dbg.hidden = !lines;
      dbg.textContent = lines ? 'mic debug · ' + (lines.length ? '\n' + lines.join('\n') : 'nothing yet') : '';
    },
    // The newest bar stands next to the mic on both sides, the older ones
    // running outwards — the sound spreads from the button.
    wave(levels) {
      for (let i = 0; i < BARS; i++) {
        const v = i < levels.length ? levels[levels.length - 1 - i] : 0.08;
        scale(left.bars[BARS - 1 - i], v);
        scale(right.bars[i], v);
      }
    },
  };
}
