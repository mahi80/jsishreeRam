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
/** Backoff for the NEXT attempt; reset the moment a socket opens. */
let reconnectDelay = 500;
let reconnectTimer: number | null = null;
/** A socket that never opens (dead Wi-Fi, captive portal) must not hang. */
const CONNECT_TIMEOUT_MS = 12_000;
/** The host pings every 10 s. Four misses means the socket is dead, not slow. */
const STALE_AFTER_MS = 40_000;
let connecting = false;
/** Refreshed by every inbound frame - the only proof this socket still works. */
let lastRxAt = 0;
/** Only the pre-ticket phase is bounded; a paired phone retries indefinitely. */
let preTicketRetries = 0;

/**
 * Relay transport state. Null on the LAN, where the phone talks to the host
 * directly; set when the pairing payload carried a relay origin and room. The
 * join token is one-use, so it is swapped for a reconnect ticket the moment the
 * relay hands one over - a reload or a dropped Wi-Fi then resumes the same
 * device instead of asking for another scan.
 */
let relay: { room: string; token?: string; ticket?: string } | null = null;
let relayEnded = false;

const TICKET_KEY_PREFIX = 'ic.relay.ticket.';
const ROOM_KEY = 'ic.relay.room';

function rememberTicket(room: string, ticket: string): void {
  if (!relay) return;
  relay = { room, ticket };
  try {
    sessionStorage.setItem(TICKET_KEY_PREFIX + room, ticket);
  } catch {
    /* private mode; the in-memory ticket still covers a dropped socket */
  }
}

/**
 * A reload loses the fragment - readPairPayload strips it so the token is not
 * left in the address bar - so the room has to be remembered separately for a
 * resumed session to know where to reconnect.
 */
function rememberRoom(room: string): void {
  try {
    sessionStorage.setItem(ROOM_KEY, room);
  } catch {
    /* private mode; a reload will need a new scan */
  }
}

function savedRelay(): { room: string; ticket: string } | null {
  try {
    const room = sessionStorage.getItem(ROOM_KEY);
    const ticket = room ? sessionStorage.getItem(TICKET_KEY_PREFIX + room) : null;
    return room && ticket ? { room, ticket } : null;
  } catch {
    return null;
  }
}

function forgetTicket(room: string): void {
  try {
    sessionStorage.removeItem(TICKET_KEY_PREFIX + room);
    if (sessionStorage.getItem(ROOM_KEY) === room) sessionStorage.removeItem(ROOM_KEY);
  } catch {
    /* ignore */
  }
}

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
  const raw = JSON.stringify({ v: PROTOCOL_VERSION, seq: seq++, ts: Date.now(), ...msg });
  // The relay never reads the app protocol: it carries the frame verbatim in a
  // `{k:'d', p}` envelope and forwards it to the host.
  ws.send(relay ? JSON.stringify({ k: 'd', p: raw }) : raw);
}

function sendBinary(buf: ArrayBuffer): void {
  if (ws?.readyState !== WebSocket.OPEN) return;
  if (!relay) {
    ws.send(buf);
    return;
  }
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  ws.send(JSON.stringify({ k: 'd', p: btoa(bin), b: true }));
}

/** Relay refusal: put the pairing screen back with an explanation. */
function pairingFailed(message: string): void {
  setRecording(null);
  $('live').classList.add('hidden');
  $('bar').classList.add('hidden');
  $('pairing').classList.remove('hidden');
  $('pairMsg').textContent = message;
  $('retry').classList.remove('hidden');
}

/** The relay ended this socket on purpose; say why on the pairing screen. */
function endRelaySession(code: number): void {
  setRecording(null);
  stopMic();
  retireCurrent('Connection dropped — this answer is incomplete.');
  if (code === 4002) {
    pairingFailed('This phone was opened in another tab. Close one of them.');
    return;
  }
  if (relay && code === 4003) {
    forgetTicket(relay.room);
    pairingFailed('This phone was removed from the session on the laptop.');
    return;
  }
  if (relay && code === 4008) {
    forgetTicket(relay.room);
    pairingFailed('The relay session expired. Generate a new code on the laptop.');
    return;
  }
  pairingFailed('The session ended. Generate a new code on the laptop.');
}

