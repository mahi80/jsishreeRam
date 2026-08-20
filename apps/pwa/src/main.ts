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
 * Design constraints that are not negotiable here:
 *  - It is read at arm's length, mid-sentence, by someone who is talking. Large
 *    type, one idea per block, no chrome competing for attention.
 *  - The first line must appear as soon as it exists, so sections render
 *    progressively rather than waiting for a complete answer.
 *  - The recording indicator can never be dismissed or hidden.
 */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let ws: WebSocket | null = null;
let reconnectDelay = 500;
let currentAnswerId: string | null = null;
const acc = { quick: '', points: '', code: '', detail: '' };

// -----------------------------------------------------------------------------
// pairing
// -----------------------------------------------------------------------------

/**
 * The pair token arrives in the URL fragment. Fragments are never sent to a
 * server, so it cannot end up in an access log or a Referer header. It is
 * stripped from the address bar the moment it is read.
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
  // On a plain-HTTP LAN origin navigator.mediaDevices is undefined outright,
  // so this is a real check, not a formality.
  if (!navigator.mediaDevices?.getUserMedia) return caps;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    if (devices.some((d) => d.kind === 'videoinput')) caps.push('camera');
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
  const url = `wss://${location.host}/?v=${PROTOCOL_VERSION}`;
  ws = new WebSocket(url);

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
    // Exponential backoff, capped. A phone that wakes from a locked screen
    // reconnects on the first attempt; a host that is genuinely gone should
    // not be hammered.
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

function setRecording(state: { recording: boolean; channels: string[]; startedAt: number | null } | null): void {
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
    .map((c) => ({ system_audio: 'call audio', host_mic: 'laptop mic', device_mic: 'phone mic' })[c] ?? c)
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

function resetAnswer(question: string, tier: string, degraded: boolean): void {
  acc.quick = acc.points = acc.code = acc.detail = '';
  $('question').textContent = question;
  $('question').classList.remove('muted');
  $('quick').textContent = '';
  $('points').innerHTML = '';
  $('code').textContent = '';
  $('detail').textContent = '';
  $('codeWrap').classList.add('hidden');
  $('detailWrap').classList.add('hidden');
  $('quick').classList.remove('thinking');
  const badge = $('tierBadge');
  badge.textContent = degraded ? `${tier} · fast mode` : tier;
  badge.className = `tier ${degraded ? 'degraded' : ''}`;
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
      resetAnswer(msg.question, msg.tier, msg.degraded);
      break;

    case 'answer.delta': {
      if (msg.answerId !== currentAnswerId) break;
      // Wire format: " <section> <text>"
      const parts = msg.text.split(' ');
      const section = parts[1] as keyof typeof acc;
      const text = parts.slice(2).join(' ');
      if (section in acc) {
        acc[section] += text;
        renderSections();
      }
      break;
    }

    case 'answer.end':
      // answerId 'none' is a host-side refusal that never had a start event,
      // so it must NOT be filtered out by the id check below.
      if (msg.answerId !== 'none' && msg.answerId !== currentAnswerId) break;
      $('quick').classList.remove('thinking');
      if (msg.reason === 'rate_limited') {
        $('question').textContent = 'Rate limited';
        $('quick').textContent = msg.detail ?? 'Try again in a moment.';
      } else if (msg.reason === 'error') {
        $('question').textContent = 'Could not answer';
        $('quick').textContent = msg.detail ?? 'Something went wrong.';
      }
      break;

    case 'capture.request':
      if (msg.source === 'camera') void openCamera(msg.id, msg.deadlineMs);
      break;

    case 'ping':
      send({ t: 'pong' });
      break;

    case 'error':
      $('pairMsg').textContent = msg.message;
      if (msg.fatal) {
        $('live').classList.add('hidden');
        $('bar').classList.add('hidden');
        $('pairing').classList.remove('hidden');
        ws?.close();
      }
      break;
  }
}

// -----------------------------------------------------------------------------
// camera
// -----------------------------------------------------------------------------

let camStream: MediaStream | null = null;
let camRequestId: string | null = null;

async function openCamera(requestId: string | null, _deadlineMs = 8000): Promise<void> {
  camRequestId = requestId;
  try {
    // Measured on the target phone: stream 2180ms, first frame 2267ms. That is
    // why the host allows ~8s rather than the 2.5s a desk test would suggest -
    // a shorter deadline expires on camera warm-up, not on the human.
    camStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 } },
    });
  } catch {
    $('quick').textContent = 'Camera unavailable. Check permissions.';
    return;
  }
  const v = $('cam') as HTMLVideoElement;
  v.srcObject = camStream;
  await v.play().catch(() => undefined);
  $('camModal').classList.remove('hidden');
}

function closeCamera(): void {
  camStream?.getTracks().forEach((t) => t.stop());
  camStream = null;
  $('camModal').classList.add('hidden');
}

async function shoot(): Promise<void> {
  const v = $('cam') as HTMLVideoElement;
  // Clamp the LONGER edge: the rear camera returns portrait (measured
  // 824x1920), so clamping width would upscale rather than shrink it.
  const longest = Math.max(v.videoWidth, v.videoHeight);
  const ratio = Math.min(1, 1280 / longest);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(v.videoWidth * ratio);
  canvas.height = Math.round(v.videoHeight * ratio);
  canvas.getContext('2d')!.drawImage(v, 0, 0, canvas.width, canvas.height);

  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.8));
  if (!blob || ws?.readyState !== WebSocket.OPEN) return closeCamera();

  const buf = await blob.arrayBuffer();
  // Header first, bytes in the following binary frame. Base64 inside JSON
  // would inflate this by a third and push it through the string parser.
  send({
    t: 'capture.result',
    id: camRequestId ?? `cam_${Date.now()}`,
    kind: 'frame',
    mime: 'image/jpeg',
    bytes: buf.byteLength,
    width: canvas.width,
    height: canvas.height,
  });
  ws.send(buf);
  closeCamera();
}

// -----------------------------------------------------------------------------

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

$('askBtn').addEventListener('click', () => {
  if (ws?.readyState !== WebSocket.OPEN) {
    setPending('Not connected to the laptop.');
    return;
  }
  setPending('Thinking…');
  send({ t: 'answer.request', withFrame: false });
});
/**
 * Remote shutter. The phone asks the LAPTOP to screenshot itself and solve
 * what is on it, so your hands never move to the laptop keyboard mid-call.
 * The phone cannot screenshot its own screen - Android Chrome has no
 * getDisplayMedia - so this is the only way to get a screen into the model
 * without touching the machine being shared.
 */
$('shotBtn').addEventListener('click', () => {
  if (ws?.readyState !== WebSocket.OPEN) {
    setPending('Not connected to the laptop.');
    return;
  }
  setPending('Capturing the laptop screen…');
  send({ t: 'answer.request', withFrame: true });
});

$('camBtn').addEventListener('click', () => void openCamera(null));
$('camCancel').addEventListener('click', closeCamera);
$('camShoot').addEventListener('click', () => void shoot());
$('copyCode').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('code').textContent ?? '');
  const b = $('copyCode');
  b.textContent = 'Copied';
  setTimeout(() => (b.textContent = 'Copy'), 1200);
});
$('retry').addEventListener('click', () => location.reload());

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

void (async () => {
  const payload = readPairPayload();
  if (payload && !(await pair(payload))) return;
  // No payload means an existing session cookie may still be valid; the socket
  // upgrade will reject it if not.
  await connect();
})();
