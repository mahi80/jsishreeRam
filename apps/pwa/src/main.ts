import {
  PairPayload,
  PROTOCOL_VERSION,
  ServerMessage,
  type Cap,
  type ServerMessage as ServerMsg,
} from '@ic/protocol';

/**
 * Phone client - a chat interface for a live interview.
 *
 * The thread carries three kinds of message: the interviewer's DETECTED
 * questions, the copilot's streamed ANSWERS, and YOUR typed interjections. A
 * thin ticker above it shows raw speech-to-text as it arrives, so you can see
 * it is listening in real time without cluttering the conversation.
 *
 * Read at arm's length, mid-sentence, by someone who is talking. Two rules that
 * follow from that and are easy to break:
 *  - The composer NEVER auto-focuses. Popping the keyboard would cover the
 *    answer at the exact moment a live question needs reading.
 *  - Auto-scroll only when already near the bottom. Yanking the view down while
 *    you are reading an earlier answer is worse than a stale scroll position.
 *
 * Three capture routes, because of what a phone browser actually allows:
 *  - Laptop screen (the host screenshots itself; the phone has no getDisplayMedia)
 *  - Phone mic     (streamed to the host when the phone is better placed)
 *  - Answer that / typed question (manual triggers)
 */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let ws: WebSocket | null = null;
let reconnectDelay = 500;

// -----------------------------------------------------------------------------
// pairing
// -----------------------------------------------------------------------------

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
// capabilities + socket
// -----------------------------------------------------------------------------

async function detectCaps(): Promise<Cap[]> {
  const caps: Cap[] = ['display'];
  if (!navigator.mediaDevices?.getUserMedia) return caps;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    if (devices.some((d) => d.kind === 'audioinput')) caps.push('mic');
  } catch {
    /* permissions not granted yet; advertise display only */
  }
  return caps;
}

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
    stopMic();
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
// recording indicator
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

// -----------------------------------------------------------------------------
// the thread
// -----------------------------------------------------------------------------

interface AnswerView {
  answerId: string;
  root: HTMLElement;
  quick: HTMLElement;
  points: HTMLUListElement;
  codeWrap: HTMLElement;
  codeLang: HTMLElement;
  code: HTMLElement;
  detailWrap: HTMLDetailsElement;
  detail: HTMLElement;
  acc: { quick: string; points: string; code: string; detail: string };
  sawDelta: boolean;
}

let current: AnswerView | null = null;
/** Text we optimistically showed as a "You" bubble, to dedupe the echo. */
let pendingYou: string | null = null;

/** Within ~120px of the bottom counts as "following along". */
function nearBottom(): boolean {
  const el = document.scrollingElement ?? document.documentElement;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 140;
}

function scrollToBottom(): void {
  const el = document.scrollingElement ?? document.documentElement;
  el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  $('jump').classList.add('hidden');
}

/** Append a node, following the conversation only if already at the bottom. */
function appendMsg(node: HTMLElement): void {
  const follow = nearBottom();
  $('thread').appendChild(node);
  if (follow) scrollToBottom();
  else $('jump').classList.remove('hidden');
}

function bubble(kind: 'question' | 'you' | 'shot', who: string, text: string): void {
  const el = document.createElement('div');
  el.className = `msg ${kind}`;
  el.innerHTML = `<span class="who">${escapeHtml(who)}</span>${escapeHtml(text)}`;
  appendMsg(el);
}

function newAnswer(answerId: string): AnswerView {
  const root = document.createElement('div');
  root.className = 'msg answer';
  root.innerHTML = `
    <div class="quick thinking">Thinking…</div>
    <ul class="points"></ul>
    <div class="code-wrap hidden">
      <div class="code-head"><span class="code-lang">code</span><button type="button" class="copy">Copy</button></div>
      <pre class="code"></pre>
    </div>
    <details class="detail hidden"><summary>More detail</summary><div class="detail-body"></div></details>`;
  appendMsg(root);

  const view: AnswerView = {
    answerId,
    root,
    quick: root.querySelector('.quick')!,
    points: root.querySelector('.points')!,
    codeWrap: root.querySelector('.code-wrap')!,
    codeLang: root.querySelector('.code-lang')!,
    code: root.querySelector('.code')!,
    detailWrap: root.querySelector('.detail')!,
    detail: root.querySelector('.detail-body')!,
    acc: { quick: '', points: '', code: '', detail: '' },
    sawDelta: false,
  };
  root.querySelector('.copy')!.addEventListener('click', async () => {
    await navigator.clipboard.writeText(view.code.textContent ?? '');
    const b = root.querySelector('.copy')!;
    b.textContent = 'Copied';
    setTimeout(() => (b.textContent = 'Copy'), 1200);
  });
  return view;
}

function renderAnswer(v: AnswerView): void {
  v.quick.textContent = v.acc.quick.trim();

  const items = v.acc.points
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter(Boolean);
  v.points.innerHTML = items.map((i) => `<li>${escapeHtml(i)}</li>`).join('');

  const fence = /```([\w+-]*)\r?\n([\s\S]*?)(?:```|$)/.exec(v.acc.code);
  const source = fence ? fence[2]! : v.acc.code;
  if (source.trim()) {
    v.codeWrap.classList.remove('hidden');
    v.codeLang.textContent = (fence?.[1] || 'code').toLowerCase();
    v.code.textContent = source.replace(/\s+$/, '');
  }
  if (v.acc.detail.trim()) {
    v.detailWrap.classList.remove('hidden');
    v.detail.textContent = v.acc.detail.trim();
  }
  if (nearBottom()) scrollToBottom();
}