function socketUrl(): string {
  if (!relay) return `wss://${location.host}/?v=${PROTOCOL_VERSION}`;
  const q = new URLSearchParams({ room: relay.room, role: 'phone', v: String(PROTOCOL_VERSION) });
  if (relay.ticket) q.set('ticket', relay.ticket);
  else if (relay.token) q.set('token', relay.token);
  // Production is always https (the relay is the secure origin); plain ws keeps
  // `wrangler dev` testable on localhost.
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}/ws?${q.toString()}`;
}

/**
 * Connect, or resume. Safe to call at any time: a live socket is left alone, a
 * half-open one is closed first, and attempts are serialised so the watchdog,
 * the `online` event and the backoff timer cannot race into three sockets.
 */
async function connect(): Promise<void> {
  if (relayEnded || connecting) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (!navigator.onLine) {
    setConnecting('Waiting for network…');
    return;
  }

  connecting = true;
  const sock = new WebSocket(socketUrl());
  ws = sock;
  let opened = false;

  // A handshake that never completes fires neither open nor close for minutes.
  // Closing it lands in onclose, which schedules the normal retry.
  const handshake = window.setTimeout(() => {
    try {
      sock.close();
    } catch {
      /* already gone */
    }
  }, CONNECT_TIMEOUT_MS);

  sock.onopen = async () => {
    opened = true;
    connecting = false;
    window.clearTimeout(handshake);
    reconnectDelay = 500;
    preTicketRetries = 0;
    lastRxAt = Date.now();
    // From here the relay may have spent the join token; only the ticket - which
    // arrives in relay.state - can open the next socket.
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
    // The host stops all capture when its roster empties, so a reconnect has to
    // ask for the screen mirror and the audio monitor again. Without this a
    // five-second Wi-Fi blip would silently end both for the rest of the
    // interview, with the buttons still lit on this phone.
    send({ t: 'view.set', screen: wantScreen, monitor: wantMonitor });
    lastViewAssert = Date.now();
  };

  sock.onmessage = (ev) => {
    lastRxAt = Date.now();
    let data: string;
    if (relay) {
      if (typeof ev.data !== 'string') return;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (frame['k'] === 'relay.state') {
        if (typeof frame['ticket'] === 'string' && relay) {
          rememberTicket(relay.room, frame['ticket']);
        }
        return;
      }
      if (frame['k'] === 'relay.close') {
        // The relay's own close frame can take seconds to arrive - the Durable
        // Object closes the TCP side when it hibernates - so act on this notice
        // now rather than leaving a red recording bar up in the meantime.
        relayEnded = true;
        endRelaySession(typeof frame['code'] === 'number' ? frame['code'] : 0);
        try {
          ws?.close();
        } catch {
          /* already closing */
        }
        return;
      }
      // Host -> phone traffic is text only; the relay keeps the binary flag for
      // the phone's microphone frames on the way up.
      if (frame['k'] !== 'd' || typeof frame['p'] !== 'string' || frame['b'] === true) return;
      data = frame['p'];
    } else {
      data = ev.data as string;
    }

    let msg: ServerMsg;
    try {
      msg = ServerMessage.parse(JSON.parse(data));
    } catch {
      return; // never render unvalidated input
    }
    handle(msg);
  };

  sock.onclose = (ev) => {
    window.clearTimeout(handshake);
    connecting = false;
    // A newer socket already owns the connection (watchdog, online event).
    if (ws !== sock) return;
    ws = null;
    // A relay.close notice already ended this session and closed the socket.
    if (relayEnded) return;

    if (ev.code === 4002 || (relay !== null && (ev.code === 4003 || ev.code === 4008))) {
      // 4002: another tab claimed this phone, and reconnecting would fight it.
      relayEnded = true;
      endRelaySession(ev.code);
      return;
    }

    setRecording(null);
    stopMic();
    // The last frame stays on screen; label it so nobody reads a frozen laptop
    // screen as the current one while the socket is down.
    if (wantScreen) setScreenNote('Connection lost — the mirror resumes automatically.');
    // Close out whatever was streaming. The host does not buffer or replay -
    // it keeps writing into the dead socket - so resuming into the same
    // accumulator after reconnecting would splice the missing middle out of the
    // text with no marker at all, and an answer that FINISHED during the outage
    // would leave its bubble pulsing "Thinking…" for the rest of the session.
    retireCurrent('Connection dropped — this answer is incomplete.');

    if (relay) {
      // A socket that OPENED spent the one-use join token, so only the ticket
      // can bring this phone back. A socket that never opened has not spent it -
      // let the retry loop try the same code again (transient Wi-Fi failure at
      // scan time otherwise burns the QR for nothing).
      if (!relay.ticket && opened) {
        pairingFailed('That pairing code is no longer valid. Generate a new one on the laptop.');
        return;
      }
      // Before a ticket exists there is nothing to resume, so a bad or expired
      // QR must stop. Once paired, retrying is UNBOUNDED: a mobile network blip
      // or a laptop reboot is the normal case, and only the relay can say the
      // ticket is dead (4003/4008, handled above).
      if (!relay.ticket && ++preTicketRetries > 5) {
        pairingFailed('Could not reach the session. Generate a new code on the laptop.');
        return;
      }
    }
    scheduleReconnect();
  };

  sock.onerror = () => {
    try {
      sock.close();
    } catch {
      /* already closing */
    }
  };
}

/** Back off, with jitter, and say so on the recording bar while waiting. */
function scheduleReconnect(): void {
  if (relayEnded || reconnectTimer !== null) return;
  if (!navigator.onLine) {
    setConnecting('Waiting for network…');
    return;
  }
  const wait = Math.round(reconnectDelay * (0.8 + Math.random() * 0.4));
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, wait);
  reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
  setConnecting(wait > 4_000 ? 'Disconnected — still reconnecting…' : 'Disconnected — reconnecting…');
}

/** A network change or a foregrounded page should not wait out the backoff. */
function reconnectNow(): void {
  if (relayEnded) return;
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectDelay = 500;
  void connect();
}

window.addEventListener('online', reconnectNow);
window.addEventListener('offline', () => {
  if (relayEnded) return;
  setConnecting('Waiting for network…');
  try {
    ws?.close();
  } catch {
    /* already closing */
  }
});

/**
 * Android freezes timers in a backgrounded tab, so returning to the page is the
 * first chance to notice a socket that died there. A live socket that has been
 * silent for a whole heartbeat window is half-open: close it and let onclose
 * reconnect.
 */
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || relayEnded) return;
  void monitorCtx?.resume();
  if (!ws || ws.readyState !== WebSocket.OPEN) reconnectNow();
  else if (Date.now() - lastRxAt > STALE_AFTER_MS) {
    try {
      ws.close();
    } catch {
      /* already closing */
    }
  }
});

/** The half-open guard: an OPEN socket that has gone silent is not healthy. */
window.setInterval(() => {
  if (relayEnded) return;
  const sock = ws;
  if (!sock || sock.readyState !== WebSocket.OPEN) return;
  if (Date.now() - lastRxAt <= STALE_AFTER_MS) return;
  try {
    sock.close();
  } catch {
    /* already closing */
  }
}, 5_000);

/**
 * A host restart is invisible here: our socket to the relay never dropped, so
 * nothing reconnects and the host's freshly reset screen/listen state would
 * stay off while these buttons stay lit. Re-asserting the wanted view on a slow
 * beat makes that self-correcting; the host's setters are idempotent, so a
 * repeat costs one tiny frame per 25 s.
 */
let lastViewAssert = 0;
window.setInterval(() => {
  if (relayEnded || (!wantScreen && !wantMonitor)) return;
  if (ws?.readyState !== WebSocket.OPEN) return;
  if (Date.now() - lastViewAssert < 25_000) return;
  lastViewAssert = Date.now();
  send({ t: 'view.set', screen: wantScreen, monitor: wantMonitor });
}, 5_000);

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

/** The bar while the socket is down but a retry is coming. */
function setConnecting(text: string): void {
  if (recTimer) {
    clearInterval(recTimer);
    recTimer = null;
  }
  $('rec').className = 'rec unknown';
  $('recText').textContent = text;
  $('recTime').textContent = '';
}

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
        ({
          system_audio: 'call audio',
          host_mic: 'laptop mic',
          device_mic: 'phone mic',
          screen: 'screen',
        })[c] ?? c,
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
  verify: HTMLElement;
  detailWrap: HTMLDetailsElement;
  detail: HTMLElement;
  acc: { quick: string; points: string; code: string; detail: string };
  sawDelta: boolean;
}

let current: AnswerView | null = null;
/**
 * Bubbles by answerId, kept past answer.end: verification results arrive AFTER
 * the answer completes and must still find their bubble. Bounded so a long
 * session doesn't hold every bubble ever made.
 */
const answersById = new Map<string, AnswerView>();
/** Whether an optimistic "You" bubble is awaiting its echoed answer.start. */
let pendingYou = false;
let firstCaption = true;

/** Within ~140px of the bottom counts as "following along". */
function nearBottom(): boolean {
  const el = document.scrollingElement ?? document.documentElement;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 140;
}

/**
 * Snap to the bottom. INSTANT, not smooth: a smooth animation restarted on
 * every streamed token stutters badly on Android and fights the user if they
 * try to scroll up mid-stream.
 */
function scrollToBottom(): void {
  const el = document.scrollingElement ?? document.documentElement;
  el.scrollTop = el.scrollHeight;
  $('jump').classList.add('hidden');
}

/** Append a node, following the conversation only if already at the bottom. */
function appendMsg(node: HTMLElement): void {
  const follow = nearBottom();
  $('thread').appendChild(node);
  if (follow) scrollToBottom();
  else $('jump').classList.remove('hidden');
}

/** A live speech-to-text caption line - the continuous transcript feed. */
function caption(who: 'Them' | 'You', text: string): void {
  if (firstCaption) {
    firstCaption = false;
    $('thread').querySelector('.hint')?.remove();
  }
  const el = document.createElement('div');
  el.className = `cap ${who === 'Them' ? 'them' : 'me'}`;
  el.innerHTML = `<span class="who">${who === 'Them' ? 'Interviewer' : 'You'}</span>${escapeHtml(text)}`;
  appendMsg(el);
}

function bubble(kind: 'you' | 'shot', who: string, text: string, imgSrc?: string): void {
  const el = document.createElement('div');
  el.className = `msg ${kind}`;
  el.innerHTML =
    `<span class="who">${escapeHtml(who)}</span>${escapeHtml(text)}` +
    (imgSrc ? `<img class="shot-img" alt="capture" src="${escapeHtml(imgSrc)}">` : '');
  appendMsg(el);
}

/** Human labels for the question kind; 'general' is intentionally unlabelled. */
const KIND_LABELS: Record<string, string> = {
  coding: 'Coding',
  system_design: 'System design',
  behavioral: 'Behavioral',
  factual: 'Factual',
  follow_up: 'Follow-up',
};

function newAnswer(answerId: string, questionLabel?: string, kindLabel?: string): AnswerView {
  const root = document.createElement('div');
  root.className = 'msg answer';
  root.innerHTML =
    (kindLabel ? `<div class="anskind">${escapeHtml(kindLabel)}</div>` : '') +
    (questionLabel ? `<div class="ansq">${escapeHtml(questionLabel)}</div>` : '') +
    `
    <div class="quick thinking">Thinking…</div>
    <ul class="points"></ul>
    <div class="code-wrap hidden">
      <div class="code-head"><span class="code-lang">code</span><span class="verify hidden"></span><button type="button" class="copy">Copy</button></div>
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
    verify: root.querySelector('.verify')!,
    detailWrap: root.querySelector('.detail')!,
    detail: root.querySelector('.detail-body')!,
    acc: { quick: '', points: '', code: '', detail: '' },
    sawDelta: false,
  };
  answersById.set(answerId, view);
  // Verification only ever targets a recent answer; cap the retained bubbles.
  for (const id of answersById.keys()) {
    if (answersById.size <= 20) break;
    answersById.delete(id);
  }
  root.querySelector('.copy')!.addEventListener('click', async () => {
    await navigator.clipboard.writeText(view.code.textContent ?? '');
    const b = root.querySelector('.copy')!;
    b.textContent = 'Copied';
    setTimeout(() => (b.textContent = 'Copy'), 1200);
  });
  return view;
}

