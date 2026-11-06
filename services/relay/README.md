# JaiShreeRam relay

Cloudflare Worker + one Durable Object per room, so a phone can reach the
desktop host from anywhere instead of the same Wi-Fi. The relay carries opaque
frames only: API keys stay on the host, and transcripts/answers are not parsed
or logged here.

## Deploy (free plan, no card)

```bash
cd services/relay
npm install

# The phone app is served by this Worker, so build it first.
npm --prefix ../.. run build:pwa

npx wrangler login     # once
npx wrangler deploy
```

Wrangler prints the URL, e.g.
`https://jaishreeram-relay.<your-subdomain>.workers.dev`. Point the desktop app
at it:

```
IC_RELAY_URL=https://jaishreeram-relay.<your-subdomain>.workers.dev
```

When that variable is set, **Pair phone** issues a QR that opens the PWA from
the relay and joins over WSS. The LAN path still works as a fallback if the
relay is unreachable at pairing time.

## What is stored

- Room id: 16 random bytes, in the URL.
- Host token: only its SHA-256 hash is stored; the host keeps the token.
- Join token: same 120 s / one-use rule as the LAN code, stored hashed.
- Reconnect ticket: issued on admission, hashed, valid for the room lifetime,
  revoked by the host's Kick.

Rooms expire after 12 hours (1 hour minimum, 24 hours maximum) and a Durable
Object alarm closes the sockets and deletes the room.

## Wire protocol

Client → relay, JSON text frames:

```json
{ "k": "d", "p": "<app protocol frame>", "b": true, "to": "<peerId>" }
```

`p` is the app's own frame; `b` marks base64-encoded bytes (phone mic / camera).
Host → phone frames may target one `peerId`; without `to` they go to every
phone. Phones can only talk to the host, never to each other.

In that direction the relay rewrites the frame: `to` is **dropped** and
`from: "<peerId>"` is **stamped from the socket's attachment**, never copied
from the input. A phone cannot name another peer or claim to be one.

Host-only control frames:

```json
{ "k": "join-token", "t": "<one-time pairing token>" }
{ "k": "kick", "peerId": "<phone>" }
```

Relay → client:

```json
{ "k": "relay.state", "role": "host|phone", "room": "...", "expiresAt": 0, "ticket": "..." }
{ "k": "peer", "event": "joined|left", "peerId": "..." }
{ "k": "relay.close", "code": 4003, "reason": "kicked|replaced|room expired" }
```

`relay.close` is sent immediately before the socket is closed, and clients act
on it rather than on the close frame. In production the close frame itself can
lag by ~11 s: a hibernatable socket's TCP side is torn down when the Durable
Object is evicted, not when `close()` is called. The phone must not keep
showing a recording indicator for those seconds.

Limits: 4 phones per room, 512 KB per text frame, one host socket (a restart
replaces its predecessor).

**Reconnects.** When a host socket is admitted, the Durable Object re-announces
every phone still attached to the room with `peer joined`, so a host that
reconnected re-attaches its live phones instead of waiting for them to speak.
The host treats `peer joined` for a peer that is already open as idempotent — a
re-announcement must not reset that device. The relay adds no pings of its own:
staleness, backoff and resume live in the PWA and the host, because a
hibernatable socket near a flaky phone network is better judged by the two
endpoints that know whether the app is actually working.

## Free-tier notes

- Workers free: request-metered; the production traffic here is a few thousand
  small frames per interview.
- Durable Objects on Workers Free use SQLite-backed classes (see
  `new_sqlite_classes` in `wrangler.toml`), and hibernate between frames.
- No cold start of the Render kind: a hibernated room rehydrates on the next
  frame.

## Local development

```bash
npm --prefix ../.. run build:pwa
npx wrangler dev
```

`wrangler dev` serves the PWA and the relay on `http://localhost:8787`
(WebSocket clients may use `ws://` locally).
