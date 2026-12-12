// mic.js — the microphone on the chat composer. Tap, and the chat panel turns
// into the text he is speaking: the words appear while he talks, and at the end
// he picks — ↑ sends it as it is, ■ puts it in the composer to finish by hand,
// ✕ throws it away.
//
// ## A take is a piece, put where the caret was
//
// He dictates in small pieces on purpose — one huge recording cannot fail and
// take everything with it — and edits between them. So a take does not replace
// the composer and does not go to its end: it goes in AT THE CARET he left (or
// over the selection), the view opens on the composer's whole text with the
// live words standing at that spot, and ■ leaves the caret right after them.
//
// **It imports only callcore.js's pure functions** (the WAV encoder, the level
// meter, the phantom filter), for the same reason `bridge3d/talk.js` imports
// nothing: what can be wrong in here is the state machine (a microphone left
// open, a stale transcript answering after a discard, a partial passed off as
// the final text), and none of that shows in a screenshot. Everything from the
// page — the form, the textarea, the error line, the panel the view covers, the
// send — is handed in, so a test can drive it with a fake DOM and a fake
// `AudioContext`.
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
// and that answer alone is what is sent or put in the composer.
//
// ## One take
//
//   idle ─tap→ opening ─ready→ recording ─send|edit→ finalizing ─final→ sent | edit
//                 │                │                     │  └─error→ failed ─send|edit→ finalizing
//                 └─refused→ idle  └──────── discard ────┴──────────────→ discarded
//
// `sent`, `edit` and `discarded` are where a take comes to rest; the next tap
// starts from any of them exactly as it does from `idle`. A failed final keeps
// the recording: ↑ or ■ asks the engine again, so a 502 does not cost him three
// minutes of talking.
//
// Only the take that is current when an answer arrives may touch the page:
// `drop()` clears `take`, and every continuation checks it first.

import { encodeWav16k, rmsDb, isPhantom } from './callcore.js';

const ROUTE = '/api/stt/transcribe';
const LANG = 'pt';
const PARTIAL_MS = 1500;     // the pause between one live answer and the next question
const SEGMENT_MS = 15000;    // a segment this long is frozen and a new one begins
const SEAM_MS = 1200;        // how far back from the end the quietest frame is looked for
const FRAME = 1024;          // ScriptProcessor grain: ~21ms at 48k
const BARS = 36;
const METER_MS = 80;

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

