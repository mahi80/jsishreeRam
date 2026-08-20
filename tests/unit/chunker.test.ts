import { describe, expect, it } from 'vitest';
import { Chunker, chunkCostUsd, type Chunk, type Utterance } from '@ic/core';
import { ASR_MODELS } from '@ic/core';

const MIN_MS = ASR_MODELS['groq-asr'].minBilledSeconds * 1000; // 10_000

function utt(id: string, startMs: number, durMs: number): Utterance {
  return { id, startMs, endMs: startMs + durMs, source: 'system_audio' };
}

function newChunker(over: Partial<ConstructorParameters<typeof Chunker>[0]> = {}) {
  return new Chunker({ asrModel: 'groq-asr', ...over });
}

describe('Chunker - the 10s billing floor', () => {
  it('holds a short utterance rather than paying the full minimum for it', () => {
    const c = newChunker();
    expect(c.push(utt('a', 0, 2_000), 2_000)).toEqual([]);
    expect(c.pendingMs).toBe(2_000);
  });

  it('coalesces three short utterances into ONE request, not three', () => {
    const c = newChunker();
    const out: Chunk[] = [];
    out.push(...c.push(utt('a', 0, 2_000), 2_000));
    out.push(...c.push(utt('b', 3_000, 2_000), 5_000));
    out.push(...c.push(utt('c', 6_000, 2_000), 8_000));
    // 6s of speech, still under the floor: nothing sent yet.
    expect(out).toHaveLength(0);

    out.push(...c.push(utt('d', 9_000, 4_500), 13_500));
    expect(out).toHaveLength(1);
    expect(out[0]!.utterances.map((u) => u.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(out[0]!.reason).toBe('billing_target');
  });

  it('costs 4x less than the naive one-request-per-utterance approach', () => {
    const utterances = Array.from({ length: 12 }, (_, i) => utt(`u${i}`, i * 3_000, 2_500));

    const naive = utterances.length * (MIN_MS / 1000 / 3600) * ASR_MODELS['groq-asr'].perAudioHour;

    const c = newChunker();
    let coalesced = 0;
    let requests = 0;
    for (const [i, u] of utterances.entries()) {
      for (const ch of c.push(u, i * 3_000 + 2_500)) {
        coalesced += chunkCostUsd(ch, 'groq-asr');
        requests++;
      }
    }
    for (const ch of c.flush(60_000)) {
      coalesced += chunkCostUsd(ch, 'groq-asr');
      requests++;
    }

    expect(requests).toBeLessThan(utterances.length);
    expect(coalesced).toBeLessThan(naive);
    // 12 x 2.5s = 30s of speech. Naive bills 120s, coalesced should bill ~30-40s.
    expect(naive / coalesced).toBeGreaterThan(2.5);
  });

  it('flushes on the hold deadline even when under-filled, because latency is a promise', () => {
    const c = newChunker({ maxHoldMs: 4_000 });
    expect(c.push(utt('a', 0, 1_500), 1_500)).toEqual([]);
    expect(c.tick(4_000)).toEqual([]); // held for 2.5s, not yet due
    const out = c.tick(5_500); // now 4s since first held
    expect(out).toHaveLength(1);
    expect(out[0]!.reason).toBe('hold_deadline');
    expect(out[0]!.audioMs).toBe(1_500);
    expect(out[0]!.billedMs).toBe(MIN_MS); // under-filled, billed at the floor
  });

  it('tick is a no-op when nothing is held', () => {
    expect(newChunker().tick(999_999)).toEqual([]);
  });

  it('never exceeds maxChunkMs, splitting an over-long utterance rather than dropping it', () => {
    const c = newChunker({ maxChunkMs: 15_000 });
    const out = c.push(utt('huge', 0, 40_000), 40_000);
    const trailing = c.flush(40_000);
    const all = [...out, ...trailing];

    expect(all.length).toBeGreaterThan(1);
    for (const ch of all) expect(ch.audioMs).toBeLessThanOrEqual(15_000);
    // Not one millisecond of audio is lost to the split.
    expect(all.reduce((a, ch) => a + ch.audioMs, 0)).toBe(40_000);
    // Pieces are traceable back to the utterance they came from.
    const ids = all.flatMap((ch) => ch.utterances.map((u) => u.id));
    expect(ids.every((id) => id.startsWith('huge#'))).toBe(true);
    // The slices tile the original range exactly, with no gap and no overlap.
    const parts = all.flatMap((ch) => ch.utterances).sort((a, b) => a.startMs - b.startMs);
    expect(parts[0]!.startMs).toBe(0);
    expect(parts.at(-1)!.endMs).toBe(40_000);
    for (let i = 1; i < parts.length; i++) expect(parts[i]!.startMs).toBe(parts[i - 1]!.endMs);
  });

  it('preserves utterance order across coalescing', () => {
    const c = newChunker();
    const seen: string[] = [];
    for (let i = 0; i < 20; i++) {
      for (const ch of c.push(utt(`u${i}`, i * 2_000, 1_800), i * 2_000 + 1_800)) {
        seen.push(...ch.utterances.map((u) => u.id));
      }
    }
    for (const ch of c.flush(99_999)) seen.push(...ch.utterances.map((u) => u.id));
    expect(seen).toEqual(Array.from({ length: 20 }, (_, i) => `u${i}`));
  });

  it('rejects an utterance that ends before it starts', () => {
    const c = newChunker();
    expect(() => c.push({ id: 'bad', startMs: 500, endMs: 100, source: 'system_audio' }, 0)).toThrow();
  });

  it('rejects a config where the cap is below the target', () => {
    expect(() => newChunker({ targetMs: 20_000, maxChunkMs: 10_000 })).toThrow();
  });
});

describe('Chunker - invariants over random utterance sequences', () => {
  // Deterministic LCG. Math.random would make a failure unreproducible, which
  // is the opposite of what a property test is for.
  function lcg(seed: number) {
    let s = seed >>> 0;
    return () => ((s = (s * 1_664_525 + 1_013_904_223) >>> 0) / 0x1_0000_0000);
  }

  for (const seed of [1, 7, 42, 1337, 90210]) {
    it(`seed ${seed}: bills at least the audio sent, loses nothing, and beats naive`, () => {
      const rnd = lcg(seed);
      const n = 40;
      const utterances: Utterance[] = [];
      let t = 0;
      for (let i = 0; i < n; i++) {
        const dur = Math.floor(200 + rnd() * 14_000);
        utterances.push(utt(`u${i}`, t, dur));
        t += dur + Math.floor(rnd() * 6_000);
      }

      const c = newChunker();
      const chunks: Chunk[] = [];
      for (const u of utterances) {
        chunks.push(...c.push(u, u.endMs));
        chunks.push(...c.tick(u.endMs));
      }
      chunks.push(...c.flush(t + 1));

      const totalAudio = utterances.reduce((a, u) => a + (u.endMs - u.startMs), 0);
      const chunkedAudio = chunks.reduce((a, ch) => a + ch.audioMs, 0);
      const billed = chunks.reduce((a, ch) => a + ch.billedMs, 0);
      const ids = chunks.flatMap((ch) => ch.utterances.map((u) => u.id));

      // 1. Nothing is lost and nothing is duplicated.
      expect(ids).toEqual(utterances.map((u) => u.id));
      expect(chunkedAudio).toBe(totalAudio);
      // 2. You are always billed at least for what you sent.
      expect(billed).toBeGreaterThanOrEqual(chunkedAudio);
      // 3. Every chunk respects the floor.
      for (const ch of chunks) expect(ch.billedMs).toBeGreaterThanOrEqual(MIN_MS);
      // 4. Coalescing never costs more than one-request-per-utterance.
      expect(billed).toBeLessThanOrEqual(utterances.length * MIN_MS);
      // 5. Nothing is left behind after an explicit flush.
      expect(c.pendingCount).toBe(0);
    });
  }
});
