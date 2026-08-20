import {
  PairPayload,
  PROTOCOL_VERSION,
  ServerMessage,
  type Cap,
  type ServerMessage as ServerMsg,
} from '@ic/protocol';

/**
 * Phone client.
 *
 * Read at arm's length, mid-sentence, by someone who is talking: large type,
 * one idea per block, no chrome. The first line appears the moment it exists.
 * The recording indicator can never be dismissed.
 *
 * Three capture routes, and only these three, because of what a phone browser
 * actually allows:
 *  - Laptop screen  (the host captures itself on request - the phone has no
 *    getDisplayMedia at all, so this is the ONLY way to a screen)
 *  - Phone mic      (streamed to the host, for when the phone is the better-placed
 *    microphone - across a table from the interviewer)
 *  - Answer now     (manual trigger)
 *
 * No camera button and no "primary" tier badge - both removed at the user's
 * request. Only the laptop's active screen is ever the visual source.
 */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let ws: WebSocket | null = null;
let reconnectDelay = 500;
let currentAnswerId: string | null = null;
let sawFirstDelta = false;
const acc = { quick: '', points: '', code: '', detail: '' };

// -----------------------------------------------------------------------------
// pairing
// -----------------------------------------------------------------------------

/**
 * The pair token arrives in the URL fragment. Fragments are never sent to a
 * server, so it cannot land in an access log or a Referer header. Stripped
 * from the address bar the moment it is read.
 */
function readPairPayload(): PairPayload | null {
  const raw = location.hash.slice(1);
  if (!raw) return null;
  try {
    const parsed = PairPayload.parse(JSON.parse(decodeURIComponent(raw)));
    history.replaceState(null, '', location.pathname);
    return parsed;
  } catch {
    return null;
  }
}

async function pair(payload: PairPayload): Promise<boolean> {
  const res = await fetch('/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: payload.t }),
    credentials: 'same-origin',
  });
  if (res.ok) return true;
  const body = (await res.json().catch(() => ({}))) as { reason?: string };
  const msg: Record<string, string> = {
    expired: 'That code expired. Generate a new one on the laptop.',
    used: 'That code was already used. Generate a new one.',
    rate_limited: 'Too many attempts. Wait a minute, then generate a new code.',
    unknown: 'That code was not recognised. Generate a new one.',
  };
  $('pairMsg').textContent = msg[body.reason ?? 'unknown'] ?? 'Pairing failed.';
  $('retry').classList.remove('hidden');
  return false;
}

// -----------------------------------------------------------------------------
// capabilities
// -----------------------------------------------------------------------------

async function detectCaps(): Promise<Cap[]> {
  const caps: Cap[] = ['display'];
  // On a plain-HTTP LAN origin navigator.mediaDevices is undefined, so this is
  // a real check. Camera is deliberately NOT advertised - the phone is a mic
  // and a screen, not a camera, in this build.
  if (!navigator.mediaDevices?.getUserMedia) return caps;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    if (devices.some((d) => d.kind === 'audioinput')) caps.push('mic');
  } catch {
    /* permissions not granted yet; advertise display only */
  }
  return caps;
}

// -----------------------------------------------------------------------------
// socket
// -----------------------------------------------------------------------------

let seq = 0;
function send(msg: Record<string, unknown>): void {
  if (ws?.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ v: PROTOCOL_VERSION, seq: seq++, ts: Date.now(), ...msg }));
}

