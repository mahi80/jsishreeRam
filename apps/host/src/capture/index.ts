/**
 * Hidden capture renderer.
 *
 * getDisplayMedia and getUserMedia are renderer-only APIs, so audio capture
 * cannot live in the main process. This window never shows anything - there is
 * no overlay, nothing to appear in a screen share, and nothing to hide.
 *
 * Two Windows-specific facts shape everything here:
 *
 *  1. getDisplayMedia({audio: true, video: false}) throws NotSupportedError on
 *     Windows. A video track MUST be requested even when only audio is wanted;
 *     we stop it immediately.
 *
 *  2. Loopback capture is POST-MIXER. The captured level follows the speaker
 *     volume slider, so muted speakers record silence. That is not a bug we can
 *     fix, so the level is reported continuously and surfaced in the UI - a
 *     visible flat line beats a mysterious empty transcript.
 */

const TARGET_RATE = 16_000;
const FRAME_SAMPLES = 320; // 20 ms

/**
 * Worklet source, loaded from a Blob URL rather than a bundled asset file.
 * Worklet modules are fetched by URL at runtime, which makes them awkward for
 * a bundler and a common source of "module failed to load" under a strict CSP.
 * A blob has no such problem and keeps the processor beside the code that uses it.
 */
const WORKLET_SOURCE = `
class PcmTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf = new Float32Array(${FRAME_SAMPLES});
    this._n = 0;
  }
  process(inputs) {
    const input = inputs[0];
    const ch = input && input[0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this._buf[this._n++] = ch[i];
      if (this._n === ${FRAME_SAMPLES}) {
        const out = new Int16Array(${FRAME_SAMPLES});
        for (let j = 0; j < ${FRAME_SAMPLES}; j++) {
          const s = Math.max(-1, Math.min(1, this._buf[j]));
          out[j] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        this.port.postMessage(out.buffer, [out.buffer]);
        this._n = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm-tap', PcmTap);
`;

interface Channel {
  stream: MediaStream;
  ctx: AudioContext;
  node: AudioWorkletNode;
}

const active = new Map<string, Channel>();
const log = (s: string) => window.ic.captureLog(s);

async function makeChannel(source: string, stream: MediaStream): Promise<void> {
  // Ask for 16 kHz directly and let Chromium resample. Verified below, because
  // an ignored sampleRate would silently produce audio at the wrong speed -
  // and Whisper would transcribe chipmunks with no error anywhere.
  const ctx = new AudioContext({ sampleRate: TARGET_RATE });
  if (ctx.sampleRate !== TARGET_RATE) {
    log(`WARNING: asked for ${TARGET_RATE}Hz, got ${ctx.sampleRate}Hz - transcription will be wrong`);
  }

  const blob = new Blob([WORKLET_SOURCE], { type: 'application/javascript' });
  const url = URL.createObjectURL(blob);
  await ctx.audioWorklet.addModule(url);
  URL.revokeObjectURL(url);

  const src = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'pcm-tap', { numberOfInputs: 1, numberOfOutputs: 0 });
  node.port.onmessage = (ev: MessageEvent<ArrayBuffer>) => window.ic.sendPcm(source, ev.data);
  src.connect(node);

  active.set(source, { stream, ctx, node });
  log(`${source} capturing at ${ctx.sampleRate}Hz`);
}

async function startSystemAudio(): Promise<void> {
  // A video track is mandatory here even though we want audio only.
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: true,
  });

  // Drop video immediately: we only ever wanted the audio, and holding a live
  // screen track wastes a capture pipeline and can show a capture indicator.
  for (const t of stream.getVideoTracks()) {
    t.stop();
    stream.removeTrack(t);
  }

  if (stream.getAudioTracks().length === 0) {
    throw new Error('no system audio track - loopback may be unsupported here');
  }
  await makeChannel('system_audio', stream);
}

async function startMic(): Promise<void> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      // The far end has its own noise suppression; ours would fight it. But
      // echo cancellation matters: without it the mic re-records the
      // interviewer coming out of the speakers and both channels transcribe
      // the same words, which destroys the speaker separation the turn gate
      // depends on.
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  await makeChannel('host_mic', stream);
}

