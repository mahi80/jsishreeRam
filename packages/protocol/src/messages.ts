import { z } from 'zod';

/**
 * Bumped on ANY breaking change to the shapes below. The host rejects a device
 * whose version differs rather than half-speaking an older dialect - a phone
 * that has been in a pocket across a redeploy is the common case, not the rare
 * one, and a silent partial mismatch is far worse to debug than a hard refusal.
 */
export const PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------------------
// Capabilities and roles
// ---------------------------------------------------------------------------

/** What a device can physically do. Advertised at hello; the host never assumes. */
export const Cap = z.enum(['mic', 'system_audio', 'screen', 'camera', 'display']);
export type Cap = z.infer<typeof Cap>;

/**
 * What the host has actually asked this device to do.
 * v1 hardcodes the two-device assignment; the type exists so the negotiation
 * engine can land later without a protocol break.
 */
export const Role = z.enum(['capture', 'viewer']);
export type Role = z.infer<typeof Role>;

export const Platform = z.enum(['windows', 'android', 'ios', 'macos', 'linux', 'unknown']);
export type Platform = z.infer<typeof Platform>;

// ---------------------------------------------------------------------------
// Envelope
// ---------------------------------------------------------------------------

const envelope = {
  v: z.literal(PROTOCOL_VERSION),
  /** Monotonic per-connection. A gap means the viewer missed something. */
  seq: z.number().int().nonnegative(),
  ts: z.number().int(),
};

// ---------------------------------------------------------------------------
// device -> host
// ---------------------------------------------------------------------------

export const DeviceHello = z.object({
  ...envelope,
  t: z.literal('device.hello'),
  name: z.string().min(1).max(64),
  platform: Platform,
  caps: z.array(Cap).max(8),
  /** Set once the device has the recording indicator mounted and visible. */
  indicatorMounted: z.boolean(),
});