// A short rolling ticker of raw speech, so STT is visibly live.
const tickerLines: string[] = [];
function pushTicker(who: 'Them' | 'You', text: string): void {
  tickerLines.push(`${who}: ${text}`);
  while (tickerLines.length > 2) tickerLines.shift();
  $('ticker').innerHTML = tickerLines.map((l) => `<div>${escapeHtml(l)}</div>`).join('');
}

function handle(msg: ServerMsg): void {
  switch (msg.t) {
    case 'consent.state':
      setRecording({ recording: msg.recording, channels: msg.channels, startedAt: msg.startedAt });
      break;

    case 'transcript.segment':
      pushTicker(msg.source === 'system_audio' ? 'Them' : 'You', msg.text);
      break;

    case 'answer.start': {
      // The frame path sends two starts (a "reading screenshot" placeholder,
      // then the real model) with the SAME id - only build one bubble.
      if (current?.answerId === msg.answerId) break;

      const q = msg.question.trim();
      if (msg.triggeredBy === 'frame') {
        bubble('shot', 'Screenshot', q || 'Solve what is on screen');
      } else if (msg.triggeredBy === 'manual' && pendingYou && q === pendingYou) {
        // We already showed this as a "You" bubble when you pressed send.
        pendingYou = null;
      } else {
        bubble('question', msg.triggeredBy === 'manual' ? 'You' : 'Interviewer', q);
      }

      current = newAnswer(msg.answerId);
      if (msg.model === 'reading screenshot') current.quick.textContent = 'Reading the screen…';
      break;
    }

    case 'answer.delta': {
      if (!current || msg.answerId !== current.answerId) break;
      if (!current.sawDelta) {
        current.sawDelta = true;
        current.quick.classList.remove('thinking');
        current.quick.textContent = '';
      }
      if (msg.section in current.acc) {
        current.acc[msg.section] += msg.text;
        renderAnswer(current);
      }
      break;
    }

    case 'answer.end': {
      // answerId 'none' is a host-side refusal that never had a start event -
      // surface it as a fresh error bubble rather than dropping it.
      if (msg.answerId === 'none') {
        if (msg.detail) bubble('shot', 'Copilot', msg.detail);
        break;
      }
      if (!current || msg.answerId !== current.answerId) break;
      current.quick.classList.remove('thinking');
      if (msg.reason === 'rate_limited') {
        current.quick.textContent = current.sawDelta
          ? current.acc.quick.trim()
          : (msg.detail ?? 'Rate limited — try again in a moment.');
      } else if (msg.reason === 'error') {
        current.quick.textContent = current.sawDelta
          ? current.acc.quick.trim()
          : (msg.detail ?? 'Could not answer.');
      } else if (msg.reason === 'superseded' && !current.sawDelta) {
        // Aborted before any text arrived: drop the empty bubble entirely
        // rather than leaving a hollow "Thinking…" in the thread.
        current.root.remove();
      }
      current = null;
      break;
    }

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
// phone microphone -> streamed to the host  (unchanged pipeline)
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
    bubble('shot', 'Copilot', `Microphone unavailable: ${e instanceof Error ? e.message : e}`);
    micStream = null;
    return;
  }

  micCtx = new AudioContext({ sampleRate: 16_000 });
  const blob = new Blob([MIC_WORKLET], { type: 'application/javascript' });
  const url = URL.createObjectURL(blob);
  await micCtx.audioWorklet.addModule(url);
  URL.revokeObjectURL(url);

  send({ t: 'audio.start', sampleRate: 16_000 });

  const src = micCtx.createMediaStreamSource(micStream);
  micNode = new AudioWorkletNode(micCtx, 'tap', { numberOfInputs: 1, numberOfOutputs: 0 });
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
  $('micBtn').textContent = 'Phone mic';
  $('micBtn').classList.remove('active');
}

// -----------------------------------------------------------------------------
// composer + actions
// -----------------------------------------------------------------------------

function notConnected(): boolean {
  if (ws?.readyState === WebSocket.OPEN) return false;
  bubble('shot', 'Copilot', 'Not connected to the laptop.');
  return true;
}

$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('composerInput') as HTMLInputElement;
  const text = input.value.trim();
  if (!text) return;
  if (notConnected()) return;

  // Optimistic "You" bubble; the matching answer.start echo is deduped.
  bubble('you', 'You', text);
  pendingYou = text;
  input.value = '';
  input.blur(); // dismiss the keyboard so the streamed answer is visible
  send({ t: 'answer.request', withFrame: false, question: text });
});

$('shotBtn').addEventListener('click', () => {
  if (notConnected()) return;
  send({ t: 'answer.request', withFrame: true });
});

$('askBtn').addEventListener('click', () => {
  // Answer the interviewer's last utterance without typing.
  if (notConnected()) return;
  send({ t: 'answer.request', withFrame: false });
});

$('micBtn').addEventListener('click', () => {
  if (micStream) stopMic();
  else void startMic();
});

$('jump').addEventListener('click', scrollToBottom);
$('retry').addEventListener('click', () => location.reload());

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

void (async () => {
  const payload = readPairPayload();
  if (payload && !(await pair(payload))) return;
  await connect();
})();