function stopChannel(name: string): void {
  const ch = active.get(name);
  if (!ch) return;
  for (const t of ch.stream.getTracks()) t.stop();
  ch.node.disconnect();
  void ch.ctx.close();
  active.delete(name);
  log(`${name} stopped`);
}

function stopAll(): void {
  for (const name of [...active.keys()]) stopChannel(name);
}

let wanted: string[] = [];

window.ic.onCaptureStart(async (channels: string[]) => {
  stopAll();
  wanted = channels;
  for (const c of channels) {
    try {
      if (c === 'system_audio') await startSystemAudio();
      else if (c === 'host_mic') await startMic();
      window.ic.captureChannel(c, true);
    } catch (e) {
      log(`${c} FAILED: ${e instanceof Error ? e.message : String(e)}`);
      // Tell main, or the consent bar on every phone keeps asserting we are
      // recording a channel that is dead - a red "Recording call audio" with a
      // running timer over a capture that never started.
      window.ic.captureChannel(c, false);
    }
  }
});

window.ic.onCaptureStop(() => {
  wanted = [];
  stopAll();
});

/**
 * Follow the DEFAULT OUTPUT device when it changes - e.g. AirPods (or any
 * Bluetooth headset) connect or disconnect mid-session.
 *
 * A WASAPI loopback stream is bound to whatever device was default when it
 * started. Without this, plugging in AirPods leaves the app capturing the
 * now-silent laptop speakers, so the interviewer's audio vanishes. On a device
 * change we restart system-audio capture so it re-binds to the new default.
 *
 * Debounced, because a single connect fires a burst of devicechange events.
 */
let deviceChangeTimer: number | null = null;
navigator.mediaDevices?.addEventListener('devicechange', () => {
  if (!wanted.includes('system_audio')) return;
  if (deviceChangeTimer) clearTimeout(deviceChangeTimer);
  deviceChangeTimer = window.setTimeout(async () => {
    log('audio devices changed - re-binding system-audio capture (AirPods?)');
    stopChannel('system_audio');
    try {
      await startSystemAudio();
      window.ic.captureChannel('system_audio', true);
    } catch (e) {
      log(`system-audio restart FAILED: ${e instanceof Error ? e.message : String(e)}`);
      // This is the case the handler exists for - a headset connecting - so a
      // failure here is exactly when the interviewer stops being transcribed.
      // The phone must stop claiming otherwise.
      window.ic.captureChannel('system_audio', false);
    }
  }, 900);
});

/**
 * One-shot frame grab of a specific window.
 *
 * A window's desktopCapturer thumbnail comes back EMPTY on Windows at every
 * size, so the only way to screenshot one is to open a real capture stream and
 * take a single frame. Main has already armed the target, so getDisplayMedia
 * here resolves to that exact window rather than a picker.
 */
window.ic.onCaptureFrame(async (name: string) => {
  let stream: MediaStream | null = null;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    const v = document.createElement('video');
    v.srcObject = stream;
    v.muted = true;
    await v.play();

    // Wait for a real painted frame. Reading immediately after play() gives a
    // 0x0 or black canvas - the stream exists before any frame has arrived.
    await new Promise<void>((resolve) => {
      if (typeof v.requestVideoFrameCallback === 'function') {
        v.requestVideoFrameCallback(() => resolve());
        setTimeout(resolve, 1500); // belt and braces on older paths
      } else {
        setTimeout(resolve, 500);
      }
    });

    if (!v.videoWidth || !v.videoHeight) throw new Error('capture produced no frame');

    // Clamp the LONGER edge - a tall window would otherwise be upscaled.
    const longest = Math.max(v.videoWidth, v.videoHeight);
    const ratio = Math.min(1, 1280 / longest);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(v.videoWidth * ratio);
    canvas.height = Math.round(v.videoHeight * ratio);
    canvas.getContext('2d')!.drawImage(v, 0, 0, canvas.width, canvas.height);

    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.82));
    if (!blob) throw new Error('failed to encode frame');
    window.ic.sendFrame(await blob.arrayBuffer());
    log(`captured window "${name}" ${canvas.width}x${canvas.height}`);
  } catch (e) {
    window.ic.frameFailed(e instanceof Error ? e.message : String(e));
  } finally {
    stream?.getTracks().forEach((t) => t.stop());
  }
});