/**
 * Terminate the bubble currently in flight, because nothing on the wire is ever
 * going to finish it. Two cases reach here: the socket dropped, and a newer
 * question superseded this one. In both the host's answer.end either never
 * arrives or arrives with an id that no longer matches `current`, so without
 * this the bubble keeps its "Thinking…" animation forever - and if it had
 * already streamed text, that half-answer reads as a finished one.
 */
function retireCurrent(note: string): void {
  if (!current) return;
  current.quick.classList.remove('thinking');
  if (!current.sawDelta) {
    current.root.remove();
    answersById.delete(current.answerId);
  } else {
    const warn = document.createElement('div');
    warn.className = 'truncated';
    warn.textContent = note;
    current.root.appendChild(warn);
  }
  current = null;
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

function handle(msg: ServerMsg): void {
  switch (msg.t) {
    case 'consent.state':
      setRecording({ recording: msg.recording, channels: msg.channels, startedAt: msg.startedAt });
      break;

    case 'transcript.segment':
      // Continuous live captions in the thread - this IS the real-time STT.
      caption(msg.source === 'system_audio' ? 'Them' : 'You', msg.text);
      // While a voice-ask is listening, accumulate what YOU say - from the
      // PHONE mic only. 'not system_audio' also matched host_mic, and the
      // laptop mic is live by default, so both mics transcribed the same
      // sentence on separate channels and the question was sent doubled
      // (interleaved, because the two channels chunk on different boundaries).
      if (askMode && msg.source === 'device_mic') askBuffer += (askBuffer ? ' ' : '') + msg.text;
      break;

    case 'answer.start': {
      // The frame path sends two starts (a "reading screenshot" placeholder,
      // then the real model) with the SAME id - only build one bubble.
      if (current?.answerId === msg.answerId) break;

      // The host aborts the old turn and starts the new one in the SAME tick,
      // so the superseded answer.end always arrives AFTER this message and gets
      // dropped by the id guard in the answer.end case. Close the old bubble
      // out here instead - after the dedupe above, so the frame path's second
      // start does not retire the bubble it just created.
      retireCurrent('Superseded by a newer question.');

      const q = msg.question.trim();
      let header: string | undefined;
      if (msg.triggeredBy === 'frame') {
        bubble('shot', 'Screenshot', q || 'Solve what is on screen', msg.preview);
      } else if (msg.triggeredBy === 'manual' && pendingYou) {
        // Already shown as a "You" bubble when you pressed send.
        pendingYou = false;
      } else {
        // A detected interviewer question, or "Answer that". The question is
        // already visible as a caption, so show it as a compact header on the
        // answer rather than a second bold bubble.
        header = q;
      }

      const kindLabel = msg.kind ? KIND_LABELS[msg.kind] : undefined;
      current = newAnswer(msg.answerId, header, kindLabel);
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
      // answerId 'none' is a host-side refusal that never had a start event.
      // Surface it AND clear any orphaned optimistic "You" bubble state.
      if (msg.answerId === 'none') {
        pendingYou = false;
        if (msg.detail) bubble('shot', 'Copilot', msg.detail);
        break;
      }
      if (!current || msg.answerId !== current.answerId) break;
      current.quick.classList.remove('thinking');
      if ((msg.reason === 'rate_limited' || msg.reason === 'error') && !current.sawDelta) {
        current.quick.textContent =
          msg.detail ?? (msg.reason === 'rate_limited' ? 'Rate limited — try again.' : 'Could not answer.');
      } else if (!current.sawDelta) {
        // Any terminal reason with NO text (superseded, complete-but-empty,
        // budget_exceeded): drop the hollow bubble rather than stranding a
        // permanent "Thinking…" in the thread.
        current.root.remove();
        answersById.delete(msg.answerId);
      }
      // Cut off at the token limit. The text that arrived looks finished - the
      // code fence renderer tolerates an unterminated block on purpose - so say
      // so explicitly, or a half-written program reads as a complete one.
      if (msg.truncated && current.sawDelta) {
        const warn = document.createElement('div');
        warn.className = 'truncated';
        warn.textContent = msg.detail ?? 'Cut off at the token limit — this answer is incomplete.';
        current.root.appendChild(warn);
      }
      current = null;
      break;
    }

    case 'answer.verify': {
      // The host RAN the answer's code against its own tests, after answer.end.
      const v = answersById.get(msg.answerId);
      if (!v) break;
      const badge = (cls: 'ok' | 'bad' | 'busy', text: string, title?: string) => {
        v.verify.className = `verify ${cls}`;
        v.verify.textContent = text;
        if (title) v.verify.title = title;
      };
      switch (msg.status) {
        case 'running':
          badge('busy', msg.attempt ? `fixing (attempt ${msg.attempt})…` : 'running tests…');
          break;
        case 'passed':
          badge('ok', msg.attempt ? '✓ fixed & re-verified' : '✓ tests passed');
          break;
        case 'failed':
          badge('bad', '✗ tests failed', msg.detail);
          break;
        case 'corrected': {
          // Only re-verified code ever replaces what is on screen.
          const fence = /```([\w+-]*)\r?\n([\s\S]*?)(?:```|$)/.exec(msg.code ?? '');
          const source = fence ? fence[2]! : (msg.code ?? '');
          if (source.trim()) {
            v.codeWrap.classList.remove('hidden');
            if (fence?.[1]) v.codeLang.textContent = fence[1].toLowerCase();
            v.code.textContent = source.replace(/\s+$/, '');
          }
          break;
        }
        case 'skipped':
          // The badge must never be LEFT alone here: badge() overwrites
          // className, which is what dropped the initial 'hidden', so a prior
          // 'running' would otherwise sit there amber forever claiming a
          // verification that is never coming back.
          //
          // But hiding it outright was wrong too. "Not verified" and "verified"
          // looked identical, on the one feature whose whole value is knowing
          // which you are looking at. So say so plainly, in grey - unless the
          // turn was simply superseded, where there is nothing to report.
          if (msg.detail && msg.detail !== 'superseded') {
            v.verify.className = 'verify muted';
            v.verify.textContent = 'not verified';
            v.verify.title = msg.detail;
          } else {
            v.verify.className = 'verify hidden';
            v.verify.textContent = '';
            v.verify.removeAttribute('title');
          }
          break;
      }
      break;
    }

    case 'view.state':
      // The host is the authority on what it is actually sending. Following it
      // is what stops the Live/Listen buttons from claiming a stream that the
      // host stopped (three bad captures, no session running, laptop asleep).
      wantScreen = msg.screen;
      wantMonitor = msg.monitor;
      renderViewControls();
      break;

    case 'screen.frame':
      showScreenPanel();
      ($('screenImg') as HTMLImageElement).src = `data:image/jpeg;base64,${msg.data}`;
      $('screenTitle').textContent = msg.live ? 'Laptop screen · live' : 'Laptop screen · snapshot';
      setScreenNote(null);
      break;

    case 'monitor.audio':
      playMonitor(msg.pcm, msg.n, msg.rate);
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
      } else if (!$('screenPanel').classList.contains('hidden')) {
        // Capture failures (locked screen, protected window) belong next to the
        // screen they concern, not lost on the hidden pairing page.
        setScreenNote(msg.message);
      } else {
        bubble('shot', 'Copilot', msg.message);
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

// Voice ask: tap to start listening on the phone mic, tap again to stop and
// send what you said as your own question (framed for ASR intent on the host).
let askMode = false;
let askBuffer = '';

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
  micNode.port.onmessage = (ev: MessageEvent<ArrayBuffer>) => sendBinary(ev.data);
  src.connect(micNode);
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
}

function startVoiceAsk(): void {
  askMode = true;
  askBuffer = '';
  void startMic();
  const b = $('voiceBtn');
  b.textContent = 'Stop & ask';
  b.classList.add('active');
}

function finishVoiceAsk(): void {
  askMode = false;
  const b = $('voiceBtn');
  b.textContent = 'Voice ask';
  b.classList.remove('active');
  stopMic();
  // Wait for the final flushed caption(s) after the mic closes, then send what
  // you said as your own (voice) question - the host frames it for ASR intent.
  setTimeout(() => {
    const q = askBuffer.trim();
    askBuffer = '';
    if (!q) {
      bubble('shot', 'Copilot', 'Did not catch your question — tap Voice ask and try again.');
      return;
    }
    send({ t: 'answer.request', withFrame: false, question: q, voiceAsk: true });
  }, 1800);
}

// -----------------------------------------------------------------------------
// laptop screen + laptop audio: what this phone is watching
// -----------------------------------------------------------------------------

/**
 * What this phone has ASKED the host for. Kept across reconnects so a dropped
 * socket resumes the mirror and the monitor instead of silently ending them;
 * view.state overwrites it whenever the host disagrees.
 */
let wantScreen = false;
let wantMonitor = false;

function showScreenPanel(): void {
  $('screenPanel').classList.remove('hidden');
}

function setScreenNote(text: string | null): void {
  const note = $('screenNote');
  note.textContent = text ?? '';
  note.classList.toggle('hidden', !text);
}

function renderViewControls(): void {
  const live = $('liveBtn');
  live.classList.toggle('active', wantScreen);
  live.textContent = wantScreen ? 'Live on' : 'Live';
  const listen = $('listenBtn');
  listen.classList.toggle('active', wantMonitor);
  listen.textContent = wantMonitor ? 'Listening' : 'Listen';
}

let monitorCtx: AudioContext | null = null;
/** When the next chunk is due, on the AudioContext's own clock. */
let playAt = 0;
let lastChunkN = -1;

function startListening(): void {
  if (!monitorCtx) {
    monitorCtx = new AudioContext();
    playAt = 0;
    lastChunkN = -1;
  }
  // Autoplay policy: the context may have been created before a suspension, so
  // resume on every tap. This call has to happen inside the gesture.
  void monitorCtx.resume();
}

function stopListening(): void {
  const ctx = monitorCtx;
  monitorCtx = null;
  playAt = 0;
  lastChunkN = -1;
  if (ctx) void ctx.close().catch(() => {});
}

/** Base64 Int16 little-endian -> samples. */
function b64ToPcm(b64: string): Int16Array {
  const bin = atob(b64);
  const out = new Int16Array(bin.length >> 1);
  for (let i = 0; i < out.length; i++) {
    const lo = bin.charCodeAt(i * 2);
    const hi = bin.charCodeAt(i * 2 + 1);
    out[i] = (hi << 8) | lo;
  }
  return out;
}

/**
 * Play one 200 ms chunk of the laptop's audio, scheduled back to back rather
 * than started on arrival - starting each chunk at `currentTime` turns every
 * network jitter into an audible gap.
 */
function playMonitor(pcmB64: string, n: number, rate: number): void {
  const ctx = monitorCtx;
  if (!ctx) return; // the user never tapped Listen
  const pcm = b64ToPcm(pcmB64);
  if (pcm.length === 0) return;

  const buffer = ctx.createBuffer(1, pcm.length, rate);
  const ch = buffer.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i]! / 32768;

  const now = ctx.currentTime;
  // Resync at the first chunk, across a gap (the host restarts its counter when
  // monitoring is re-enabled), on an underrun, or when a burst has put us more
  // than a second behind. Otherwise latency grows for the rest of the call.
  if (lastChunkN < 0 || n !== lastChunkN + 1 || playAt < now + 0.02 || playAt > now + 1) {
    playAt = now + 0.15;
  }
  lastChunkN = n;

  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(ctx.destination);
  src.start(playAt);
  playAt += buffer.duration;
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
  const text = input.value.trim().slice(0, 2000); // host rejects > 2000 chars
  if (!text) return;
  if (notConnected()) return;

  // Optimistic "You" bubble; the echoed answer.start is deduped against it.
  bubble('you', 'You', text);
  pendingYou = true;
  input.value = '';
  input.blur(); // dismiss the keyboard so the streamed answer is visible
  send({ t: 'answer.request', withFrame: false, question: text });
});

