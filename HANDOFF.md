# Handoff — continue here next session

State of the project as of 2026-08-21. Read this first, then `README.md`.

## What it is

A LAN-first meeting/interview copilot. A Windows laptop (the **host**, Electron)
captures its own system audio + microphone, transcribes via Groq Whisper,
generates answers with Claude / OpenAI / Groq, and streams them to a phone
(**Android Chrome PWA**) as a chat. The host holds each user's own API keys; the
phone needs no internet.

- Location: `C:\dev\interview-copilot` (NOT under OneDrive — Files On-Demand
  breaks node_modules).
- Remote: `github.com/mahi80/jsishreeRam` (**private**). Commit as
  `mahi80` / `sskuvempu@gmail.com`.
- 179 tests. `npm test` and `npm run typecheck` both clean. All source is LF.

## Run / build

```bash
npm run build     # PWA + Electron host (deps bundled into out/main)
npm start         # run it
npm run dist      # installer -> release\<productName>-Setup-<ver>.exe
npm run dist:dir  # unpacked build (fast, no installer) -> release\win-unpacked
npm test          # vitest, fully offline (undici@7 pinned; @8 silently breaks mocking)
```

Prereqs on a fresh machine: Wi-Fi set to **Private** + firewall rule — run
`spike/secure-context/setup-lan.ps1` elevated once. Phone must trust the local
CA (see below).

## Architecture (files that matter)

- `packages/protocol/src/messages.ts` — Zod WS schemas + `PROTOCOL_VERSION`. The contract.
- `packages/core/src/llm/models.ts` — **the only** file with model ids/prices; preflight validates them.
- `packages/core/src/` — pure logic: `audio/` (vad, segmenter, chunker), `pipeline/` (turn gate,
  relevance filter, transcript ring), `llm/` (tier policy, answer-format §QUICK/§POINTS/§CODE/§DETAIL,
  vocabulary correction), all unit-tested.
- `apps/host/src/main/` — Electron main: `net/` (tls, interfaces, server, hub, pairing), `llm/`
  (asr, answer=Anthropic, openai-chat=OpenAI/Groq), `capture/` (screen, frame, targets),
  `secrets/store.ts` (DPAPI), `session.ts` (the orchestrator), `index.ts` (windows, tray, hotkey, IPC).
- `apps/host/src/capture/index.ts` — hidden renderer that owns audio capture (loopback + mic),
  follows the default output device (AirPods).
- `apps/host/src/renderer/` — the desktop control panel (never shows answers).
- `apps/pwa/` — the phone chat client (captions + streamed answers + typed interjections).

## Key facts / gotchas (all learned the hard way)

- HTTPS 18443, CA download 18080 (wslrelay owns 8000-8092). Screenshot hotkey default
  **Ctrl+Shift+1** (F8/F9 are hardware media keys on this HP OmniBook).
- Windows loopback needs a video track requested even for audio-only, and is post-mixer
  (muted speakers = silence). `getDisplayMedia` in the renderer.
- Groq ASR is file-based (no streaming) with a 10s min-billing unit → the chunker.
- English-only ASR ON by default (verbose_json + detected language; drops non-English).
- Keys: Windows DPAPI (`secrets.enc`) or one-time `%APPDATA%\<productName>\keys.json`.
  NEVER bundled into the installer — each user brings their own.
- Answer speed: Fastest (Groq text / OpenAI vision) | Balanced (gpt-4o-mini) | Best (Opus 5).

## Pending work

1. **App icon** — `apps/host/build/icon.ico` (256px). electron-builder uses the default now.
2. **Verify a LIVE answer stream** end to end with real keys — everything is tested with mocked
   providers; the real API round-trip into the chat bubbles is the one thing unproven.
3. **Native mobile apps (React Native)** — the user wants these so they don't type a URL. Reality
   check before building:
   - The WS protocol (`@ic/protocol`) is reusable as-is; the app is a client of the same host.
   - **Android apps do NOT trust user-installed CAs by default** (only the browser does). A native
     app talking to the self-signed host needs a `network_security_config` that trusts user CAs, or
     cert pinning, or a real cert. So native is MORE cert work than the PWA, not less.
   - iOS Safari kills mic on lock; a native app needs a background-audio session. That is also the
     covert-listening vector — build it foreground-only with the recording indicator visible, never
     as a hidden background listener.
   - App Store review of an interview-assistance tool is a real question; Android sideload (APK)
     avoids it, iOS needs TestFlight/dev account.
4. Optional: local ASR fallback (onnx-asr/Parakeet — English only) if Groq is unavailable.

## Boundary (do not cross — the user has pushed on this repeatedly)

Built for practice / permitted + disclosed use. DECLINED and keep declining: renaming to disguise
that it is an interview tool / evade a proctor; bundling API keys for anonymous free distribution;
any anti-detection or covert-listening feature. The recording indicator on every device + consent
logging are non-negotiable. BYO-key distribution and a plain installer are fine; concealment is not.
The user renamed productName to "JaiShreeRam" themselves — that bare rename is their call; do not add
a false "penetration testing" description or otherwise dress up its function.
