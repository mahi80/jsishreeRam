import { randomUUID } from 'node:crypto';
import {
  Chunker,
  Segmenter,
  TierPolicy,
  TranscriptRing,
  TurnGate,
  type AudioSource,
  type CapturedUtterance,
  type Chunk,
  type Tier,
} from '@ic/core';
import {
  buildAsrPrompt,
  correctTranscript,
  answerModelForTurn,
  classifyKind,
  stripLeadingPleasantry,
  shouldInjectPriorAnswer,
  extractCodeBlocks,
  parseAnswer,
  detectRunLang,
  missingModuleFrom,
  PASS_SENTINEL,
  CHAT_MODELS,
  type AnswerPreference,
  type ProviderId,
  type QuestionKind,
} from '@ic/core';
import { transcribe, looksHallucinated, AsrError } from './llm/asr.ts';
import { generateAnswer, AnswerError } from './llm/answer.ts';
import { generateAnswerOpenAiCompat, OpenAiChatError } from './llm/openai-chat.ts';
import type { Hub } from './net/hub.ts';
import type { SecretStore } from './secrets/store.ts';
import { encodeForPhone, normalizeFrame, thumbnailDataUrl, type CapturedFrame } from './capture/screen.ts';
import { captureTarget } from './capture/frame.ts';
import { MonitorMixer, MONITOR_RATE } from './audio/monitor.ts';
import { runCode, resolveRuntime, type RunResult } from './exec/runCode.ts';

/**
 * The pipeline, wired end to end.
 *
 *   PCM frames -> Segmenter (per channel) -> Chunker (billing floor)
 *              -> Groq ASR -> transcript ring -> TurnGate
 *              -> Claude (streamed) -> every connected device
 *
 * One Segmenter per channel is what gives speaker separation for free: system
 * audio is the other person, the microphone is you. That single fact removes
 * the need for diarization and stops the assistant answering your own questions.
 */

export interface SessionOptions {
  hub: Hub;
  secrets: SecretStore;
  log(line: string): void;
  /** The hidden renderer that owns capture streams. Windows need a stream. */
  captureWindow?: () => import('electron').BrowserWindow | null;
  /**
   * License gate. Every answer flows through answer(), so checking here closes
   * the door on ALL entry points at once - including ones added later - rather
   * than relying on each caller to remember. Returns true when answers are
   * permitted (always true when licensing is not configured).
   */
  isLicensed?: () => boolean;
}

export interface CostLedger {
  asrUsd: number;
  llmUsd: number;
  asrRequests: number;
  llmRequests: number;
  billedAudioSeconds: number;
  actualAudioSeconds: number;
}

export interface SessionStatus {
  running: boolean;
  startedAt: number | null;
  channels: AudioSource[];
  tier: Tier;
  degraded: boolean;
  transcriptLines: number;
  cost: CostLedger;
  lastTtftMs: number | null;
  noiseFloorDb: Record<string, number>;
  captureTargetName: string;
  lastFramePreview: string | null;
  lastFrameInfo: string | null;
}

interface ChannelState {
  segmenter: Segmenter;
  chunker: Chunker;
  /** PCM held per chunker id so the audio can be reassembled at flush time. */
  pending: Map<string, Int16Array>;
}

/**
 * What Whisper reports for English, across response formats. It uses the full
 * lower-case name ("english"); the ISO codes are belt-and-braces in case a
 * provider differs.
 */
const ENGLISH_LANGS = new Set(['english', 'en', 'en-us', 'en-gb']);

export class Session {
  private readonly hub: Hub;
  private readonly secrets: SecretStore;
  private readonly log: (l: string) => void;

  private channels = new Map<AudioSource, ChannelState>();
  private transcript = new TranscriptRing(120_000);
  private gate = new TurnGate({ triggerSources: ['system_audio'] });
  private tierPolicy = new TierPolicy();

  private running = false;
  private startedAt: number | null = null;
  private disclosed = false;
  private profile: string | undefined;
  /**
   * Normally only the far end can trigger an answer, so the app never answers
   * a question you asked yourself. When rehearsing alone there IS no far end,
   * and without this the app looks broken: it transcribes you perfectly and
   * then does nothing, which is exactly how this surfaced in testing.
   */
  private practiceMode = false;
  /** Drop any utterance Whisper detects as a language other than English. */
  private englishOnly = true;
  /** Speed-vs-quality for answers. 'best' keeps the Claude opus/haiku breaker. */
  private answerPreference: AnswerPreference = 'best';
  /** desktopCapturer id, or null for "whichever screen the cursor is on". */
  private captureTargetId: string | null = null;
  private captureTargetName = 'Active screen';
  /**
   * Small JPEG data URL of the last capture, shown in the desktop UI.
   * Without it a black or empty frame is invisible: the model answers
   * plausibly from the transcript instead and the failure never surfaces.
   */
  private lastFramePreview: string | null = null;
  private lastFrameInfo: string | null = null;
  private asrPrompt = buildAsrPrompt();

  /**
   * The §QUICK of the assistant's own last answer, fed back on a follow-up
   * ("why did you pick that?") so the model can see what IT recommended rather
   * than only what was spoken. Bounded to §QUICK to keep the prompt small.
   */
  private lastAnswerQuick: string | null = null;
  private lastAnswerAtMs = 0;

  /** Run & verify a coding answer's code against its own tests. Default ON. */
  private runCodeChecksOn = true;
  /**
   * Which languages this machine can actually execute. JavaScript always can -
   * the host is Electron, so its own binary runs as Node with no install. Python
   * only if the user has it, which most Windows machines do not. Probed once,
   * lazily, and fed into the coding prompt so the model is steered toward a
   * language whose answer will really be verified rather than silently skipped.
   */
  private runnable: { python: boolean } | null = null;
  /** The verification (and repair) of the LAST coding answer, if still running. */
  private verifyInFlight: AbortController | null = null;

