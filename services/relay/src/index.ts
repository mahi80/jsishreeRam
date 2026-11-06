import {
  clampTtl,
  hashToken,
  HOST_TOKEN_BYTES,
  isRoomId,
  randomId,
  ROOM_ID_BYTES,
} from './core.ts';
import { RoomDurableObject } from './room.ts';

export { RoomDurableObject };

/**
 * The relay front door.
 *
 * Free Workers plan: no always-on process to pay for. The Worker only routes;
 * a Durable Object per room holds the two sockets and hibernates between
 * frames. The relay never sees an API key: the desktop host keeps those, and
 * the app's frames are opaque to everything here.
 */

export interface AssetsBinding {
  fetch(req: Request): Promise<Response>;
}

export interface Env {
  ROOMS: DurableObjectNamespace;
  ASSETS?: AssetsBinding;
}

/** Best-effort per-isolate room-creation limit. Not a security boundary. */
const CREATE_LIMIT = 10;
const CREATE_WINDOW_MS = 60_000;
const creations = new Map<string, number[]>();

function allowCreate(key: string, now: number): boolean {
  const recent = (creations.get(key) ?? []).filter((t) => now - t < CREATE_WINDOW_MS);
  if (recent.length >= CREATE_LIMIT) {
    creations.set(key, recent);
    return false;
  }
  recent.push(now);
  if (creations.size > 2000) creations.clear();
  creations.set(key, recent);
  return true;
}

function text(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === '/healthz') {
      return Response.json({ ok: true });
    }

    if (url.pathname === '/sessions') {
      if (req.method !== 'POST') return text(405, 'method not allowed');
      return createSession(req, env);
    }

    if (url.pathname === '/ws') {
      const room = url.searchParams.get('room');
      if (!isRoomId(room)) return text(400, 'bad room');
      return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(req);
    }

    // Everything else is the phone app, served from the same origin so no
    // certificate install is needed and the PWA can reach /ws directly.
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return text(404, 'not found');
  },
} satisfies ExportedHandler<Env>;

async function createSession(req: Request, env: Env): Promise<Response> {
  const now = Date.now();
  const ip = req.headers.get('CF-Connecting-IP') ?? 'unknown';
  if (!allowCreate(ip, now)) return text(429, 'rate limited');

  let ttlMs: number | undefined;
  try {
    const body = (await req.json()) as { ttlMs?: unknown };
    if (typeof body.ttlMs === 'number') ttlMs = clampTtl(body.ttlMs);
  } catch {
    // No body is the normal case: use the default session lifetime.
  }

  const room = randomId(ROOM_ID_BYTES);
  const hostToken = randomId(HOST_TOKEN_BYTES);
  const hostTokenHash = await hashToken(hostToken);

  const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
  const res = await stub.fetch('https://room/init', {
    method: 'POST',
    body: JSON.stringify({ hostTokenHash, ...(ttlMs !== undefined ? { ttlMs } : {}) }),
  });
  if (!res.ok) return text(500, 'could not create room');

  const { expiresAt } = (await res.json()) as { expiresAt: number };
  return Response.json({
    room,
    hostToken,
    expiresAt,
    relay: new URL(req.url).origin,
  });
}