/**
 * Keep the fixed composer above the Android soft keyboard. interactive-widget
 * in the viewport meta handles most of it, but iOS Safari ignores that flag, so
 * offset the footer by the shrunk visual viewport as a fallback.
 */
if (window.visualViewport) {
  const vv = window.visualViewport;
  const onResize = () => {
    const overlap = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    document.documentElement.style.setProperty('--kb', `${overlap}px`);
  };
  vv.addEventListener('resize', onResize);
  vv.addEventListener('scroll', onResize);
}

$('shotBtn').addEventListener('click', () => {
  if (notConnected()) return;
  // The host sends the same still to the viewer before it answers, so this also
  // opens the screen panel: you see exactly what the model is reading.
  send({ t: 'answer.request', withFrame: true });
});

$('askBtn').addEventListener('click', () => {
  // Answer the interviewer's last utterance without typing.
  if (notConnected()) return;
  send({ t: 'answer.request', withFrame: false });
});

$('voiceBtn').addEventListener('click', () => {
  if (askMode) finishVoiceAsk();
  else {
    if (notConnected()) return;
    startVoiceAsk();
  }
});

$('liveBtn').addEventListener('click', () => {
  wantScreen = !wantScreen;
  renderViewControls();
  send({ t: 'view.set', screen: wantScreen });
  if (wantScreen) {
    showScreenPanel();
    setScreenNote('Waiting for the first frame…');
  } else {
    setScreenNote(null);
  }
});