  /**
   * Bumped on every stop(). An ASR upload can be in flight for up to 30s, and
   * stop() deliberately flushes buffered audio into one - so without this the
   * previous interview's speech arrives during the NEXT session: broadcast as a
   * live caption, added to the freshly-cleared transcript, and offered to the
   * new turn gate, which answers the old interview's question.
   */
  private generation = 0;

  private inFlight: AbortController | null = null;
  /** True while a screenshot or manual answer is running - protects it from
   *  being aborted by an automatic turn-gate answer. */
  private inFlightProtected = false;
  private inFlightKind: 'turn_gate' | 'manual' | 'frame' | null = null;
  private inFlightStartedAt = 0;
  private lastTtftMs: number | null = null;

  private ledger: CostLedger = {
    asrUsd: 0,
    llmUsd: 0,
    asrRequests: 0,
    llmRequests: 0,
    billedAudioSeconds: 0,
    actualAudioSeconds: 0,
  };

  private ticker: NodeJS.Timeout | null = null;
  private readonly captureWindow: () => import('electron').BrowserWindow | null;
  private readonly isLicensed: () => boolean;

  // --- what the phone is watching -------------------------------------------

  /** 1 fps mirror of the laptop screen, independent of the session. */
  private screenLive = false;
  private screenTimer: NodeJS.Timeout | null = null;
  /** Capture is not re-entrant (a window target goes through the renderer). */
  private screenBusy = false;
  private screenFailures = 0;
  /** The laptop's own audio, mixed, streamed to the phone for listening. */
  private monitorOn = false;
  private readonly mixer = new MonitorMixer();
  private monitorSeq = 0;

  constructor(opts: SessionOptions) {
    this.hub = opts.hub;
    this.secrets = opts.secrets;
    this.log = opts.log;
    this.captureWindow = opts.captureWindow ?? (() => null);
    this.isLicensed = opts.isLicensed ?? (() => true);
  }

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  start(channels: AudioSource[], profile?: string): void {
    if (this.running) return;
    this.running = true;
    this.startedAt = Date.now();
    this.profile = profile;
    this.transcript.clear();
    this.gate.reset();
    this.applyGate();
    this.asrPrompt = buildAsrPrompt(this.profile);
    // A fresh session must not carry the previous one's answer as follow-up
    // context - the transcript was just cleared, so this would leak across
    // interviews.
    this.lastAnswerQuick = null;
    this.lastAnswerAtMs = 0;

    this.channels.clear();
    for (const source of channels) {
      this.channels.set(source, {
        segmenter: new Segmenter({ source, hangoverMs: 450, maxUtteranceMs: 8_000 }),
        chunker: new Chunker({ asrModel: 'groq-asr', maxHoldMs: 1_500 }),
        pending: new Map(),
      });
    }

    // Drives the chunker hold-deadline and the turn debounce. Both are
    // deadlines, not polls: without a tick they only fire when more audio
    // happens to arrive, so a question followed by silence never fires.
    this.ticker = setInterval(() => this.tick(), 250);

    this.broadcastConsent();
    this.log(`session started: ${channels.join(' + ')}`);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    this.inFlight?.abort();
    this.inFlight = null;
    // These MUST be cleared here too. answer()'s finally only clears them when
    // `this.inFlight === ac`, which can never match once we have nulled the
    // field above - abort() is synchronous, the continuation is a later
    // microtask. Leaving inFlightProtected stuck at true made every subsequent
    // turn-gate answer silently skip for the life of the process: captions kept
    // scrolling on the phone, and not one answer ever appeared.
    this.inFlightProtected = false;
    this.inFlightKind = null;
    this.verifyInFlight?.abort();
    // Anything still in flight belongs to the session that just ended.
    this.generation++;

    // Flush anything still buffered so the tail of the conversation is not lost.
    for (const [source, ch] of this.channels) {
      for (const u of ch.segmenter.flush()) this.onUtterance(source, u);
      for (const c of ch.chunker.flush(Date.now())) void this.onChunk(source, ch, c);
    }
    this.startedAt = null;
    // No capture, no audio: leaving the phone showing "listening" over silence
    // would be a lie the operator cannot see from the laptop.
    this.setMonitor(false);
    this.broadcastConsent();
    this.log('session stopped');
  }

  setDisclosed(v: boolean): void {
    this.disclosed = v;
    this.broadcastConsent();
  }

  setProfile(p: string | undefined): void {
    this.profile = p;
    // The profile is the best source of the jargon Whisper will otherwise
    // mangle, so it feeds the ASR prompt as well as the answer prompt.
    this.asrPrompt = buildAsrPrompt(p);
  }

  setCaptureTarget(id: string, name?: string): void {
    this.captureTargetId = id && id !== 'screen' ? id : null;
    this.captureTargetName = name ?? (this.captureTargetId ? id : 'Active screen');
    this.log(`capture target: ${this.captureTargetName}`);
  }

  get captureTarget(): { id: string | null; name: string } {
    return { id: this.captureTargetId, name: this.captureTargetName };
  }

  // -------------------------------------------------------------------------
  // what the phone is watching
  // -------------------------------------------------------------------------

  get viewing(): { screen: boolean; monitor: boolean } {
    return { screen: this.screenLive, monitor: this.monitorOn };
  }