// form, input, errEl: the composer's <form>, its <textarea>, and the line under
// it. panel: the chat panel — the dictation view covers it, and is sized
// against it (never the viewport: on a desktop the chat is a side panel).
// onSend: the composer's own send. stt: whether the board has a transcription
// engine at all (from /api/config). Returns the button, or null only when the
// board has no engine.
//
// A browser with no `getUserMedia` still gets the button: it mounts, and the tap
// says why it cannot record. Returning null there left the captain's home-screen
// web app with a composer that silently had no microphone and no explanation.
export function mountMic({ form, input, errEl, stt, panel, onSend, partialMs = PARTIAL_MS, segmentMs = SEGMENT_MS }) {
  if (!stt || !form || !input) return null;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'chat-mic';
  btn.className = 'composer-attach composer-mic';
  btn.title = 'dictate — your words appear as you speak (Enter sends, Esc discards)';
  btn.textContent = '🎤';
  form.insertBefore(btn, input);

  const view = buildView(panel || form.parentNode);
  let state = 'idle';
  let take = null;   // { ctx, stream, src, proc, sink, frames, levels, rate, … }

  const say = (msg) => {
    if (!errEl) return;
    errEl.textContent = msg || '';
    errEl.hidden = !msg;
  };
  // The error is his to dismiss by carrying on typing, which is also the only
  // moment we can be sure he has read it.
  input.addEventListener('input', () => { if (errEl && !errEl.hidden) say(''); });

  // One door for every change of state: the reducer decides, and the button and
  // the view repaint from what it decided. False = the event meant nothing.
  function go(event) {
    const next = nextMicState(state, event, { intent: take && take.intent });
    if (next === state) return false;
    state = next;
    btn.dataset.state = state;
    btn.textContent = state === 'opening' ? '…' : '🎤';
    btn.className = 'composer-attach composer-mic' + (state === 'opening' ? ' busy' : '');
    view.paint(state);
    return true;
  }
  btn.dataset.state = state;

  // Stop listening, keep what was heard. The microphone indicator must not
  // outlive the utterance, so the tracks and the context go here — at the end of
  // the take, not when the engine has answered.
  function release(t) {
    if (t.partialTimer) { clearTimeout(t.partialTimer); t.partialTimer = null; }
    if (t.meterTimer) { clearInterval(t.meterTimer); t.meterTimer = null; }
    if (t.req) { try { t.req.abort(); } catch (e) {} t.req = null; }
    if (t.proc) { t.proc.onaudioprocess = null; try { t.proc.disconnect(); } catch (e) {} }
    if (t.src) { try { t.src.disconnect(); } catch (e) {} }
    if (t.sink) { try { t.sink.disconnect(); } catch (e) {} }
    if (t.stream) { for (const tr of t.stream.getTracks()) { try { tr.stop(); } catch (e) {} } t.stream = null; }
    if (t.ctx) { try { const p = t.ctx.close(); if (p && p.catch) p.catch(() => {}); } catch (e) {} t.ctx = null; }
    if (!t.ended) t.ended = Date.now();
  }

  // Let go of the take altogether: nothing of it reaches the page after this.
  function drop() {
    const t = take;
    take = null;
    if (t) release(t);
  }

  async function begin() {
    say('');
    if (!go('tap')) return;
    // Checked per tap rather than at mount: whether the browser hands out a
    // microphone at all is the answer he is owed when he taps, and `mediaDevices`
    // is simply absent — off https, and on some iOS home-screen web apps.
    const md = typeof navigator !== 'undefined' && navigator.mediaDevices;
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!md || !md.getUserMedia || !AC) {
      go('refused');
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
    };
    // Where the piece goes, read at the tap: a textarea keeps its selection
    // when it loses focus, and the view is about to take the focus away.
    t.at = { value: input.value || '', start: input.selectionStart, end: input.selectionEnd };
    take = t;
    // The context is made and resumed inside the tap, before the first await:
    // iOS starts one suspended, and only a gesture may wake it.
    try {
      t.ctx = new AC();
      const p = t.ctx.resume && t.ctx.resume();
      if (p && p.catch) p.catch(() => {});
    } catch (e) {
      drop(); go('refused');
      return say('the recorder refused: ' + why(e));
    }
    let stream;
    try {
      stream = await md.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch (e) {
      if (t !== take) return;
      drop(); go('refused');
      return say(e && e.name === 'NotAllowedError'
        ? 'microphone permission refused — allow it for this site, then tap again'
        : 'no microphone: ' + why(e));
    }
    // Escape landed while the permission prompt was up: the stream is nobody's.
    if (t !== take) { for (const tr of stream.getTracks()) { try { tr.stop(); } catch (e) {} } return; }
    try {
      t.stream = stream;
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
        t.levels.push(rmsDb(f));
      };
      t.src.connect(t.proc);
      t.proc.connect(t.sink);
      t.sink.connect(t.ctx.destination);   // a processor nobody listens to is never run
    } catch (e) {
      drop(); go('refused');
      return say('the recorder refused: ' + why(e));
    }
    // AirPods taken out, the input unplugged: what was heard is kept, and lands
    // in the composer as if he had pressed ■.
    const track = stream.getAudioTracks && stream.getAudioTracks()[0];
    if (track && track.addEventListener) track.addEventListener('ended', () => { if (t === take) finish('edit'); });

    t.started = Date.now();
    view.open(seam(t.at.value, t.at.start, t.at.end));
    go('ready');
    // The keyboard gives the screen back to the text (phone), and Enter stops
    // meaning "newline in the composer".
    try { input.blur(); } catch (e) {}
    try { view.root.focus(); } catch (e) {}
    meter(t);
    t.meterTimer = setInterval(() => meter(t), METER_MS);
    t.partialTimer = setTimeout(() => partial(t), partialMs);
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
    const req = t.req = abortable();
    try {
      text = await transcribe(t.frames.slice(t.cut, stop), t.rate, req && req.signal);
    } catch (e) { /* a preview that failed is a preview that did not update */ }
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
  async function finish(intent) {
    const t = take;
    if (!t || !go(intent)) return;
    t.intent = intent;
    release(t);
    meter(t);
    view.note('');
    let text;
    const req = t.req = abortable();
    try {
      // ended before the first frame arrived: there is nothing to ask about
      text = t.frames.length ? await transcribe(t.frames, t.rate, req && req.signal) : '';
    } catch (e) {
      if (t !== take) return;
      t.req = null;
      if (go('error')) view.note('transcription failed: ' + why(e) + ' — ↑ or ■ tries again, ✕ discards');
      return;
    }
    if (t !== take) return;          // ✕ landed while the engine was thinking
    t.req = null;
    if (!text || isPhantom(text, t.frames.length * t.frameMs)) {
      go('empty');
      take = null;
      view.close();
      return say('nothing was heard');
    }
    go('final');
    take = null;
    view.close();
    place(t, text, intent === 'edit');
    if (intent === 'send') {
      if (onSend) onSend();
      try { btn.focus(); } catch (e) {}
    }
  }

  function discard() {
    if (!go('discard')) return;
    drop();
    view.close();
    say('');
    try { btn.focus(); } catch (e) {}
  }

  // Into the composer where the caret was when he tapped, the caret left right
  // after the piece. If the box changed under the take (he typed while the
  // engine read the final), the place he saved is gone: the caret he has now is
  // the one that counts.
  function place(t, text, focus) {
    const now = input.value || '';
    const same = now === t.at.value;
    const r = insertAt(now, same ? t.at.start : input.selectionStart, same ? t.at.end : input.selectionEnd, text);
    input.value = r.value;
    try { input.setSelectionRange(r.caret, r.caret); } catch (e) {}
    if (focus) { try { input.focus(); } catch (e) {} }
    // The textarea grows with its content everywhere else it is written to.
    try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
  }

  btn.onclick = () => { if (micResting(state)) begin(); };
  view.send.onclick = () => finish('send');
  view.stop.onclick = () => {
    // Inside the tap, not after the engine answers: iOS raises the keyboard
    // only for a focus() it can trace to a gesture, and "ready to type" means
    // the keyboard is up when the text lands.
    if (state === 'recording' || state === 'failed') { try { input.focus(); } catch (e) {} }
    finish('edit');
  };
  view.discard.onclick = () => discard();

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
    if (e.target === view.stop || e.target === view.discard) return;
    swallow(e);
    if (e.repeat) return;            // the Enter that tapped 🎤, still held down
    finish('send');
  };
  if (document.addEventListener) document.addEventListener('keydown', onKey, true);

  return btn;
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