async function connect(): Promise<void> {
  ws = new WebSocket(`wss://${location.host}/?v=${PROTOCOL_VERSION}`);

  ws.onopen = async () => {
    reconnectDelay = 500;
    $('pairing').classList.add('hidden');
    $('live').classList.remove('hidden');
    $('bar').classList.remove('hidden');
    send({
      t: 'device.hello',
      name: deviceName(),
      platform: /android/i.test(navigator.userAgent)
        ? 'android'
        : /iphone|ipad/i.test(navigator.userAgent)
          ? 'ios'
          : 'unknown',
      caps: await detectCaps(),
      indicatorMounted: true,
    });
  };

  ws.onmessage = (ev) => {
    let msg: ServerMsg;
    try {
      msg = ServerMessage.parse(JSON.parse(ev.data as string));
    } catch {
      return; // never render unvalidated input
    }
    handle(msg);
  };

  ws.onclose = () => {
    setRecording(null);
    stopMic(); // a dropped socket must not leave the mic capturing to nowhere
    // Exponential backoff, capped. A phone waking from a locked screen
    // reconnects on the first attempt; a host that is gone is not hammered.
    setTimeout(() => void connect(), reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
  };

  ws.onerror = () => ws?.close();
}

function deviceName(): string {
  const ua = navigator.userAgent;
  if (/android/i.test(ua)) return 'Android phone';
  if (/iphone/i.test(ua)) return 'iPhone';
  if (/ipad/i.test(ua)) return 'iPad';
  return 'Browser';
}

// -----------------------------------------------------------------------------
// rendering
// -----------------------------------------------------------------------------

let recTimer: number | null = null;

function setRecording(
  state: { recording: boolean; channels: string[]; startedAt: number | null } | null,
): void {
  const bar = $('rec');
  const text = $('recText');
  const time = $('recTime');
  if (recTimer) {
    clearInterval(recTimer);
    recTimer = null;
  }

  if (!state) {
    // Socket down. Amber and honest - never blank, because blank reads as
    // "not recording" and that would be a lie.
    bar.className = 'rec unknown';
    text.textContent = 'Disconnected — recording state unknown';
    time.textContent = '';
    return;
  }
  if (!state.recording) {
    bar.className = 'rec off';
    text.textContent = 'Not recording';
    time.textContent = '';
    return;
  }
  bar.className = 'rec on';
  const label = state.channels
    .map(
      (c) =>
        ({ system_audio: 'call audio', host_mic: 'laptop mic', device_mic: 'phone mic' })[c] ?? c,
    )
    .join(' + ');
  text.textContent = `Recording ${label}`;
  const started = state.startedAt ?? Date.now();
  const tick = () => {
    const s = Math.floor((Date.now() - started) / 1000);
    time.textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };
  tick();
  recTimer = window.setInterval(tick, 1000);
}

function setPending(label: string): void {
  // A button that appears to do nothing is indistinguishable from a broken
  // build. Show intent immediately, before any round trip.
  $('question').textContent = label;
  $('question').classList.remove('muted');
  $('quick').textContent = '';
  $('points').innerHTML = '';
  $('codeWrap').classList.add('hidden');
  $('detailWrap').classList.add('hidden');
  $('quick').classList.add('thinking');
}

function resetAnswer(question: string): void {
  acc.quick = acc.points = acc.code = acc.detail = '';
  $('question').textContent = question;
  $('question').classList.remove('muted');
  $('quick').textContent = '';
  $('quick').classList.remove('thinking');
  $('points').innerHTML = '';
  $('code').textContent = '';
  $('detail').textContent = '';
  $('codeWrap').classList.add('hidden');
  $('detailWrap').classList.add('hidden');
}

function renderSections(): void {
  $('quick').textContent = acc.quick.trim();

  const items = acc.points
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter(Boolean);
  $('points').innerHTML = items.map((i) => `<li>${escapeHtml(i)}</li>`).join('');

  const fence = /```([\w+-]*)\r?\n([\s\S]*?)(?:```|$)/.exec(acc.code);
  const source = fence ? fence[2]! : acc.code;
  if (source.trim()) {
    $('codeWrap').classList.remove('hidden');
    $('codeLang').textContent = (fence?.[1] || 'code').toLowerCase();
    $('code').textContent = source.replace(/\s+$/, '');
  }

  if (acc.detail.trim()) {
    $('detailWrap').classList.remove('hidden');
    $('detail').textContent = acc.detail.trim();
  }
}

function handle(msg: ServerMsg): void {
  switch (msg.t) {
    case 'consent.state':
      setRecording({ recording: msg.recording, channels: msg.channels, startedAt: msg.startedAt });
      break;

    case 'transcript.segment': {
      const el = document.createElement('div');
      el.className = `line ${msg.source === 'system_audio' ? 'them' : 'me'}`;
      el.textContent = msg.text;
      $('transcript').prepend(el);
      while ($('transcript').childElementCount > 12) $('transcript').lastElementChild?.remove();
      break;
    }

    case 'answer.start':
      currentAnswerId = msg.answerId;
      sawFirstDelta = false;
      resetAnswer(msg.question);
      // Hold a thinking pulse until the first token. A vision answer is ~4s to
      // first token, and a blank body during that gap reads as a dead button
      // and gets re-pressed - which used to abort the very answer being awaited.
      $('quick').textContent = msg.model === 'reading screenshot' ? 'Reading the screen…' : 'Thinking…';
      $('quick').classList.add('thinking');
      break;

    case 'answer.delta': {
      if (msg.answerId !== currentAnswerId) break;
      if (!sawFirstDelta) {
        sawFirstDelta = true;
        $('quick').textContent = '';
        $('quick').classList.remove('thinking');
      }
      // The section is an explicit field now, not packed into the text.
      if (msg.section in acc) {
        acc[msg.section] += msg.text;
        renderSections();
      }
      break;
    }

    case 'answer.end':
      // answerId 'none' is a host-side refusal that never had a start event,
      // so it must NOT be filtered out by the id check.
      if (msg.answerId !== 'none' && msg.answerId !== currentAnswerId) break;
      $('quick').classList.remove('thinking');
      if (msg.reason === 'rate_limited') {
        $('question').textContent = 'Rate limited';
        $('quick').textContent = msg.detail ?? 'Try again in a moment.';
      } else if (msg.reason === 'error') {
        $('question').textContent = 'Could not answer';
        $('quick').textContent = msg.detail ?? 'Something went wrong.';
      } else if (msg.reason === 'superseded' && !sawFirstDelta) {
        // Aborted before any text arrived. Say so rather than leaving the
        // question hanging over an empty body - that was the blank screen.
        $('quick').textContent = 'Replaced by a newer request.';
      }
      break;

    case 'ping':
      send({ t: 'pong' });
      break;

    case 'error':
      $('pairMsg').textContent = msg.message;
      if (msg.fatal) {
        stopMic();
        $('live').classList.add('hidden');
        $('bar').classList.add('hidden');
        $('pairing').classList.remove('hidden');
        ws?.close();
      }
      break;
  }
}