export const CaptureResult = z.object({
  ...envelope,
  t: z.literal('capture.result'),
  /** Echoes CaptureRequest.id. */
  id: z.string().min(1).max(64),
  kind: z.enum(['frame', 'audio']),
  mime: z.string().max(64),
  /** Bytes ride in the NEXT binary WS frame; JSON carries only the header. */
  bytes: z.number().int().positive(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});

export const CaptureDeclined = z.object({
  ...envelope,
  t: z.literal('capture.declined'),
  id: z.string().min(1).max(64),
  reason: z.enum(['permission_denied', 'timeout', 'no_capability', 'user_cancelled', 'error']),
  detail: z.string().max(256).optional(),
});

/** Manual "answer this now" escape hatch - the turn gate is never the only trigger. */
export const AnswerRequest = z.object({
  ...envelope,
  t: z.literal('answer.request'),
  /** Absent = use the current transcript tail. */
  question: z.string().max(2000).optional(),
  withFrame: z.boolean(),
  /**
   * The question is the CANDIDATE's own spoken question (phone-mic voice ask),
   * transcribed by ASR. Tells the host to frame it as "interpret my intent even
   * if the transcript is rough" rather than as an interviewer question.
   */
  voiceAsk: z.boolean().optional(),
});

/**
 * Phone microphone streaming.
 *
 * After audio.start, RAW BINARY frames on the same socket are 16 kHz mono
 * Int16 PCM - no per-frame JSON header. At 20 ms per frame that is 50 messages
 * a second, and wrapping each in an envelope would triple the bytes and put
 * every frame through the JSON parser for no benefit.
 */
export const AudioStart = z.object({
  ...envelope,
  t: z.literal('audio.start'),
  sampleRate: z.literal(16_000),
});

export const AudioStop = z.object({ ...envelope, t: z.literal('audio.stop') });

export const Pong = z.object({ ...envelope, t: z.literal('pong') });

/**
 * Viewer controls for what the PHONE receives: the laptop screen, the laptop's
 * own audio, or both. Level-triggered on purpose - the host answers with
 * view.state, so a dropped frame cannot leave the phone's UI claiming a stream
 * that is not running.
 */
export const ViewSet = z.object({
  ...envelope,
  t: z.literal('view.set'),
  screen: z.boolean().optional(),
  monitor: z.boolean().optional(),
});

/** One still of the laptop screen, on demand (the viewer's Refresh). */
export const ScreenSnapshot = z.object({ ...envelope, t: z.literal('screen.snapshot') });

export const ClientMessage = z.discriminatedUnion('t', [
  DeviceHello,
  CaptureResult,
  CaptureDeclined,
  AnswerRequest,
  AudioStart,
  AudioStop,
  ViewSet,
  ScreenSnapshot,
  Pong,
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

// ---------------------------------------------------------------------------
// host -> device
// ---------------------------------------------------------------------------

export const HelloAck = z.object({
  ...envelope,
  t: z.literal('hello.ack'),
  deviceId: z.string(),
  role: Role,
  sessionId: z.string(),
});

/**
 * Consent and recording state. Sent before anything else and on every change.
 * The viewer renders this in a bar it cannot dismiss; if the socket drops the
 * bar goes amber ("state unknown") rather than blank.
 */
export const ConsentState = z.object({
  ...envelope,
  t: z.literal('consent.state'),
  recording: z.boolean(),
  /** Which inputs are live right now, named plainly for the indicator. */
  channels: z.array(z.enum(['system_audio', 'host_mic', 'device_mic', 'screen', 'camera'])),
  startedAt: z.number().int().nullable(),
  /** Set true once the operator has confirmed the other party was told. */
  disclosed: z.boolean(),
});

export const RosterEntry = z.object({
  deviceId: z.string(),
  name: z.string(),
  platform: Platform,
  caps: z.array(Cap),
  role: Role,
  address: z.string(),
  /**
   * `stale` means heartbeats stopped - routine on Android when the screen
   * locks and timers are throttled. It is NOT grounds to revoke a capture role.
   */
  status: z.enum(['live', 'stale', 'gone']),
  joinedAt: z.number().int(),
});
export type RosterEntry = z.infer<typeof RosterEntry>;

export const RosterUpdate = z.object({
  ...envelope,
  t: z.literal('roster.update'),
  devices: z.array(RosterEntry),
});

export const TranscriptSegment = z.object({
  ...envelope,
  t: z.literal('transcript.segment'),
  segmentId: z.string(),
  text: z.string(),
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
  source: z.enum(['system_audio', 'host_mic', 'device_mic']),
  /** False while a coalesced chunk is still accumulating. */
  final: z.boolean(),
});

export const AnswerStart = z.object({
  ...envelope,
  t: z.literal('answer.start'),
  answerId: z.string(),
  question: z.string(),
  provider: z.enum(['anthropic', 'groq', 'gemini', 'openai']),
  model: z.string(),
  triggeredBy: z.enum(['turn_gate', 'manual', 'frame']),
  /** What kind of question this is, so the phone can label the answer. */
  kind: z.enum(['coding', 'system_design', 'behavioral', 'factual', 'follow_up', 'general']).optional(),
  /**
   * Which quality tier answered. The phone shows this, because an answer that
   * is quietly weaker than the last one is worse than a visibly degraded one -
   * you need to know whether to trust the depth of what you are reading.
   */
  tier: z.enum(['primary', 'fast']),
  /** True when the latency breaker forced the drop rather than the operator. */
  degraded: z.boolean(),
  /**
   * For a screenshot/camera answer: a small JPEG data URL of what was captured,
   * so the phone can show you exactly what the model is looking at.
   */
  preview: z.string().optional(),
});

/**
 * Raw token deltas. Section routing happens on the CLIENT against the
 * SS-QUICK / SS-POINTS / SS-DETAIL markers defined in answer-format.ts -
 * structured JSON does not stream token-by-token, so the contract is
 * delimiters inside a plain text stream.
 */
export const AnswerDelta = z.object({
  ...envelope,
  t: z.literal('answer.delta'),
  answerId: z.string(),
  /** Which layered section this text belongs to. Explicit, not delimited. */
  section: z.enum(['quick', 'points', 'code', 'detail']),
  text: z.string(),
});

export const AnswerEnd = z.object({
  ...envelope,
  t: z.literal('answer.end'),
  answerId: z.string(),
  reason: z.enum(['complete', 'superseded', 'error', 'rate_limited', 'budget_exceeded']),
  /** Populated on 'error' and 'rate_limited' so the phone can say something useful. */
  detail: z.string().max(256).optional(),
  /**
   * The model hit the token limit mid-answer. The reason is still 'complete' -
   * text did arrive - but what arrived is CUT OFF, and for a coding answer that
   * means an unterminated code block the phone would otherwise render as a
   * finished program. Additive; old phones ignore it.
   */
  truncated: z.boolean().optional(),
  usage: z
    .object({
      promptTokens: z.number().int().nonnegative(),
      completionTokens: z.number().int().nonnegative(),
      costUsd: z.number().nonnegative(),
      ttftMs: z.number().int().nonnegative(),
    })
    .optional(),
});

/**
 * Backend verification of a coding answer, sent AFTER answer.end (the code ran
 * against its own tests in a sandbox). Additive - old phones drop it safely.
 */
export const AnswerVerify = z.object({
  ...envelope,
  t: z.literal('answer.verify'),
  answerId: z.string(),
  status: z.enum(['running', 'passed', 'failed', 'corrected', 'skipped']),
  /** Which fix attempt this is (0 = the original run). */
  attempt: z.number().int().nonnegative().optional(),
  /** Present only on 'corrected': the full fenced replacement code block. */
  code: z.string().optional(),
  detail: z.string().max(512).optional(),
});

/**
 * What the host is currently sending to viewers. Broadcast on every change,
 * including the host's own stops (no devices left, capture failing), so the
 * phone's buttons never disagree with reality.
 */
export const ViewState = z.object({
  ...envelope,
  t: z.literal('view.state'),
  screen: z.boolean(),
  monitor: z.boolean(),
});

/**
 * One JPEG of the laptop screen. `live` distinguishes the 1 fps mirror from a
 * one-off still. The base64 cap is deliberately below the relay's 512 KB text
 * frame limit: an oversized frame would make the Durable Object close the
 * socket (4009), which would look like a random disconnect mid-interview.
 */
export const ScreenFrame = z.object({
  ...envelope,
  t: z.literal('screen.frame'),
  data: z.string().min(1).max(420_000),
  w: z.number().int().positive(),
  h: z.number().int().positive(),
  /** Capture time, so the phone can show how stale a still is. */
  at: z.number().int(),
  live: z.boolean(),
});

/**
 * The laptop's microphone and system audio, mixed and downsampled for
 * playback. Base64 Int16 mono PCM in 200 ms chunks: JSON+base64 at 5 chunks a
 * second is the only shape that stays under the relay's per-frame limit and
 * does not burn the free plan's request budget like raw 20 ms frames would.
 */
export const MonitorAudio = z.object({
  ...envelope,
  t: z.literal('monitor.audio'),
  rate: z.literal(16_000),
  pcm: z.string().max(24_000),
  /** Monotonic chunk number; a gap means the phone should resync its clock. */
  n: z.number().int().nonnegative(),
});

export const CaptureRequest = z.object({
  ...envelope,
  t: z.literal('capture.request'),
  id: z.string(),
  kind: z.enum(['frame', 'audio']),
  reason: z.enum(['vision_needed', 'user_requested']),
  source: z.enum(['camera', 'screen']),
  /**
   * Camera gets ~8000ms, not 2500ms: cold getUserMedia on an Android rear
   * camera plus autofocus routinely takes 1.5-3s before the user has even
   * seen a preview, so a short deadline expires on warm-up, not on the human.
   */
  deadlineMs: z.number().int().positive(),
  maxEdge: z.number().int().positive(),
  quality: z.number().min(0.1).max(1),
});

export const HostError = z.object({
  ...envelope,
  t: z.literal('error'),
  code: z.enum([
    'protocol_version_mismatch',
    'unauthorized',
    'kicked',
    'rate_limited',
    'provider_unavailable',
    'model_missing',
    'internal',
  ]),
  message: z.string().max(512),
  fatal: z.boolean(),
});

export const Ping = z.object({ ...envelope, t: z.literal('ping') });

export const ServerMessage = z.discriminatedUnion('t', [
  HelloAck,
  ConsentState,
  RosterUpdate,
  TranscriptSegment,
  AnswerStart,
  AnswerDelta,
  AnswerEnd,
  AnswerVerify,
  ViewState,
  ScreenFrame,
  MonitorAudio,
  CaptureRequest,
  HostError,
  Ping,
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

/**
 * Omit distributed ACROSS the union rather than applied to it.
 *
 * Plain `Omit<ServerMessage, 'v'|'seq'|'ts'>` collapses a discriminated union
 * into the intersection of its members, so every payload field becomes an
 * error. Gating on `T extends any` forces the conditional type to distribute,
 * preserving each variant.
 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A server message minus the envelope fields the hub stamps on for you. */
export type ServerPayload = DistributiveOmit<ServerMessage, 'v' | 'seq' | 'ts'>;

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

/**
 * QR payload. Kept small - every byte raises QR density, and this gets scanned
 * off a laptop screen in bad light. `h` is ordered best-candidate-first and the
 * phone races them in parallel, keeping whichever answers first.
 */
export const PairPayload = z.object({
  v: z.literal(PROTOCOL_VERSION),
  /** Candidate hosts. Multi-homed laptops are the norm, not the exception. */
  h: z.array(z.string()).min(1).max(4),
  p: z.number().int().positive(),
  /** One-time pair token, 120s TTL. Travels in the URL FRAGMENT only. */
  t: z.string().min(16),
  /** Host display name, shown on the phone before it commits. */
  n: z.string().max(32),
  /**
   * Relay origin (https only) when the host is reachable through the relay.
   * Optional and additive: a phone that does not know the field ignores it and
   * uses the LAN candidates in `h`, so no protocol bump is needed.
   */
  r: z.string().max(200).regex(/^https:\/\//, 'relay must be https').optional(),
  /** Relay room id. Only meaningful together with `r`. */
  room: z.string().min(16).max(64).optional(),
});
export type PairPayload = z.infer<typeof PairPayload>;

export const SESSION_COOKIE = '__Host-ic_sid';
export const PAIR_TOKEN_TTL_MS = 120_000;
export const PAIR_ATTEMPT_LIMIT = 5;
export const PAIR_ATTEMPT_WINDOW_MS = 60_000;

/** Heartbeat cadence. A missed ping marks a device `stale`, never revokes it. */
export const HEARTBEAT_INTERVAL_MS = 10_000;
export const HEARTBEAT_STALE_AFTER_MS = 25_000;