  /** Start or stop the 1 fps screen mirror. Independent of recording. */
  setScreenLive(on: boolean): void {
    if (on === this.screenLive) return;
    this.screenLive = on;
    if (on) {
      this.screenFailures = 0;
      void this.screenTick();
      this.screenTimer = setInterval(() => void this.screenTick(), 1_000);
      this.log('live screen ON - the phone is receiving a 1 fps mirror');
    } else {
      if (this.screenTimer) clearInterval(this.screenTimer);
      this.screenTimer = null;
      this.screenBusy = false;
      this.log('live screen off');
    }
    this.broadcastView();
    // The phone's recording bar names what is being captured, so a screen
    // stream has to show up there too.
    this.broadcastConsent();
  }

  /** Stream the laptop's own audio to the phone. Takes effect on the next frame. */
  setMonitor(on: boolean): void {
    if (on === this.monitorOn) return;
    this.monitorOn = on;
    this.mixer.reset();
    this.monitorSeq = 0;
    this.log(`phone audio monitor ${on ? 'ON - mic and system audio are being streamed' : 'off'}`);
    this.broadcastView();
    // Nothing can arrive while no session is capturing; say so on the phone
    // rather than leaving a "listening" label over silence.
    if (on && !this.running) this.log('monitor requested with no session running - silence until it starts');
  }

  private broadcastView(): void {
    this.hub.broadcast({ t: 'view.state', screen: this.screenLive, monitor: this.monitorOn });
  }

  private async screenTick(): Promise<void> {
    if (!this.screenLive || this.screenBusy) return;
    this.screenBusy = true;
    try {
      const frame = await captureTarget({
        targetId: this.captureTargetId ?? undefined,
        captureWindow: this.captureWindow(),
      });
      if (this.sendScreenFrame(frame, true)) this.screenFailures = 0;
    } catch (e) {
      this.screenFailures++;
      const msg = e instanceof Error ? e.message : String(e);
      this.log(`live screen capture failed (${this.screenFailures}): ${msg}`);
      // A locked screen or a closed window fails every tick; three is enough to
      // tell "transient" from "gone", and continuing would spam the log and the
      // phone with errors for the rest of the interview.
      if (this.screenFailures >= 3) {
        this.setScreenLive(false);
        this.hub.broadcast({
          t: 'error',
          code: 'internal',
          message: `Live screen stopped: ${msg}`,
          fatal: false,
        });
      }
    } finally {
      this.screenBusy = false;
    }
  }