// -----------------------------------------------------------------------------
// phone microphone -> streamed to the host
// -----------------------------------------------------------------------------

let micStream: MediaStream | null = null;
let micCtx: AudioContext | null = null;
let micNode: AudioWorkletNode | null = null;

const MIC_WORKLET = `
class Tap extends AudioWorkletProcessor {
  constructor(){ super(); this.buf = new Float32Array(320); this.n = 0; }
  process(inputs){
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i=0;i<ch.length;i++){
      this.buf[this.n++] = ch[i];
      if (this.n === 320){
        const out = new Int16Array(320);
        for (let j=0;j<320;j++){ const s = Math.max(-1, Math.min(1, this.buf[j])); out[j] = s<0 ? s*0x8000 : s*0x7fff; }
        this.port.postMessage(out.buffer, [out.buffer]);
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor('tap', Tap);
`;

async function startMic(): Promise<void> {
  if (micStream) return;
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (e) {
    setPending(`Microphone unavailable: ${e instanceof Error ? e.message : e}`);
    micStream = null;
    return;
  }

  // 16 kHz to match the host pipeline. An ignored sampleRate would ship audio
  // at the wrong speed and Whisper would transcribe nonsense with no error.
  micCtx = new AudioContext({ sampleRate: 16_000 });
  const blob = new Blob([MIC_WORKLET], { type: 'application/javascript' });
  const url = URL.createObjectURL(blob);
  await micCtx.audioWorklet.addModule(url);
  URL.revokeObjectURL(url);

  send({ t: 'audio.start', sampleRate: 16_000 });

  const src = micCtx.createMediaStreamSource(micStream);
  micNode = new AudioWorkletNode(micCtx, 'tap', { numberOfInputs: 1, numberOfOutputs: 0 });
  // Raw binary PCM on the same socket - no per-frame JSON envelope. 50 frames a
  // second, so wrapping each would triple the bytes for nothing.
  micNode.port.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(ev.data);
  };
  src.connect(micNode);

  $('micBtn').textContent = 'Stop phone mic';
  $('micBtn').classList.add('active');
}

function stopMic(): void {
  if (!micStream) return;
  send({ t: 'audio.stop' });
  micStream.getTracks().forEach((t) => t.stop());
  micNode?.disconnect();
  void micCtx?.close();
  micStream = null;
  micNode = null;
  micCtx = null;
  $('micBtn').textContent = 'Use phone mic';
  $('micBtn').classList.remove('active');
}

// -----------------------------------------------------------------------------
// buttons
// -----------------------------------------------------------------------------

$('micBtn').addEventListener('click', () => {
  if (micStream) stopMic();
  else void startMic();
});

$('shotBtn').addEventListener('click', () => {
  // Remote shutter: the LAPTOP screenshots itself and solves what is on it, so
  // your hands never move to the laptop keyboard. The phone cannot screenshot
  // its own screen - Android Chrome has no getDisplayMedia.
  if (ws?.readyState !== WebSocket.OPEN) {
    setPending('Not connected to the laptop.');
    return;
  }
  setPending('Capturing the laptop screen…');
  send({ t: 'answer.request', withFrame: true });
});

$('askBtn').addEventListener('click', () => {
  if (ws?.readyState !== WebSocket.OPEN) {
    setPending('Not connected to the laptop.');
    return;
  }
  setPending('Thinking…');
  send({ t: 'answer.request', withFrame: false });
});

$('retry').addEventListener('click', () => location.reload());
$('copyCode').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('code').textContent ?? '');
  const b = $('copyCode');
  b.textContent = 'Copied';
  setTimeout(() => (b.textContent = 'Copy'), 1200);
});

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

void (async () => {
  const payload = readPairPayload();
  if (payload && !(await pair(payload))) return;
  // No payload means an existing session cookie may still be valid; the socket
  // upgrade rejects it if not.
  await connect();
})();