function abortable() { return typeof AbortController !== 'undefined' ? new AbortController() : null; }
function swallow(e) {
  if (e.preventDefault) e.preventDefault();
  if (e.stopPropagation) e.stopPropagation();
}
function why(e) { return String((e && e.message) || e); }

// ── the view ────────────────────────────────────────────────────────────────
// Built once, hidden, inside the chat panel. Four rows over the panel: a scrim,
// the status line, the text (never less than half the panel — app.css), and
// the controls where the composer's were.
const STATUS = { recording: 'listening', finalizing: 'transcribing…', failed: 'not transcribed' };

function buildView(panel) {
  const mk = (tag, cls, text) => {
    const n = document.createElement(tag);
    n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const action = (cls, glyph, caption, label) => {
    const b = mk('button', 'dict-btn ' + cls);
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.appendChild(mk('span', 'dict-ico', glyph));
    if (caption) b.appendChild(mk('span', 'dict-cap', caption));
    return b;
  };

  const root = mk('div', 'dict');
  root.id = 'chat-dictation';
  root.hidden = true;
  root.tabIndex = -1;
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', 'dictation');

  const head = mk('div', 'dict-head');
  const status = mk('span', 'dict-status', STATUS.recording);
  const time = mk('span', 'dict-clock', '0:00');
  const discard = action('dict-discard', '✕', null, 'discard (Esc)');
  head.appendChild(mk('span', 'dict-dot'));
  head.appendChild(status);
  head.appendChild(time);
  head.appendChild(discard);

  const text = mk('div', 'dict-text');
  text.setAttribute('aria-live', 'polite');
  const before = mk('span', 'dict-draft dict-before');
  const live = mk('span', 'dict-live');
  const caret = mk('span', 'dict-caret');
  const hint = mk('span', 'dict-hint', 'speak — your words appear here');
  const after = mk('span', 'dict-draft dict-after');
  text.appendChild(before);
  text.appendChild(live);
  text.appendChild(caret);
  text.appendChild(hint);
  text.appendChild(after);
  const note = mk('div', 'dict-note');
  note.hidden = true;

  const bar = mk('div', 'dict-bar');
  const stop = action('dict-stop', '■', 'edit', 'stop — finish it by typing');
  const send = action('dict-send', '↑', 'send', 'send now (Enter)');
  const wave = mk('div', 'dict-wave');
  wave.setAttribute('aria-hidden', 'true');
  const bars = [];
  for (let i = 0; i < BARS; i++) { const b = mk('span', 'dict-bar-i'); bars.push(b); wave.appendChild(b); }
  bar.appendChild(stop);
  bar.appendChild(wave);
  bar.appendChild(send);

  root.appendChild(mk('div', 'dict-scrim'));
  root.appendChild(head);
  root.appendChild(text);
  root.appendChild(note);
  root.appendChild(bar);
  if (panel && panel.appendChild) panel.appendChild(root);

  const scale = (b, v) => { if (b.style) b.style.transform = 'scaleY(' + v.toFixed(2) + ')'; };
  // The spot the words are arriving at stays in sight, with what follows it
  // below: in a long draft that spot is not the bottom of the box.
  const follow = () => { text.scrollTop = Math.max(0, (caret.offsetTop || 0) - (text.clientHeight || 0) * 0.6); };
  let empty = true;
  return {
    root, send, stop, discard, textEl: text,
    // s: the composer's text either side of the caret (seam()) — shown dimmed
    // around the live words, because that is the message ↑ will send.
    open(s) {
      before.textContent = s.before + s.lead;
      after.textContent = s.trail + s.after;
      empty = !s.before && !s.after;
      live.textContent = '';
      hint.hidden = !empty;
      note.hidden = true; note.textContent = '';
      time.textContent = '0:00';
      for (const b of bars) scale(b, 0.08);
      root.hidden = false;
      follow();
    },
    close() { root.hidden = true; },
    paint(state) {
      root.dataset.state = state;
      if (STATUS[state]) status.textContent = STATUS[state];
      const busy = state === 'finalizing';
      send.disabled = busy;
      stop.disabled = busy;
    },
    text(t) {
      live.textContent = t;
      hint.hidden = !empty || !!t;
      follow();
    },
    time(t) { if (time.textContent !== t) time.textContent = t; },
    note(msg) { note.textContent = msg || ''; note.hidden = !msg; },
    // newest bar on the right, the row filling from there
    wave(levels) {
      const off = BARS - levels.length;
      for (let i = 0; i < BARS; i++) scale(bars[i], i < off ? 0.08 : levels[i - off]);
    },
  };
}