  /** One still on demand, without spending an answer. */
  async snapshotForPhone(): Promise<void> {
    try {
      const frame = await captureTarget({
        targetId: this.captureTargetId ?? undefined,
        captureWindow: this.captureWindow(),
      });
      if (this.sendScreenFrame(frame, false)) {
        this.log(`sent a screen still (${(frame.data.length / 1024) | 0} KB source)`);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log(`screen still failed: ${msg}`);
      this.hub.broadcast({
        t: 'error',
        code: 'internal',
        message: `Could not capture the screen: ${msg}`,
        fatal: false,
      });
    }
  }

  /**
   * Hard ceiling on a screen frame in base64 characters. The relay refuses any
   * text frame over 512 KB by CLOSING the socket (4009), and a phone that drops
   * mid-interview to protect us from a big JPEG is the worst possible trade.
   */
  private static readonly SCREEN_MAX_B64 = 400_000;

  private sendScreenFrame(frame: CapturedFrame, live: boolean): boolean {
    const first = live ? { edge: 960, quality: 45 } : { edge: 1280, quality: 65 };
    let out = encodeForPhone(frame.data, first.edge, first.quality);
    if (!out || out.data.length > Session.SCREEN_MAX_B64) {
      out = encodeForPhone(frame.data, 720, 35);
    }
    if (!out || out.data.length > Session.SCREEN_MAX_B64) {
      this.log('screen frame dropped: too large to send safely');
      return false;
    }
    this.hub.broadcast({
      t: 'screen.frame',
      data: out.data,
      w: out.width,
      h: out.height,
      at: frame.capturedAt,
      live,
    });
    return true;
  }

  setPracticeMode(on: boolean): void {
    this.practiceMode = on;
    this.applyGate();
    this.log(`practice mode ${on ? 'ON - your own voice will trigger answers' : 'off'}`);
  }

  setAnswerPreference(pref: AnswerPreference): void {
    this.answerPreference = pref;
    this.log(`answer speed: ${pref}`);
  }

  setEnglishOnly(on: boolean): void {
    this.englishOnly = on;
    this.log(`english-only transcription ${on ? 'ON - other languages are dropped' : 'off'}`);
  }

  /** Probe once and cache; a missing interpreter is not going to appear mid-session. */
  private async runnableLangs(): Promise<{ python: boolean }> {
    if (!this.runnable) {
      this.runnable = { python: (await resolveRuntime('python')) !== null };
      this.log(`code verification can run: javascript${this.runnable.python ? ' + python' : ' only (no Python on this machine)'}`);
    }
    return this.runnable;
  }

  setRunCodeChecks(on: boolean): void {
    this.runCodeChecksOn = on;
    if (!on) this.verifyInFlight?.abort();
    this.log(`run & verify generated code ${on ? 'ON' : 'off'}`);
  }

  get runCodeChecks(): boolean {
    return this.runCodeChecksOn;
  }

  get isEnglishOnly(): boolean {
    return this.englishOnly;
  }

  get preference(): AnswerPreference {
    return this.answerPreference;
  }

  /** Does the operator have a usable key for this provider? Drives fallback. */
  private hasKey(p: ProviderId): boolean {
    return !!this.secrets.get(p);
  }

  private applyGate(): void {
    this.gate = new TurnGate({
      triggerSources: this.practiceMode ? ['system_audio', 'host_mic'] : ['system_audio'],
    });
  }

  pinTier(tier: Tier | null): void {
    this.tierPolicy.pin(tier);
  }

  get status(): SessionStatus {
    const s = this.tierPolicy.state;
    const noise: Record<string, number> = {};
    for (const [src, ch] of this.channels) noise[src] = Math.round(ch.segmenter.noiseFloorDb);
    return {
      running: this.running,
      startedAt: this.startedAt,
      channels: [...this.channels.keys()],
      tier: s.tier,
      degraded: s.degraded,
      transcriptLines: this.transcript.size,
      cost: { ...this.ledger },
      lastTtftMs: this.lastTtftMs,
      noiseFloorDb: noise,
      captureTargetName: this.captureTargetName,
      lastFramePreview: this.lastFramePreview,
      lastFrameInfo: this.lastFrameInfo,
    };
  }

  // -------------------------------------------------------------------------
  // audio in
  // -------------------------------------------------------------------------

  /** Called with 16 kHz mono Int16 frames from a capture source. */
  pushAudio(source: AudioSource, frame: Int16Array): void {
    if (!this.running) return;
    // The device microphone is the phone's own mic; playing it back into the
    // speaker it is sitting next to is a feedback loop, not monitoring.
    if (this.monitorOn && source !== 'device_mic') this.monitorOut(source, frame);
    const ch = this.channels.get(source);
    if (!ch) return;
    for (const u of ch.segmenter.push(frame)) this.onUtterance(source, u);
  }

  private monitorOut(source: AudioSource, pcm: Int16Array): void {
    for (const chunk of this.mixer.add(source, pcm)) {
      this.hub.broadcast({
        t: 'monitor.audio',
        rate: MONITOR_RATE,
        pcm: Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('base64'),
        n: this.monitorSeq++,
      });
    }
  }

  /**
   * Open or close a channel while a session is already running - the phone
   * microphone arrives late by nature, since the phone pairs after the session
   * has started.
   */
  setChannel(source: AudioSource, on: boolean): void {
    if (on) {
      if (this.channels.has(source)) return;
      this.channels.set(source, {
        segmenter: new Segmenter({ source, hangoverMs: 450, maxUtteranceMs: 8_000 }),
        chunker: new Chunker({ asrModel: 'groq-asr', maxHoldMs: 1_500 }),
        pending: new Map(),
      });
      this.log(`channel opened: ${source}`);
    } else {
      const ch = this.channels.get(source);
      if (!ch) return;
      for (const u of ch.segmenter.flush()) this.onUtterance(source, u);
      this.channels.delete(source);
      this.log(`channel closed: ${source}`);
    }
    this.broadcastConsent();
  }

  private onUtterance(source: AudioSource, u: CapturedUtterance): void {
    const ch = this.channels.get(source);
    if (!ch) return;
    ch.pending.set(u.id, u.pcm);
    for (const chunk of ch.chunker.push(u, Date.now())) void this.onChunk(source, ch, chunk);
  }

  private tick(): void {
    const now = Date.now();
    for (const [source, ch] of this.channels) {
      for (const chunk of ch.chunker.tick(now)) void this.onChunk(source, ch, chunk);
    }
    const due = this.gate.tick(now);
    if (due) void this.answer(due.decision.question, 'turn_gate', undefined, due.decision.kind);
  }

  private async onChunk(source: AudioSource, ch: ChannelState, chunk: Chunk): Promise<void> {
    const gen = this.generation;
    const parts: Int16Array[] = [];
    let total = 0;
    for (const u of chunk.utterances) {
      // A split utterance carries an id suffix; match the parent's audio.
      const pcm = ch.pending.get(u.id) ?? ch.pending.get(u.id.split('#')[0]!);
      if (!pcm) continue;
      parts.push(pcm);
      total += pcm.length;
      ch.pending.delete(u.id);
    }
    if (total === 0) return;

    const pcm = new Int16Array(total);
    let off = 0;
    for (const p of parts) {
      pcm.set(p, off);
      off += p.length;
    }

    const apiKey = this.secrets.get('groq');
    if (!apiKey) {
      this.log('ASR skipped: no Groq API key configured');
      return;
    }

    try {
      const result = await transcribe(pcm, {
        apiKey,
        // Without this, domain jargon comes back plausibly wrong and
        // confidently spelled: "LangGraph" -> "Langrath".
        prompt: this.asrPrompt,
        // Deliberately NOT forcing language: English-only mode needs Whisper to
        // DETECT the language so a non-English utterance can be dropped rather
        // than mistranscribed into English-ish garbage.
      });
      this.ledger.asrRequests++;
      this.ledger.asrUsd += result.costUsd;
      this.ledger.billedAudioSeconds += chunk.billedMs / 1000;
      this.ledger.actualAudioSeconds += result.audioSeconds;

      // The session ended while this upload was in flight. Cost is still real
      // and stays on the ledger, but the WORDS belong to the interview that is
      // over: broadcasting them would caption the previous conversation into
      // this one, and offering them to the gate would answer its question.
      if (gen !== this.generation) {
        this.log(`discarded an ASR result from a previous session ("${result.text.slice(0, 40)}")`);
        return;
      }

      // English-only: drop anything Whisper detected as another language. This
      // is what stops background Portuguese/Hindi/TV speech reaching the phone.
      if (this.englishOnly && result.language && !ENGLISH_LANGS.has(result.language)) {
        this.log(`dropped non-English audio (detected ${result.language}): "${result.text.slice(0, 40)}"`);
        return;
      }

      // Fix known-mangled jargon deterministically. The prompt only biases

      // Whisper's decoding; this corrects what it biases past, so "Langrath"

      // becomes "LangGraph" every time rather than most of the time.

      result.text = correctTranscript(result.text);


      if (looksHallucinated(result.text)) {
        // Whisper invents subtitle credits over silence. Letting that through
        // means the turn gate scores a hallucination as a question.
        this.log(`ASR discarded as hallucination: "${result.text}"`);
        return;
      }

      const entry = {
        id: chunk.id,
        text: result.text,
        startMs: chunk.utterances[0]?.startMs ?? 0,
        endMs: chunk.utterances.at(-1)?.endMs ?? 0,
        source,
      };
      this.transcript.add(entry);
      this.hub.broadcast({
        t: 'transcript.segment',
        segmentId: entry.id,
        text: entry.text,
        startMs: entry.startMs,
        endMs: entry.endMs,
        source,
        final: true,
      });

      this.gate.offer(entry, Date.now());
    } catch (e) {
      const msg = e instanceof AsrError ? `${e.status} ${e.message}` : String(e);
      this.log(`ASR failed (${msg})`);
    }
  }

  // -------------------------------------------------------------------------
  // answers
  // -------------------------------------------------------------------------

  /** Manual "answer now" from a device or the desktop. */
  answerNow(question?: string, voiceAsk = false): void {
    // Prefer the far end, but fall back to ANY channel. Looking only at
    // system_audio meant that when rehearsing alone - where every segment
    // arrives on the microphone - this found nothing and silently did
    // nothing, with the failure visible only in the desktop log.
    const q =
      question?.trim() ||
      this.transcript.lastFrom('system_audio')?.text ||
      this.transcript.all.at(-1)?.text ||
      '';

    if (!q) {
      this.log('answer requested but nothing has been transcribed yet');
      // Tell the phone. A button that does nothing and explains nothing is
      // indistinguishable from a broken build.
      this.hub.broadcast({
        t: 'answer.end',
        answerId: 'none',
        reason: 'error',
        detail: 'Nothing transcribed yet - say something first.',
      });
      return;
    }
    // Classify on the greeting-stripped text so the manual/phone path matches
    // the turn-gate path (which classifies after stripLeadingPleasantry).
    void this.answer(q, 'manual', undefined, classifyKind(stripLeadingPleasantry(q)).kind, voiceAsk);
  }

  /**
   * Capture and show the result WITHOUT calling the model. The whole reason a
   * blank capture went unnoticed is that the model answers plausibly from the
   * transcript instead, so the failure never surfaced. This makes it visible.
   */
  async testCapture(): Promise<{ ok: boolean; info: string }> {
    try {
      const frame = await captureTarget({
        targetId: this.captureTargetId ?? undefined,
        captureWindow: this.captureWindow(),
      });
      const kb = (frame.data.length / 1024) | 0;
      this.lastFramePreview = `data:image/jpeg;base64,${frame.data.toString('base64')}`;
      this.lastFrameInfo = `"${this.captureTargetName}" ${frame.width}x${frame.height}, ${kb} KB`;
      const blank = kb < 8;
      const info = blank
        ? `${this.lastFrameInfo} - LOOKS BLANK. The window may be minimised, on another desktop, or protected.`
        : this.lastFrameInfo;
      this.log(`test capture: ${info}`);
      return { ok: !blank, info };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.lastFramePreview = null;
      this.lastFrameInfo = `failed: ${msg}`;
      this.log(`test capture failed: ${msg}`);
      return { ok: false, info: msg };
    }
  }

  /** Screenshot hotkey: capture the screen and solve what is on it. */
  async answerFromScreen(): Promise<void> {
    try {
      const frame = await captureTarget({
        targetId: this.captureTargetId ?? undefined,
        captureWindow: this.captureWindow(),
      });
      // Log WHAT was captured. A screenshot ships whatever is on screen to the
      // model, so it must never be ambiguous which surface just left the machine.
      const kb = (frame.data.length / 1024) | 0;
      this.lastFramePreview = `data:image/jpeg;base64,${frame.data.toString('base64')}`;
      this.lastFrameInfo = `"${this.captureTargetName}" ${frame.width}x${frame.height}, ${kb} KB`;
      this.log(`captured ${this.lastFrameInfo}`);

      // A uniform frame compresses to almost nothing. Under ~8KB at this size
      // it is a black or blank screen, and sending it means the model answers
      // from the transcript instead - a plausible answer to the wrong question,
      // with no error anywhere. Refuse rather than mislead.
      if (kb < 8) {
        const msg = `capture looks blank (${kb} KB) - the target may be minimised or protected`;
        this.log(msg);
        this.hub.broadcast({ t: 'answer.end', answerId: 'none', reason: 'error', detail: msg });
        return;
      }

      // Show the phone the same still the model is about to read. One capture
      // serves both: the answer bubble's thumbnail is 360 px inline, this is
      // the readable full-size frame in the viewer.
      this.sendScreenFrame(frame, false);
      await this.answer('Solve the problem shown on screen.', 'frame', frame, 'coding');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log(`screen capture failed: ${msg}`);
      this.hub.broadcast({
        t: 'answer.end',
        answerId: 'none',
        reason: 'error',
        detail: `Could not capture the screen: ${msg}`,
      });
    }
  }

  /** A frame pushed up from the phone camera. */
  async answerFromImage(data: Buffer): Promise<void> {
    try {
      const frame = normalizeFrame(data);
      await this.answer('Solve the problem shown in this photo.', 'frame', frame, 'coding');
    } catch (e) {
      this.log(`image handling failed: ${String(e)}`);
    }
  }

  private async answer(
    question: string,
    triggeredBy: 'turn_gate' | 'manual' | 'frame',
    frame?: CapturedFrame,
    kind: QuestionKind = 'general',
    voiceAsk = false,
  ): Promise<void> {
    // Single license choke point: no answer is produced by any path - IPC,
    // hotkey, phone answer.request, or a phone camera frame - without this.
    if (!this.isLicensed()) {
      this.log('answer blocked: this copy is not activated');
      return;
    }
    const now = Date.now();
    const needsVision = !!frame;

    // Feed our own last answer back only for a recent follow-up ("why that?").
    const priorAnswer = shouldInjectPriorAnswer(kind, this.lastAnswerAtMs, now)
      ? this.lastAnswerQuick ?? undefined
      : undefined;

    // Pick the model. 'best' keeps the Claude opus<->haiku latency breaker;
    // 'fastest'/'balanced' route to Groq (text) or OpenAI (vision), falling
    // back through the ladder to whatever the operator actually has a key for.
    // Coding and screenshot turns are forced to Opus (correctness over latency),
    // ignoring the speed preference and the latency breaker.
    const tier = this.tierPolicy.next(now);
    const { modelKey, usedBreaker } = answerModelForTurn({
      preference: this.answerPreference,
      tier,
      needsVision,
      kind,
      forceOpusForCoding: true,
      hasKey: (p) => this.hasKey(p),
    });
    const useBreaker = usedBreaker;
    const provider = CHAT_MODELS[modelKey].provider;

    const apiKey = this.secrets.get(provider);
    if (!apiKey) {
      const msg = `no ${provider} API key configured for the chosen model`;
      this.log(`answer skipped: ${msg}`);
      this.hub.broadcast({ t: 'answer.end', answerId: 'none', reason: 'error', detail: msg });
      return;
    }
    // Screenshot and manual answers are EXPLICIT user actions and take longer
    // (a vision turn is ~4s to first token). Two failure modes were killing them:
    //   1. An automatic turn-gate answer fired mid-flight and aborted the
    //      screenshot - so a protected answer in flight now blocks a turn-gate.
    //   2. A second impatient press aborted the first - so a duplicate protected
    //      request inside a short window is ignored rather than restarting.
    const protectedTurn = triggeredBy === 'frame' || triggeredBy === 'manual';
    if (this.inFlightProtected && !protectedTurn) {
      this.log(`turn-gate answer skipped: a ${this.inFlightKind} answer is still in flight`);
      return;
    }
    // The 2s guard is ONLY for an impatient double-tap of the SCREENSHOT
    // shutter. It must never swallow a distinct typed interjection - a second
    // typed question is a new question and should supersede, not vanish. Scoped
    // to frame-vs-frame; a manual/typed turn always proceeds (aborting the one
    // in flight below).
    if (triggeredBy === 'frame' && this.inFlightKind === 'frame' && now - this.inFlightStartedAt < 1_500) {
      this.log('duplicate screenshot ignored - the previous one is still being answered');
      return;
    }

    // A newer question replaces an older one. Nobody wants the answer to the
    // question before last arriving over the top of the current one. The same
    // goes for a still-running verification of the previous answer's code.
    this.inFlight?.abort();
    this.verifyInFlight?.abort();
    const ac = new AbortController();
    this.inFlight = ac;
    this.inFlightProtected = protectedTurn;
    this.inFlightKind = triggeredBy;
    this.inFlightStartedAt = now;

    const answerId = randomUUID();
    const state = this.tierPolicy.state;
    // When a turn was forced to a top-tier Claude (coding/frame), the breaker's
    // tier is not what actually ran - report the truth so the phone badge is
    // honest. 'claude-accuracy' counts as primary here for the same reason.
    const forcedTop =
      !useBreaker && (modelKey === 'claude-primary' || modelKey === 'claude-accuracy');
    const reportTier = forcedTop ? 'primary' : state.tier;
    const reportDegraded = forcedTop ? false : state.degraded;
    if (frame) {
      // Tell the phone the model is reading the screenshot, and send a
      // thumbnail so you can SEE what was captured. The ~4s vision latency then
      // reads as progress rather than a dead button.
      this.hub.broadcast({
        t: 'answer.start',
        answerId,
        question,
        provider,
        model: 'reading screenshot',
        triggeredBy,
        kind,
        tier: reportTier,
        degraded: reportDegraded,
        preview: thumbnailDataUrl(frame.data),
      });
    }

    // Shared streaming handlers - identical for both providers.
    const onStart = (model: string) =>
      this.hub.broadcast({
        t: 'answer.start',
        answerId,
        question,
        provider,
        model,
        triggeredBy,
        kind,
        tier: reportTier,
        degraded: reportDegraded,
      });
    const onFirstToken = (ttft: number) => {
      this.lastTtftMs = ttft;
    };
    // Accumulate just the §QUICK so a later follow-up can be given what we said.
    let quickBuf = '';
    const onDelta = (section: string, text: string) => {
      if (section === 'quick') quickBuf += text;
      this.hub.broadcast({ t: 'answer.delta', answerId, section: section as 'quick', text });
    };

    // Only coding/vision turns need this, and it is cached after the first probe.
    const runnable = kind === 'coding' || needsVision ? await this.runnableLangs() : undefined;

    try {
      // Route by provider. Groq and OpenAI share the OpenAI-compatible client;
      // Anthropic has its own SDK path with the vision + thinking handling.
      const result =
        provider === 'anthropic'
          ? await generateAnswer(
              {
                apiKey,
                tier,
                modelKey,
                context: this.transcript.contextFor(90_000),
                question,
                image: frame ? { data: frame.data, mime: frame.mime } : undefined,
                profile: this.profile,
                kind,
                priorAnswer,
                voiceAsk,
                preference: this.answerPreference,
                runnable,
                // Fable 5 is unreachable for a zero-retention org; never let
                // that become "no answer" in the middle of an interview.
                fallbackModelKey: modelKey === 'claude-accuracy' ? 'claude-primary' : undefined,
                signal: ac.signal,
              },
              {
                onStart: ({ model }) => onStart(model),
                onFirstToken,
                onDelta: (d) => onDelta(d.section, d.text),
              },
            )
          : await generateAnswerOpenAiCompat(
              {
                apiKey,
                modelKey,
                context: this.transcript.contextFor(90_000),
                question,
                image: frame ? { data: frame.data, mime: frame.mime } : undefined,
                profile: this.profile,
                kind,
                priorAnswer,
                voiceAsk,
                runnable,
                signal: ac.signal,
              },
              {
                onStart: ({ model }) => onStart(model),
                onFirstToken,
                onDelta: (d) => onDelta(d.section, d.text),
              },
            );

      // The latency breaker only governs the Claude 'best' path; a fixed
      // fast model has nowhere to downgrade to.
      if (useBreaker) this.tierPolicy.record(result.ttftMs, tier, Date.now());
      this.ledger.llmRequests++;
      this.ledger.llmUsd += result.costUsd;

      this.hub.broadcast({
        t: 'answer.end',
        answerId,
        reason: result.refused ? 'error' : 'complete',
        ...(result.refused ? { detail: 'The model declined to answer this one.' } : {}),
        // Text arrived, so the reason stays 'complete' - but it is CUT OFF, and
        // a half-written program read as finished is the worst thing this app
        // can put in front of someone mid-interview.
        ...(result.truncated
          ? { truncated: true, detail: 'Cut off at the token limit — this answer is incomplete.' }
          : {}),
        usage: {
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
          costUsd: result.costUsd,
          ttftMs: result.ttftMs,
        },
      });
      this.log(
        `answered via ${result.model} ttft=${result.ttftMs}ms cost=$${result.costUsd.toFixed(4)}` +
          (result.truncated ? ' [TRUNCATED at token limit]' : ''),
      );

      // Remember our own §QUICK so a follow-up ("why that?") can be answered
      // against what we recommended, not just what was spoken.
      if (!result.refused && quickBuf.trim()) {
        this.lastAnswerQuick = quickBuf.trim();
        this.lastAnswerAtMs = Date.now();
      }

      // After the answer is fully on the phone, run its code against its own
      // embedded tests and repair it if they fail. Only for Anthropic coding
      // turns (the runnable-program contract lives in the Claude prompt), and
      // only while this turn is still the current one. Fire-and-forget: the
      // badge updates arrive via answer.verify without holding this turn open.
      if (
        kind === 'coding' &&
        this.runCodeChecksOn &&
        provider === 'anthropic' &&
        !result.refused &&
        !ac.signal.aborted
      ) {
        void this.verifyCodingAnswer({
          answerId,
          firstText: result.text,
          question,
          frame,
          apiKey,
          truncated: result.truncated,
        });
      }
    } catch (e) {
      if (ac.signal.aborted) {
        this.hub.broadcast({ t: 'answer.end', answerId, reason: 'superseded' });
        return;
      }
      // Both provider clients raise an error with .status and .message.
      const status = e instanceof AnswerError || e instanceof OpenAiChatError ? e.status : 0;
      const message = e instanceof Error ? e.message : String(e);
      this.hub.broadcast({
        t: 'answer.end',
        answerId,
        reason: status === 429 ? 'rate_limited' : 'error',
        detail: message.slice(0, 200),
      });
      this.log(`answer failed (${provider} ${status}): ${message}`);
    } finally {
      if (this.inFlight === ac) {
        this.inFlight = null;
        this.inFlightProtected = false;
        this.inFlightKind = null;
      }
    }
  }

  /**
   * Verify a coding answer by RUNNING its program (which embeds its own tests),
   * and if the tests fail, ask Opus to fix it - at most twice - re-running each
   * fix. The phone is kept informed via answer.verify; a corrected program is
   * only ever sent after a green re-run.
   */
  private async verifyCodingAnswer(args: {
    answerId: string;
    firstText: string;
    question: string;
    frame?: CapturedFrame | undefined;
    apiKey: string;
    /** The answer hit the token limit, so its code block is unterminated. */
    truncated?: boolean;
  }): Promise<void> {
    this.verifyInFlight?.abort();
    const vc = new AbortController();
    this.verifyInFlight = vc;

    const send = (
      status: 'running' | 'passed' | 'failed' | 'corrected' | 'skipped',
      extra: { attempt?: number; code?: string; detail?: string } = {},
    ): void => this.hub.broadcast({ t: 'answer.verify', answerId: args.answerId, status, ...extra });

    /** Re-fence a block so the phone can display exactly what we executed. */
    const fencedBlock = (b: { lang: 'python' | 'node'; source: string }): string =>
      `\`\`\`${b.lang === 'python' ? 'python' : 'javascript'}\n${b.source}\n\`\`\``;

    // First fenced block we can actually execute (python/node); the §CODE
    // contract asks for exactly one, but the model is not always obedient.
    const runnableBlock = (text: string): { lang: 'python' | 'node'; source: string } | null => {
      for (const b of extractCodeBlocks(parseAnswer(text).code)) {
        const lang = detectRunLang(b.lang);
        if (lang) return { lang, source: b.source };
      }
      return null;
    };
    const failDetail = (r: RunResult): string =>
      r.timedOut ? 'timed out' : `exit ${r.exitCode}: ${(r.stderr || r.stdout).trim()}`.slice(0, 500);
    /**
     * What the model is shown to fix. An exit-0 run that simply never printed
     * the sentinel would otherwise hand it empty output and no clue what was
     * wrong, so name that case explicitly.
     */
    const repairOutput = (r: RunResult): string => {
      const raw = `${r.stdout}\n${r.stderr}`.trim();
      if (r.timedOut) return `${raw}\n\n[the program was killed: it did not finish in time]`.trim();
      if (r.exitCode === 0) {
        return (
          `${raw}\n\n[exit code 0, but the program never printed "${PASS_SENTINEL}", so its ` +
          `tests did not demonstrably pass. Make every assertion failure terminate the ` +
          `program with a non-zero exit code, and print the sentinel only when all tests ` +
          `have actually run and passed.]`
        ).trim();
      }
      return raw;
    };

    try {
      // A truncated answer must never come out as a quiet 'skipped'. Its fence
      // is unterminated, so extractCodeBlocks cannot find it and the run would
      // be skipped for what looks like the same reason as "this is Java" -
      // leaving a half-written program on screen with no badge at all.
      if (args.truncated) {
        this.log('code verify: answer was truncated at the token limit - not runnable');
        send('failed', { detail: 'Answer cut off at the token limit — the code is incomplete.' });
        return;
      }
      let block = runnableBlock(args.firstText);
      if (!block) {
        send('skipped', { detail: 'no runnable code block (python/javascript) in the answer' });
        return;
      }

      send('running', { attempt: 0 });
      let run = await runCode(block.lang, block.source, { signal: vc.signal });
      if (vc.signal.aborted) return;
      if (!run.ok) {
        send('skipped', {
          detail:
            block.lang === 'python'
              ? 'Not verified - Python is not installed on the laptop. Install it from python.org to have Python answers checked.'
              : `Not verified - no ${block.lang} runtime on this machine.`,
        });
        return;
      }
      if (run.passed) {
        this.log(`code verify: PASSED first run (${run.ranWith})`);
        // Send the block we actually EXECUTED before badging it green. The
        // phone renders the FIRST fence; runnableBlock picks the first RUNNABLE
        // one. When the model emits an untagged illustration block ahead of the
        // real solution - which runnableBlock exists to tolerate - those are
        // different blocks, and a "tests passed" badge would sit over code that
        // was never run, with Copy handing it to the interviewer.
        send('corrected', { code: fencedBlock(block) });
        send('passed', { attempt: 0 });
        return;
      }
      // A program that could not import something never ran, so it is not a
      // failing test. Blaming the code for a dependency the laptop lacks would
      // also send the repair loop rewriting logic that was never the problem.
      const missing = missingModuleFrom(run.stderr);
      if (missing) {
        this.log(`code verify: not run - missing package "${missing}"`);
        send('skipped', {
          detail: `Not verified - this needs the "${missing}" package installed on the laptop.`,
        });
        return;
      }
      this.log(`code verify: first run failed (${failDetail(run)}) - asking for a fix`);

      for (let attempt = 1; attempt <= 2; attempt++) {
        send('running', { attempt });
        // Repair with the SAME model that wrote the code, not a hardcoded one:
        // fixing a Fable 5 program with Opus would quietly downgrade exactly
        // the turn the operator most wanted the better model on.
        const repairModel =
          this.answerPreference === 'accurate' ? 'claude-accuracy' : 'claude-primary';
        const repaired = await generateAnswer({
          apiKey: args.apiKey,
          tier: 'primary',
          modelKey: repairModel,
          fallbackModelKey: repairModel === 'claude-accuracy' ? 'claude-primary' : undefined,
          context: this.transcript.contextFor(90_000),
          question: args.question,
          image: args.frame ? { data: args.frame.data, mime: args.frame.mime } : undefined,
          profile: this.profile,
          kind: 'coding',
          preference: this.answerPreference,
          runnable: await this.runnableLangs(),
          repair: {
            previousProgram: block.source,
            output: repairOutput(run).slice(0, 4_000),
          },
          signal: vc.signal,
        });
        this.ledger.llmRequests++;
        this.ledger.llmUsd += repaired.costUsd;
        if (vc.signal.aborted) return;

        const next = runnableBlock(repaired.text);
        if (!next) continue;
        block = next;
        run = await runCode(block.lang, block.source, { signal: vc.signal });
        if (vc.signal.aborted) return;
        if (run.passed) {
          // Only a re-verified program ever replaces what is on the phone.
          this.log(`code verify: fix attempt ${attempt} PASSED (${run.ranWith})`);
          send('corrected', { attempt, code: fencedBlock(block) });
          send('passed', { attempt });
          return;
        }
        this.log(`code verify: fix attempt ${attempt} failed (${failDetail(run)})`);
      }
      send('failed', { detail: failDetail(run) });
    } catch (e) {
      if (vc.signal.aborted) return;
      const msg = e instanceof Error ? e.message : String(e);
      this.log(`code verify errored: ${msg}`);
      send('failed', { detail: msg.slice(0, 500) });
    } finally {
      // Every abort path above returns bare, so without this the phone is left
      // showing "running tests…" (or "fixing (attempt N)…") on a bubble that is
      // still on screen, for the rest of the session. The answer path already
      // broadcasts a terminal answer.end{superseded}; this is its equivalent.
      if (vc.signal.aborted) send('skipped', { detail: 'superseded' });
      if (this.verifyInFlight === vc) this.verifyInFlight = null;
    }
  }

  // -------------------------------------------------------------------------

  broadcastConsent(): void {
    this.hub.broadcast({
      t: 'consent.state',
      recording: this.running,
      // The mirror is a capture surface even when nothing is being recorded,
      // and the phone's bar is the only place it can be declared.
      channels: [...this.channels.keys(), ...(this.screenLive ? (['screen'] as const) : [])],
      startedAt: this.startedAt,
      disclosed: this.disclosed,
    });
  }
}
