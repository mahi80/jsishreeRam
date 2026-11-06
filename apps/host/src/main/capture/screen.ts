import { desktopCapturer, screen, nativeImage } from 'electron';

/**
 * A small JPEG data URL of a captured frame, for showing on the phone so you
 * can SEE what the model is looking at. Aggressively downscaled - this rides in
 * one WS JSON message, so it must stay a few KB, not a few hundred.
 */
export function thumbnailDataUrl(jpeg: Buffer, maxEdge = 360, quality = 45): string {
  let img = nativeImage.createFromBuffer(jpeg);
  if (img.isEmpty()) return '';
  const size = img.getSize();
  const longest = Math.max(size.width, size.height);
  if (longest > maxEdge) {
    const r = maxEdge / longest;
    img = img.resize({
      width: Math.round(size.width * r),
      height: Math.round(size.height * r),
      quality: 'good',
    });
  }
  return `data:image/jpeg;base64,${img.toJPEG(quality).toString('base64')}`;
}

/**
 * Re-encode a captured JPEG for the phone's screen viewer. Returns base64
 * WITHOUT the `data:` prefix - the phone adds it - so a third of the payload
 * is not spent on a string that never changes.
 */
export function encodeForPhone(
  jpeg: Buffer,
  maxEdge: number,
  quality: number,
): { data: string; width: number; height: number } | null {
  let img = nativeImage.createFromBuffer(jpeg);
  if (img.isEmpty()) return null;
  const size = img.getSize();
  const longest = Math.max(size.width, size.height);
  if (longest > maxEdge) {
    const r = maxEdge / longest;
    img = img.resize({
      width: Math.round(size.width * r),
      height: Math.round(size.height * r),
      quality: 'good',
    });
  }
  const final = img.getSize();
  return { data: img.toJPEG(quality).toString('base64'), width: final.width, height: final.height };
}

/**
 * Screenshot capture for the screenshot hotkey (default Ctrl+Shift+1).
 *
 * Uses desktopCapturer directly in the main process. It returns a NativeImage
 * thumbnail at whatever size you ask for, so requesting the display's full
 * resolution gives a real screenshot with no window, no renderer, and nothing
 * drawn on screen. That last part matters: the capture is invisible, so it
 * cannot appear in a screen share and there is no overlay to hide.
 */

export interface CaptureOptions {
  /** Longest edge of the delivered image. */
  maxEdge?: number;
  /** JPEG quality, 0-100. */
  quality?: number;
}

export interface CapturedFrame {
  data: Buffer;
  mime: 'image/jpeg';
  width: number;
  height: number;
  capturedAt: number;
  displayId: string;
}

/**
 * Capture the display the cursor is on - which on a multi-monitor setup is
 * the one the interview window is on, since that is where you were just
 * looking. Capturing the primary display instead is right only by luck.
 */
export async function captureActiveScreen(opts: CaptureOptions = {}): Promise<CapturedFrame> {
  const maxEdge = opts.maxEdge ?? 1280;
  const quality = opts.quality ?? 80;

  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const { width: dw, height: dh } = display.size;
  const scale = display.scaleFactor || 1;

  // Ask for native pixels, then downscale once. Asking desktopCapturer for the
  // small size directly gives a soft image that a vision model reads badly -
  // and code on screen is exactly where softness costs you.
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.round(dw * scale), height: Math.round(dh * scale) },
    fetchWindowIcons: false,
  });

  if (sources.length === 0) throw new Error('no screen sources available');

  const target =
    sources.find((s) => String(s.display_id) === String(display.id)) ?? sources[0]!;

  let image = target.thumbnail;
  if (image.isEmpty()) throw new Error('screen capture returned an empty image');

  const size = image.getSize();
  const longest = Math.max(size.width, size.height);
  if (longest > maxEdge) {
    // Clamp the LONGER edge. A phone camera returns portrait (measured
    // 824x1920), so clamping width alone would upscale it instead.
    const ratio = maxEdge / longest;
    image = image.resize({
      width: Math.round(size.width * ratio),
      height: Math.round(size.height * ratio),
      quality: 'good',
    });
  }

  const final = image.getSize();
  return {
    data: image.toJPEG(quality),
    mime: 'image/jpeg',
    width: final.width,
    height: final.height,
    capturedAt: Date.now(),
    displayId: String(display.id),
  };
}

/** Downscale an arbitrary image (e.g. a phone camera frame) to the same budget. */
export function normalizeFrame(data: Buffer, maxEdge = 1280, quality = 80): CapturedFrame {
  let image = nativeImage.createFromBuffer(data);
  if (image.isEmpty()) throw new Error('unreadable image data');
  const size = image.getSize();
  const longest = Math.max(size.width, size.height);
  if (longest > maxEdge) {
    const ratio = maxEdge / longest;
    image = image.resize({
      width: Math.round(size.width * ratio),
      height: Math.round(size.height * ratio),
      quality: 'good',
    });
  }
  const final = image.getSize();
  return {
    data: image.toJPEG(quality),
    mime: 'image/jpeg',
    width: final.width,
    height: final.height,
    capturedAt: Date.now(),
    displayId: 'external',
  };
}
