import { desktopCapturer, type DesktopCapturerSource } from 'electron';

/**
 * Capture-target registry.
 *
 * Two things learned the hard way on Windows 11 / Electron 43:
 *
 *  1. `getSources({types:['window']})` returns window NAMES fine but the
 *     thumbnails come back 0x0 EMPTY at every requested size. So you cannot
 *     screenshot a window from its thumbnail - verified across 1920x1080 down
 *     to 150x150, all empty.
 *
 *  2. Opening a real capture STREAM for that window does work. The supported
 *     route is `setDisplayMediaRequestHandler` handing the chosen source back
 *     to a `getDisplayMedia()` call in a renderer, then grabbing one frame.
 *     Verified: a specific Chrome window captured at 1920x1008.
 *
 * Screens are the exception - their thumbnails ARE delivered, so a full-screen
 * grab stays on the cheap main-process path with no renderer round trip.
 */

export interface CaptureTarget {
  id: string;
  name: string;
  kind: 'screen' | 'window';
}

/** Windows that are never a useful capture target. */
const NOISE = /^(Widgets|Program Manager|Windows Input Experience|搜索|Search|Start|pmodule)$/i;

let cached: DesktopCapturerSource[] = [];

export async function listTargets(): Promise<CaptureTarget[]> {
  // thumbnailSize 1x1: we only want ids and names here, and asking for real
  // thumbnails of every open window is slow for data we cannot use anyway.
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 1, height: 1 },
    fetchWindowIcons: false,
  });
  cached = sources;

  return sources
    .filter((s) => !NOISE.test(s.name.trim()) && s.name.trim().length > 0)
    .map((s) => ({
      id: s.id,
      name: s.id.startsWith('screen:') ? `Screen — ${s.name}` : s.name,
      kind: s.id.startsWith('screen:') ? ('screen' as const) : ('window' as const),
    }));
}

/** Resolve an id to a source, refreshing the cache if it has gone stale. */
export async function resolveTarget(id: string): Promise<DesktopCapturerSource | null> {
  let hit = cached.find((s) => s.id === id);
  if (hit) return hit;
  // Window ids change when an app restarts, so a stale pick is normal.
  await listTargets();
  hit = cached.find((s) => s.id === id);
  return hit ?? null;
}
