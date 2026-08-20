# Interview Copilot

A LAN-first meeting assistant. A Windows laptop captures its own system audio
and screen, transcribes via Groq Whisper, generates answers with Claude, and
streams them over the local network to a phone acting as a second screen.

**The host holds every API key.** The phone needs no internet — only the host does.

## Status

| Milestone | State |
|---|---|
| M0 — secure-context spike | **done** — verified on a real Android phone, see below |
| M1 — scaffold, model registry, preflight, chunker, tier breaker | **done** |
| M2 — LAN daemon, TLS, QR pairing, WS room, consent indicator | **done** |
| M3 — continuous dual-channel audio, VAD, ASR, live transcript | **done** |
| M4 — streamed answers to the phone | **done** |
| M5 — Ctrl+Shift+S screenshot, phone camera, coding answers | **done** |
| M6 — installer, diagnostics | not started |

102 tests, typecheck clean, app boots and serves.

## M0 result — measured, not assumed

Run on Android Chrome 151 against `https://192.168.1.36:18443`:

| Check | Result |
|---|---|
| `window.isSecureContext` | **true** |
| `navigator.mediaDevices` | **defined** |
| Microphone | opens — 2271 ms cold (permission prompt), ~200 ms warm |
| Rear camera | stream 2180 ms, **first frame 2267 ms** @ 824×1920 |
| Service worker | available — PWA install is possible |
| WebSocket | `wss://` echo round-trip 175 ms |

Two things this settles:

1. **The phone can capture.** Camera and mic both work on a LAN origin, so the
   phone is a real capture device, not display-only.
2. **The frame-capture deadline stays at ~8000 ms.** First frame measured
   2267 ms — technically inside a 2500 ms budget, but with ~10% margin. Cold
   start in poor light with autofocus hunting will exceed it, and a deadline
   that expires on camera warm-up rather than on the human is a bug that only
   shows up in the interview. The camera also returned **portrait** (824×1920),
   so downscaling must clamp the *longer* edge.

Reproduce with `spike/secure-context/` — see its README.

## How it runs

```bash
npm run build     # PWA + Electron host
npm start         # or: npm run dev
```

1. **Keys** tab — paste your Anthropic and Groq keys, hit *Check keys and models*.
2. **Pair phone** tab — generate a code, scan it. First time on a phone, install
   the CA from the URL shown (see M0 below).
3. **Session** tab — tick the channels, start. The laptop shows status only;
   answers appear on the phone.
4. **Ctrl+Shift+S** anywhere captures and sends a worked solution to the phone.
   Nothing is drawn on the laptop, so nothing appears in a screen share.
   The phone's **Laptop screen** button fires the same capture remotely, so your
   hands never move to the laptop keyboard.

### Screenshot targets

Session tab → *Screenshot target*. Either the whole active screen (the display
your cursor is on) or a single application window, e.g. just the Chrome tab with
the coding problem.

Worth knowing: on Windows a window's `desktopCapturer` **thumbnail comes back
empty at every size** — verified from 1920×1080 down to 150×150. Screens work
that way, windows do not. So a window is captured by opening a real capture
stream and taking one frame, which is why window capture needs the hidden
renderer and full-screen capture does not.

> **A screenshot ships whatever is on screen to the model.** During development
> a test capture caught a provider console with an API key visible in plaintext,
> and that key had to be revoked. Check what is on the target before you fire,
> and prefer a specific window over the whole screen.

### What each device does

| | Laptop | Phone |
|---|---|---|
| System audio (the other person) | captured | — |
| Microphone (you) | captured | — |
| Screen | Ctrl+Shift+S | — |
| Camera | — | photograph a whiteboard or a second screen |
| Answers displayed | no, deliberately | yes |

Both audio channels are captured **separately**, which is what lets the app tell
who spoke. That is why it never answers a question you asked yourself, with no
diarization involved.

## Prerequisites

- Node 24+, Windows 11
- **Wi-Fi must be a `Private` network** and the ports open. Windows blocks
  inbound on `Public` regardless of any rule, so a Private-scoped rule is inert
  until the category flips — this fails silently and looks like AP isolation.
  Run once, elevated: `spike/secure-context/setup-lan.ps1` (reversible via
  `teardown-lan.ps1`).
- A static DHCP reservation for this laptop on your router. Five minutes, and it
  removes the whole class of "the host's IP moved mid-session" failures.

## Commands

```bash
npm run typecheck   # tsc --noEmit over the whole workspace
npm test            # vitest, fully offline
npm run preflight   # ask each provider what it is actually serving today
```

## Providers

| Role | Provider | Model |
|---|---|---|
| Answers + vision | Anthropic | `claude-opus-5` (`claude-haiku-4-5` as the latency tier) |
| Speech-to-text | Groq | `whisper-large-v3-turbo` — $0.04/hr, multilingual |
| Overflow | Groq | `openai/gpt-oss-20b` — text only, for when Anthropic rate-limits |
| Optional | Google | `gemini-3.7-flash` |

Claude covers chat *and* vision natively, so screen frames need no second
vendor. Groq is kept for ASR because Claude has no speech-to-text and nothing
matches `whisper-large-v3-turbo` on price.

**Every model ID and price lives in exactly one file**
(`packages/core/src/llm/models.ts`). Groq decommissioned the entire Llama
family on 2026-08-16 while their own quickstart still pasted the dead ID into
sample code. `npm run preflight` asks each provider what it serves *today* and
refuses to start if something we depend on has gone; a weekly CI canary does
the same unattended.

## API keys

Keys are entered in the app's Settings screen and stored in **Windows DPAPI**
via Electron `safeStorage`. They stay in the main process — never in the
renderer, never on the phone, never in a file, never in this repo.

`.env` is gitignored and `.env.example` carries names only. The repo was
switched to **private** before the first push, because fixtures and session
logs accumulate real interview audio. Keep it that way, and never commit a key
or a recording regardless.

## Testing

Everything runs offline with no phone, no second device, and no API spend.

- **`disableNetConnect()`** makes an unmocked request a hard test failure, so
  accidental spend is impossible.
- **`tests/unit/no-live-network.test.ts`** guards that guarantee. `undici` is
  pinned to **^7** on purpose: v8 changed the global-dispatcher symbol, so
  `setGlobalDispatcher` silently stops intercepting Node's built-in `fetch` and
  every "mocked" call quietly hits the real API. We hit this — a supposedly
  mocked request came back with a genuine 401 from `api.groq.com`. If a bump
  breaks it, that test fails first and explains why.

### Not testable without hardware

Stated plainly because pretending otherwise is worse than admitting it:

1. Real WASAPI loopback producing intelligible audio, and what happens when
   headphones are plugged in mid-session. Note Windows loopback is
   **post-mixer** — mute your speakers and you record silence.
2. Android accepting the local CA without a CT error (settled for one phone in
   M0; a different phone or Android version may differ).
3. AP isolation on a given Wi-Fi network.
4. Real provider latency and streaming cadence under load.

## Scope

This records a conversation involving another person. Every joined device shows
a recording indicator it cannot dismiss, and the session logs consent state.
Nothing here is built to conceal the tool from proctoring software.
