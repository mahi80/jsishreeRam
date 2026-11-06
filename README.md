# JaiShreeRam — interview & meeting copilot (LAN or relay)

A LAN-first meeting assistant that can also pair over the internet. A Windows
laptop (the **host**) captures its own system audio and microphone, transcribes
via Groq Whisper, generates answers with Claude / OpenAI / Groq, and streams
them to a phone acting as a second screen. By default this runs over the local
network; an optional **Cloudflare relay** (free tier) removes the same-Wi-Fi
requirement. The desktop app is branded **JaiShreeRam** in the installer; the
in-app UI calls itself Interview Copilot.

**The host holds every API key.** On the LAN the phone needs no internet — only
the host does. With the relay, the phone and the host both need internet, but
they can be anywhere.

## Install

**Prebuilt installer:** grab `JaiShreeRam-Setup-0.1.0.exe` from the repo's
[Releases page](https://github.com/mahi80/jsishreeRam/releases) (private repo —
sign in as the owner). Or build it yourself:

```bash
npm run dist
```

That produces `release\JaiShreeRam-Setup-0.1.0.exe` — a per-user NSIS installer
(no admin rights needed, install directory changeable, desktop + Start-menu
shortcuts). The app is **unsigned**, so SmartScreen will warn on first run:
*More info → Run anyway*. Keys are **never** bundled — every user brings their
own (see [API keys](#2-api-keys--keys-tab)).

One-time network setup on the laptop, elevated:

```powershell
spike/secure-context/setup-lan.ps1
```

Windows blocks inbound connections on `Public` Wi-Fi regardless of firewall
rules, so this flips the network to `Private` and opens the ports. It fails
silently otherwise and looks exactly like AP isolation. Reversible via
`teardown-lan.ps1`. Also strongly recommended: a **static DHCP reservation**
for the laptop on your router — paired phones are remembered per IP address,
so a moving IP forces re-pairing.

## How to use it

### 1. Start the app

The host serves HTTPS on **port 18443** (if taken it walks down
18444 → 28443 → 38443 → 41443 — the Log tab shows the real one) and a plain-HTTP
certificate download page on **port 18080**. Closing the window hides the app
to the **system tray** and everything keeps running; right-click the tray icon
to quit.

### 2. API keys — *Keys* tab

Three providers, each with its own field and **Save** button:

| Provider | Used for | Key looks like |
|---|---|---|
| Anthropic | answers + vision | `sk-ant-...` |
| Groq | speech-to-text + fast answers | `gsk_...` |
| OpenAI | fast vision answers | `sk-...` |

Hit **Check keys and models** — it asks each provider what it actually serves
today and reports `OK — every required model is live.` or what's missing.

Keys are stored with **Windows DPAPI** (Electron `safeStorage`) and stay in the
main process — never sent to the phone, never written in plain text, never in
this repo. Bulk alternative: drop
`%APPDATA%\interview-copilot\keys.json` containing
`{ "anthropic": "…", "groq": "…", "openai": "…" }` — it imports into secure
storage on the next launch, after which you can delete the file. (The data
directory is `interview-copilot` even in the JaiShreeRam-branded install.)

### 3. Pair the phone — *Pair phone* tab

**First time on a phone, install the local CA certificate** (the phone's
browser only allows camera/mic on a trusted HTTPS origin):

- Open `http://<laptop-ip>:18080` on the phone and tap **Download certificate**.
- **Android:** Settings → Security & privacy → More security settings →
  Encryption & credentials → Install a certificate → **CA certificate** → pick
  the downloaded file. Android requires a screen lock before it will install one.
- **iOS:** after downloading in Safari, Settings → General → VPN & Device
  Management → install the profile — **then** the step everyone misses:
  Settings → General → About → Certificate Trust Settings → toggle **full
  trust** for the cert.

Then tap **Generate pairing code** on the laptop and scan the QR with the
phone. Codes are valid **120 seconds, one use**; the token travels in the URL
fragment so it never appears in any server log. Paired devices are remembered
across restarts (30 days, revocable per-device with **Remove** or globally with
**Forget all devices**) — you scan once. If the phone won't connect at all,
the Wi-Fi likely blocks device-to-device traffic: use a phone hotspot or USB.

#### Pairing off the LAN — the relay

The same QR works across the internet when the host is configured with a relay:
the host dials **out** over WSS, the phone opens the relay's HTTPS page, and the
two are joined by a room. There is no inbound port, no firewall rule and **no
certificate to install** — the relay is already a trusted HTTPS origin, so the
phone's camera and microphone work immediately. The Pair tab swaps its
certificate instructions for relay instructions when a code is relay-backed.

Deploying the relay is free (Cloudflare Workers + Durable Objects, SQLite-backed
so it runs on the Workers Free plan; an idle room hibernates between frames):

```bash
cd services/relay
npm install
npm --prefix ../.. run build:pwa   # the Worker serves the phone app
npx wrangler deploy                # needs your Cloudflare login, once
```

Then start the host with that origin:

```powershell
$env:IC_RELAY_URL = "https://jaishreeram-relay.<your-subdomain>.workers.dev"
npm start
```

Without `IC_RELAY_URL` nothing changes: the app is LAN-only. If the relay cannot
be reached at startup, the host logs it and silently falls back to the LAN, so a
Cloudflare outage cannot stop a session that never needed the relay.

What the relay knows and keeps: only **hashes** of the host token, the 120-second
one-use join tokens and the phones' reconnect tickets. It validates frame shape
and size, then forwards frames **verbatim** — it does not parse the app protocol,
and it stores no audio, frames or answers. Tokens live in the URL fragment, so
they never reach the relay's access log. Screen frames (JPEG) and the laptop's
mixed audio (16 kHz PCM) travel through it as the same opaque frames — the relay
cannot tell them apart from an answer. Limits: **4 phones** per room, **512 KB**
per frame (a microphone or camera frame is base64'd by the phone), **12 hours**
per room. A phone that reloads mid-interview resumes with its ticket instead of
asking for another scan; **Remove** on the laptop revokes the ticket, so the
phone cannot simply reconnect. A host reconnect re-announces the phones already
attached to the room, so a relay restart does not strand the live streams.

### 4. Run a session — *Session* tab

Tick the channels — **System audio (the other person)** and **Microphone
(you)** — and press **Start session**. Useful switches:

- **English only** (on by default) — drops speech detected as another language.
- **Practice mode** — lets your *own* voice trigger answers. Needed when
  rehearsing alone; otherwise only the other person's audio triggers.
- **Answer speed** — *Fastest* (Groq text / OpenAI vision, ~0.5 s), *Balanced*
  (gpt-4o-mini, ~1 s), *Best* (Claude Opus 5, ~3–4 s, default).
- **Your background** — paste your CV or project notes; answers cite it
  instead of inventing experience.
- The disclosure checkbox records that you've told the other participants the
  session is being recorded; consent state is logged and broadcast to devices.

The laptop shows status only (cost, first-token latency, transcript size,
noise floor); **answers appear on the phone, never on the laptop screen**.

### 5. Screenshots — solve what's on screen

Press the screenshot hotkey anywhere — default **Ctrl+Shift+1** — and the host
captures the screen, sends it to the vision model, and streams a worked
solution to the phone. Nothing is drawn on the laptop, so nothing shows in a
screen share. If `Ctrl+Shift+1` is claimed by another app the host falls back
down a candidate list (`Ctrl+Alt+S`, `Alt+Shift+S`, …) and the Session tab has
a picker to change it — the active binding is shown in the top-right badge.
(`Ctrl+Shift+S` is deliberately *not* used: Snipping Tool and half of Windows
fight over it.)

**Screenshot target** narrows capture to a single application window — e.g.
just the browser tab with the coding problem — instead of the whole screen.
Use **Test capture** to preview exactly what will be sent.

> **A screenshot ships whatever is on screen to the model.** During development
> a test capture caught a provider console with an API key visible in
> plaintext, and that key had to be revoked. Check the target before you fire,
> and prefer a specific window over the whole screen.

### Show / hide the control panel

The laptop control panel already hides to the system tray when you close its
window (the server, session, and paired phone all keep running). Two global
shortcuts give keyboard control of that:

- **Ctrl+Shift+2** — hide the control panel to the tray.
- **Ctrl+Shift+0** — show it again.

This affects only the laptop panel, which never shows answers anyway. It does
**not** hide the recording indicator or the consent state — those live on every
paired phone and stay up regardless, so the other participants can always tell
the session is being recorded.

### 6. On the phone

One chat thread: dim live captions labelled **Interviewer** / **You**, answer
bubbles that stream in (big-type quick answer → bullets → code block with a
**Copy** button → collapsible **More detail**), and your own typed messages.

- **Type to ask your own question…** + **Send** — typed interjections.
- **Answer that** — answer the interviewer's last utterance without typing.
- **Solve screen** — capture the laptop screen remotely and answer what is on
  it, hands never touching the laptop.
- **Voice ask** — dictate a question to the phone.
- **Listen** — play the laptop's microphone **and** the call's system audio on
  the phone, for when you are away from the laptop but still in the call.

**Laptop screen** is a pinned panel that opens on the first capture (or from
**Solve screen**). It shows a snapshot immediately; **Live** turns on a 1 fps
mirror, **Refresh** takes a fresh still, **Close** stops the mirror. Frames are
JPEGs sized and quality-tuned on the host to stay under the relay's 512 KB
frame limit, with automatic downscale-and-retry if a frame is still too large.

**Listening** streams the laptop's mixed microphone + system audio as 16 kHz
mono PCM in 200 ms chunks. The phone schedules each chunk against the Web Audio
clock and re-syncs when chunks are missing or playback drifts behind, so a
brief network hiccup costs a fraction of a second rather than a growing delay.

A recording indicator bar is pinned above everything and cannot be dismissed:
red **Recording <channels>** with a live timer, grey **Not recording**, amber
**Disconnected — recording state unknown**.

The socket is built to survive bad networks rather than to fail visibly:

- a 12 s handshake timeout, so a half-open connection cannot hang forever;
- host pings every 10 s, and both ends treat 40 s of silence as stale and
  rebuild the socket;
- jittered exponential backoff (0.5 s → 10 s), reset on a successful open;
- `online` / `offline` / `visibilitychange` hooks, so a phone that wakes or
  regains Wi-Fi reconnects immediately instead of waiting out the backoff;
- once a reconnect ticket exists, retries never give up — a dead relay or a
  laptop restart is a pause, not an ended session. On reconnect the phone
  re-sends `device.hello` and re-asserts its `view.set`, so the live mirror and
  Listen resume by themselves; it also repeats that request on a slow 25 s beat,
  because a host restart leaves the phone's socket untouched and would otherwise
  leave the mirror off with the buttons still lit. The recording bar swaps to
  amber while the state is genuinely unknown and returns to red only when the
  host confirms it again.

### What each device does

| | Laptop | Phone |
|---|---|---|
| System audio (the other person) | captured | playable via **Listen** |
| Microphone (you) | captured | playable via **Listen**; streamable via **Phone mic** |
| Screen | hotkey / **Screenshot now** | snapshot + 1 fps live mirror |
| Typed questions | — | composer + **Answer that** |
| Answers displayed | no, deliberately | yes |

Both audio channels are captured **separately**, which is what lets the app
tell who spoke. That is why it never answers a question you asked yourself
(unless Practice mode is on), with no diarization involved.

## Development

```bash
npm run build       # PWA + Electron host
npm start           # build + run
npm run dev         # dev mode
npm test            # vitest — 347 tests, fully offline
npm run typecheck   # tsc --noEmit over the whole workspace
npm run preflight   # ask each provider what it is actually serving today
npm run dist        # installer -> release\JaiShreeRam-Setup-<ver>.exe
npm run dist:dir    # unpacked build (fast, no installer)
```

The relay is a separate package (it needs Cloudflare's types, not Node's):
`cd services/relay && npm install && npm run typecheck`.

Prereqs: Node 24+, Windows 11. All milestones (M0–M6) are done: secure-context
spike, model registry + preflight, TLS + QR pairing, dual-channel audio + ASR,
streamed answers, screenshots, chat UI, installer.

## Licensing (optional)

The app can require a **licence key**, with each key locked to **one machine**.
It ships **unlocked** until you configure it, so dev builds are unaffected.

- A **Cloudflare Worker + KV** (free tier) is the activation authority — first
  machine to activate a key binds it; a second machine is refused.
- Keys are minted from a **GitHub Action** ("Mint licence" → Run workflow).
- After activation the app verifies a **signed receipt offline**, so users need
  internet only for the first activation (and a silent re-check every ~30 days).

Full setup and operation: [LICENSING.md](LICENSING.md). Note that no
client-side check is unbreakable in an Electron app — licensing deters casual
sharing and enforces one-machine-per-key, it is not hard DRM.

## Providers

| Role | Provider | Model |
|---|---|---|
| Answers + vision (Best) | Anthropic | `claude-opus-5` (`claude-haiku-4-5` as the latency tier) |
| Speech-to-text | Groq | `whisper-large-v3-turbo` — $0.04/hr, multilingual |
| Fast text (Fastest) | Groq | `openai/gpt-oss-20b` |
| Fast vision / Balanced | OpenAI | `gpt-4o-mini` |
| Optional | Google | `gemini-3.7-flash` |

**Every model ID and price lives in exactly one file**
(`packages/core/src/llm/models.ts`). Groq decommissioned the entire Llama
family on 2026-08-16 while their own quickstart still pasted the dead ID into
sample code. `npm run preflight` asks each provider what it serves *today* and
refuses to start if something we depend on has gone; a weekly CI canary does
the same unattended.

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

Two things this settled: the phone is a real capture device (camera and mic
both work on a LAN origin), and the frame-capture deadline must absorb camera
warm-up (~2.3 s cold, portrait orientation, so downscaling clamps the *longer*
edge). Reproduce with `spike/secure-context/` — see its README.

## Testing

Everything runs offline with no phone, no second device, and no API spend.
21 test files, 334 tests. The relay's room lifecycle (one-use join tokens,
reconnect tickets, kick revocation, frame validation) is tested as pure logic in
`tests/unit/relay-core.test.ts`; the Durable Object itself is exercised with
`wrangler dev` before a deploy, not in CI.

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

## API keys & privacy

Keys live in **Windows DPAPI** via Electron `safeStorage`, main process only —
never in the renderer, never on the phone, never in a file (after the optional
one-time `keys.json` import), never in this repo. `.env` is gitignored and
`.env.example` carries names only. The repo is **private** because fixtures
and session logs accumulate real audio. Keep it that way, and never commit a
key or a recording regardless.

## Scope

This records a conversation involving another person. Every joined device shows
a recording indicator it cannot dismiss, and the session logs consent state.
Nothing here is built to conceal the tool from proctoring software.
