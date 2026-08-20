import { describe, expect, it } from 'vitest';
import { Segmenter, VadDetector, frameDb, pcmToWav } from '@ic/core';

const SR = 16_000;
const FRAME = 320; // 20 ms

/** One frame of band-limited noise at a target dBFS. Deterministic. */
function frameAt(db: number, seed: number): Int16Array {
  const amp = 10 ** (db / 20) * 32768 * Math.SQRT2;
  let s = seed >>> 0;
  const out = new Int16Array(FRAME);
  for (let i = 0; i < FRAME; i++) {
    s = (s * 1_664_525 + 1_013_904_223) >>> 0;
    const r = (s / 0x1_0000_0000) * 2 - 1;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(r * amp)));
  }
  return out;
}

const SILENCE = -70;
const SPEECH = -20;

function feed(seg: Segmenter, db: number, frames: number, seedBase = 1) {
  const got = [];
  for (let i = 0; i < frames; i++) got.push(...seg.push(frameAt(db, seedBase + i)));
  return got;
}

const mkSeg = (over = {}) =>
  new Segmenter({ source: 'system_audio', sampleRate: SR, hangoverMs: 400, minUtteranceMs: 200, ...over });

describe('frameDb', () => {
  it('reports silence as very low and full scale as near 0', () => {
    expect(frameDb(new Int16Array(FRAME))).toBeLessThan(-90);
    const loud = new Int16Array(FRAME).fill(32000);
    expect(frameDb(loud)).toBeGreaterThan(-1);
  });
});

describe('VadDetector', () => {
  it('reports no speech across pure silence', () => {
    const v = new VadDetector();
    let speechFrames = 0;
    for (let i = 0; i < 200; i++) if (v.push(frameAt(SILENCE, i)).speech) speechFrames++;
    expect(speechFrames).toBe(0);
  });

  it('detects speech well above the noise floor', () => {
    const v = new VadDetector();
    for (let i = 0; i < 40; i++) v.push(frameAt(SILENCE, i)); // settle
    const r = v.push(frameAt(SPEECH, 999));
    expect(r.speech).toBe(true);
  });

  it('adapts to a loud room instead of jamming permanently on', () => {
    const v = new VadDetector();
    // A steady fan at -40 dB. A fixed threshold would call this speech forever.
    for (let i = 0; i < 300; i++) v.push(frameAt(-40, i));
    expect(v.push(frameAt(-40, 9_999)).speech).toBe(false);
    expect(v.noiseFloor).toBeGreaterThan(-50);
    // ...and real speech still clears the raised floor.
    expect(v.push(frameAt(-15, 12_345)).speech).toBe(true);
  });

  it('rejects an inverted hysteresis config rather than chattering', () => {
    expect(() => new VadDetector({ speechMarginDb: 4, releaseMarginDb: 9 })).toThrow();
  });
});

describe('Segmenter', () => {
  it('emits nothing for a silent stream', () => {
    expect(feed(mkSeg(), SILENCE, 300)).toEqual([]);
  });

  it('emits one utterance for one burst of speech', () => {
    const s = mkSeg();
    feed(s, SILENCE, 50);
    feed(s, SPEECH, 100, 1_000); // 2s
    const out = feed(s, SILENCE, 50, 5_000);
    expect(out).toHaveLength(1);
    expect(out[0]!.source).toBe('system_audio');
    expect(out[0]!.forced).toBe(false);
    expect(out[0]!.pcm.length).toBeGreaterThan(0);
  });

  it('includes pre-roll, so the leading consonant is not clipped', () => {
    const s = mkSeg({ preRollMs: 300 });
    feed(s, SILENCE, 50);
    feed(s, SPEECH, 50, 1_000); // exactly 1.0s of speech
    const out = feed(s, SILENCE, 40, 5_000);

    expect(out).toHaveLength(1);
    const durationMs = (out[0]!.pcm.length / SR) * 1000;
    // 1000ms speech + ~300ms pre-roll + hangover tail. Without pre-roll this
    // would start at ~1000ms, so anything comfortably above proves it is there.
    expect(durationMs).toBeGreaterThan(1_250);
  });

  it('does not shatter speech at every inter-word pause', () => {
    const s = mkSeg({ hangoverMs: 500 });
    feed(s, SILENCE, 40);
    // "word ... word ... word" with 200ms gaps - shorter than the hangover.
    for (let w = 0; w < 3; w++) {
      feed(s, SPEECH, 25, 1_000 + w * 100);
      feed(s, SILENCE, 10, 7_000 + w * 100);
    }
    const out = feed(s, SILENCE, 60, 9_000);
    expect(out).toHaveLength(1); // one utterance, not three
  });

  it('discards a blip too short to be a word', () => {
    const s = mkSeg({ minUtteranceMs: 300 });
    feed(s, SILENCE, 40);
    feed(s, SPEECH, 2, 1_000); // 40ms click
    expect(feed(s, SILENCE, 60, 5_000)).toEqual([]);
  });

  it('force-flushes a monologue at the cap, with overlap so no word is cut in half', () => {
    const s = mkSeg({ maxUtteranceMs: 2_000, overlapMs: 500 });
    feed(s, SILENCE, 40);
    const out = feed(s, SPEECH, 400, 1_000); // 8s of unbroken speech

    expect(out.length).toBeGreaterThanOrEqual(3);
    expect(out.every((u) => u.forced)).toBe(true);
    for (const u of out) {
      expect((u.pcm.length / SR) * 1000).toBeLessThanOrEqual(2_100);
    }
    // The overlap means consecutive segments share their boundary audio.
    const overlapSamples = Math.round(0.5 * SR);
    const a = out[0]!.pcm.subarray(out[0]!.pcm.length - overlapSamples);
    const b = out[1]!.pcm.subarray(0, overlapSamples);
    expect(Array.from(a.subarray(0, 32))).toEqual(Array.from(b.subarray(0, 32)));
  });

  it('flush() emits an utterance still open at end of stream', () => {
    const s = mkSeg();
    feed(s, SILENCE, 40);
    feed(s, SPEECH, 60, 1_000);
    expect(s.isOpen).toBe(true);
    const out = s.flush();
    expect(out).toHaveLength(1);
    expect(s.isOpen).toBe(false);
  });

  it('tags utterances with the channel it was constructed for', () => {
    const s = mkSeg({ source: 'host_mic' });
    feed(s, SILENCE, 40);
    feed(s, SPEECH, 60, 1_000);
    expect(s.flush()[0]!.source).toBe('host_mic');
  });
});

describe('pcmToWav', () => {
  it('writes a header Groq will accept', () => {
    const pcm = new Int16Array(1600).fill(1234);
    const wav = pcmToWav(pcm, SR);
    const dv = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    const tag = (o: number) => String.fromCharCode(...wav.subarray(o, o + 4));

    expect(tag(0)).toBe('RIFF');
    expect(tag(8)).toBe('WAVE');
    expect(tag(12)).toBe('fmt ');
    expect(tag(36)).toBe('data');
    expect(dv.getUint16(20, true)).toBe(1); // PCM
    expect(dv.getUint16(22, true)).toBe(1); // mono - Groq downmixes anyway
    expect(dv.getUint32(24, true)).toBe(SR);
    expect(dv.getUint16(34, true)).toBe(16);
    expect(dv.getUint32(40, true)).toBe(pcm.length * 2);
    expect(wav.length).toBe(44 + pcm.length * 2);
    // Payload survives intact.
    expect(new Int16Array(wav.buffer, wav.byteOffset + 44, 4)[0]).toBe(1234);
  });
});