$('refreshBtn').addEventListener('click', () => {
  if (notConnected()) return;
  showScreenPanel();
  setScreenNote('Capturing…');
  send({ t: 'screen.snapshot' });
});

$('closeScreen').addEventListener('click', () => {
  // Closing has to switch the mirror off too: otherwise the next frame, one
  // second later, would pop the panel straight back open.
  wantScreen = false;
  renderViewControls();
  send({ t: 'view.set', screen: false });
  $('screenPanel').classList.add('hidden');
  ($('screenImg') as HTMLImageElement).removeAttribute('src');
  setScreenNote(null);
});

$('listenBtn').addEventListener('click', () => {
  wantMonitor = !wantMonitor;
  // Creating/resuming the AudioContext must happen inside this tap gesture.
  if (wantMonitor) startListening();
  else stopListening();
  renderViewControls();
  send({ t: 'view.set', monitor: wantMonitor });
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
  if (payload?.r && payload.room) {
    // Pairing through the relay: there is no /pair exchange and no cookie. The
    // relay is the HTTPS origin, so camera and microphone already work. A
    // remembered ticket wins because it outlives the one-use join token.
    let ticket: string | null = null;
    try {
      ticket = sessionStorage.getItem(TICKET_KEY_PREFIX + payload.room);
    } catch {
      /* private mode; the join token still works for this load */
    }
    rememberRoom(payload.room);
    relay = ticket
      ? { room: payload.room, ticket }
      : { room: payload.room, token: payload.t };
    await connect();
    return;
  }
  if (!payload) {
    const resumed = savedRelay();
    if (resumed) {
      relay = resumed;
      await connect();
      return;
    }
  }
  if (payload && !(await pair(payload))) return;
  await connect();
})();
