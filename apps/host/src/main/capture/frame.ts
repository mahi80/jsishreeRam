import type { BrowserWindow } from 'electron';
import type { DesktopCapturerSource } from 'electron';
import { resolveTarget } from './targets.ts';
import { captureActiveScreen, normalizeFrame, type CapturedFrame } from './screen.ts';

/**
 * One-shot frame capture of a specific window.
 *
 * A window cannot be screenshotted from its desktopCapturer thumbnail on
 * Windows - those come back empty. It has to be captured from a live stream,
 * which is a renderer-only API, so this coordinates the hidden capture window:
 * arm a target, ask it for one frame, disarm.
 *
 * The arming flag exists because ONE display-media handler serves two very
 * different callers: the continuous system-audio loopback, and this. Without
 * the flag, a frame request would be answered with an audio-loopback stream
 * and a screenshot request would silently break audio capture.
 */

let armed: DesktopCapturerSource | null = null;
let pending: {
  resolve: (f: CapturedFrame) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
} | null = null;

/** Read by the display-media handler in main. Non-null means "frame, not audio". */
export function armedSource(): DesktopCapturerSource | null {
  return armed;
}

/** Called by main when the capture renderer delivers bytes. */
export function deliverFrame(data: Buffer): void {
  if (!pending) return;
  clearTimeout(pending.timer);
  const p = pending;
  pending = null;
  armed = null;
  try {
    p.resolve(normalizeFrame(data));
  } catch (e) {
    p.reject(e instanceof Error ? e : new Error(String(e)));
  }
}

/** Called by main when the capture renderer reports failure. */
export function failFrame(reason: string): void {
  if (!pending) return;
  clearTimeout(pending.timer);
  const p = pending;
  pending = null;
  armed = null;
  p.reject(new Error(reason));
}

export interface CaptureRequest {
  /** A desktopCapturer id. Omit or pass 'screen' for the active display. */
  targetId?: string | undefined;
  captureWindow: BrowserWindow | null;
  timeoutMs?: number;
}

/**
 * Capture the chosen target. Screens go through the fast main-process
 * thumbnail path; windows go through the renderer stream.
 */
export async function captureTarget(req: CaptureRequest): Promise<CapturedFrame> {
  const { targetId, captureWindow } = req;

  // No target, or an explicit screen pick: thumbnails work for screens, so
  // take the cheap path with no renderer involved.
  if (!targetId || targetId === 'screen' || targetId.startsWith('screen:')) {
    return captureActiveScreen({ maxEdge: 1280, quality: 80 });
  }

  const source = await resolveTarget(targetId);
  if (!source) {
    throw new Error('that window is no longer open - pick another target');
  }
  if (!captureWindow || captureWindow.isDestroyed()) {
    throw new Error('capture window unavailable');
  }
  if (pending) {
    throw new Error('a capture is already in flight');
  }

  armed = source;
  return new Promise<CapturedFrame>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending = null;
      armed = null;
      reject(new Error('window capture timed out'));
    }, req.timeoutMs ?? 6_000);

    pending = { resolve, reject, timer };
    captureWindow.webContents.send('capture:frame', source.name);
  });
}
