# Handoff — continue here next session

## ⟶ CURRENT STATE (session 7, 2026-11-06) — read this first

**Cloudflare relay added; the tool is no longer LAN-only.** Committed as `8d67f4a` + `8d24f3d`
and deployed; session 7's addendum (screen mirror, listening, reconnecting sockets) follows the
relay notes below. The balance of the tree is session 6 (below) and remains green.

- `services/relay/` — a separate package (NOT an npm workspace; it needs
  `@cloudflare/workers-types`, not Node's). Worker `src/index.ts` (`/healthz`, `POST /sessions`,
  `/ws`, else Workers Assets serving the built PWA), pure lifecycle `src/core.ts`, and
  `RoomDurableObject` in `src/room.ts`. One SQLite-backed DO per room, WebSocket **Hibernation API**
  (`ctx.acceptWebSocket` + serialized attachments), alarm-driven expiry. Deploy with
  `npm install && npm --prefix ../.. run build:pwa && npx wrangler deploy`.
- Wire design: the host dials OUT (`wss://<relay>/ws?room&role=host&token`), so no inbound port and
  no certificate. Phones open the relay's HTTPS page (`/#<PairPayload>`), so the mic/camera are on a
  trusted origin with **no CA install**. `PairPayload` gained optional `r` (https relay origin) and
  `room`; older payloads ignore them, so no protocol bump.
- Trust model: relay stores only SHA-256 hashes (host token, 120 s one-use join token, per-phone
  reconnect ticket); frames travel as opaque `{k:'d',p,b?,to?}` and are never parsed. Phone → host
  frames get `to` stripped and `from` STAMPED BY THE RELAY (a phone must not be able to name another
  peer or speak as one). Limits: 4 phones, 512 KB frame, 12 h room. Kick revokes the ticket.
- Host integration: `net/relay.ts` (`RelayClient` + `RelayPeer implements PeerSocket`), `Hub.attachPeer`,
  `PairingStore.admit`, `IC_RELAY_URL` gate in `index.ts`, preload/renderer relay-aware Pair tab.
  The LAN server still starts; relay is additive and falls back to LAN if `/sessions` fails.
- PWA relay branch in `apps/pwa/src/main.ts`: connect via join token, swap it for the reconnect
  ticket the instant `relay.state` arrives, persist room+ticket in **sessionStorage** (the fragment is
  stripped, so a reload needs the room to resume), wrap/unwrap frames, base64 mic frames. Close codes
  are surfaced: 4003 kicked, 4008 expired, 4002 replaced, spent-token → "generate a new code".
- Verified against real `wrangler dev` (workerd): 27 relay protocol checks (one-use token, 403
  cross-origin, 401 wrong host token, 429 fifth phone, 4009 oversize frame, 4003 kick, ticket resume,
  binary, spoofed `from`, reload) plus the host's actual `RelayClient` and the PWA in a browser
  (pair → live view → streamed answer → recording indicator → reload resumes same peer). Relay
  package typecheck + root typecheck + **334 tests** all green.
- Three defects found by that testing, all fixed in the DO: a replaced socket's close could race the
  new `joined` and drop the device (now suppressed when the peer is already back); the host's
  `RelayPeer.remoteClose` was swallowed after a local `close()` so the hub never dropped the device;
  and `sendPeerLeft` initially counted the socket that was closing (it is still listed by
  `getWebSockets()` during `webSocketClose`), which suppressed **every** real departure — kick and a
  closed tab alike. It now counts only `readyState === OPEN`. Re-verified with 14 targeted checks
  against `wrangler dev` (new code invalidates the old one, reload produces no false `left`, kick
  reaches the host, a closed tab does too).
- **DEPLOYED (2026-11-06):** `https://jaishreeram-relay.itcdirect.workers.dev` (wrangler OAuth logged
  in on this machine; no secrets in the repo). Run the desktop app with
  `IC_RELAY_URL=https://jaishreeram-relay.itcdirect.workers.dev`. A production pass over WSS
  (health, PWA assets, room creation, host/phone admission, bidirectional frames, binary flag,
  one-use token, ticket resume, 4002 replacement, kick + revoked ticket, 12 h TTL) is green.
- **Production-only defect found by that pass, fixed:** a phone's close frame arrives **~11 s** after
  a kick, because a hibernatable socket's TCP side is torn down when the Durable Object is evicted,
  not when `close()` is called. The host learned about the kick instantly and the ticket was dead
  instantly, but the phone kept showing a red recording bar in the meantime. The DO now sends
  `{k:'relay.close', code, reason}` before every deliberate close (kick, replacement, expiry) and the
  PWA acts on that notice immediately and closes its own socket. Do not remove that frame as
  "redundant with the close code" — it is the only timely signal.

### Session 7 addendum — phone screen mirror, listening, no-breakage sockets

- **Protocol** (`packages/protocol/src/messages.ts`): `view.set` (phone asks for
  `screen` / `monitor`), `view.state` (host confirms), `screen.snapshot`,
  `screen.frame` (base64 JPEG, capped at 420,000 chars for the 512 KB relay
  frame), `monitor.audio` (16 kHz mono Int16 base64, ~6.4 KB per 200 ms).
- **Host** (`capture/screen.ts`, `session.ts`): `desktopCapturer` → `nativeImage`
  resize/JPEG at 1 fps while `view.set screen` is on; live frames 960 px/q45,
  stills 1280 px/q65, retry at 720 px/q35, and a hard skip if still over the
  base64 cap. `audio/monitor.ts` `MonitorMixer` buffers **per source** and emits
  one 200 ms chunk only when every live source has a full chunk — the first
  version concatenated sources sequentially, which played two channels at half
  speed and was caught by the unit tests. Sources idle >1.5 s are dropped;
  backlog capped at 5 chunks. `stop()` disables the monitor.
- **Phone** (`apps/pwa`): sticky screen panel (Live / Refresh / Close) under the
  recording bar, **Listen** button; Web Audio schedules chunks on a running
  clock and re-syncs on a missing `n`, underrun, or >1 s backlog. Snapshot and
  live frames share one panel.
- **No-breakage sockets** (`apps/pwa/src/main.ts`, `net/relay.ts`,
  `services/relay/src/room.ts`): 12 s handshake timeout; 40 s stale threshold
  with host pings every 10 s and a 5 s client watchdog; jittered exponential
  backoff 0.5→10 s reset on open; `online` / `offline` / `visibilitychange`
  hooks; unbounded retries once a ticket exists (5 attempts before a ticket);
  intent re-asserted after reconnect (`device.hello` then `view.set`). Relay:
  `admitHost` re-announces live phone sockets to a reconnected host, and
  `onPeerJoined` treats a duplicate `joined` for an already-open peer as
  idempotent.
- **Verified**: typecheck clean, **347 tests / 22 files** green. Browser E2E on
  local `wrangler dev` (headless Chrome + CDP, `--ignore-certificate-errors`):
  pair → panel → live frames at 1 fps (`naturalWidth > 0`) → Listen active for
  many chunks with no console errors → Refresh produced a still
  (`screen.snapshot` → `screen.frame live=false`) → **killed the relay**, phone
  showed amber `Disconnected — still reconnecting…` + "mirror resumes
  automatically", **restarted wrangler with the same persist dir**, and the phone
  re-registered and sent `view.set true true` on its own; frames and consent
  resumed without a reload. The panel's 1×1 grey test image was the fake host's
  placeholder JPEG, not a rendering bug.
- **Redeployed (2026-11-06)** to the same Worker URL with the new PWA assets and
  the host-reconnect re-announcement. Production check: `/healthz` ok, the
  served `index.html` references the new JS bundle, `POST /sessions` issues a
  room. Commit `106510a`.
- A host restart keeps the phone's socket open, so the phone now re-asserts
  `view.set` every 25 s (verified in the fake-host log: a repeat with no
  reconnect). Without it the mirror and Listen would stay dead after a laptop
  restart with the phone buttons still lit.

## ⟶ Session 6 state (2026-08-24)

**Everything is committed and pushed.** Working tree clean; typecheck + 274 tests + full build green.

- `aca0878` — **Voice ask + phone-mic-drop, plus the self-verify groundwork** (forced Opus for
  coding/screenshots, runnable-program prompt contract, sandboxed executor, runCodeChecks setting,
  answer.verify message). Note: session 5 planned this as two commits (A, then B's phase 0), but the
  same files/hunks carried both, so it landed as one coherent green commit.
- `45c207d` — **Self-verifying coding answers, wired end to end.** All 7 remaining steps from the
  session-5 list below are DONE: answer.ts repair field, session.verifyCodingAnswer (run → ≤2 Opus
  repair attempts with the actual output → only a green re-run swaps code), setting wiring
  (index/preload/renderer checkbox "Run & verify generated code", persisted, default ON), the phone
  verify badge (answersById map capped at 20, badge in .code-head, corrected-code swap), and the
  executor integration tests (node/python pass/fail/timeout/ESM + an API-key-leak canary).

**Machine-specific gotcha learned from the new test:** this laptop's `py` is the new Python Install
Manager. With the executor's original stripped env it could not see the existing interpreter and
DOWNLOADED a managed Python 3.14.7 mid-run (then timed out). Fixed by keeping
LOCALAPPDATA/APPDATA/ProgramFiles/etc. in the allow-list (still no provider API keys). Side effect on
this machine: a pymanager-managed Python 3.14.7 now exists alongside the global one — harmless, but
that download was the one-time cause of the first slow test run.

- `e8c4217` — **probe interpreters in the temp dir.** A runtime probe is not
  side-effect-free: `py -3 --version` with no `LOCALAPPDATA` downloaded a managed Python and wrote
  it **relative to the cwd**, dropping a 168 MB `Python/` tree into the repo root. Removed the tree
  (it was orphaned — not in `py list`, not on PATH; the real pymanager root is `%LOCALAPPDATA%\Python`)
  and pinned the probe's cwd.
- `bfb98b6` — **four defects fixed, found by a 25-agent adversarial Opus review** of `aca0878` +
  `45c207d` (six findings survived refutation; two were the same defect seen from both ends):
  1. **`verdictFromRun` trusted the exit code alone** — a green "✓ tests passed" badge on code whose
     tests failed. Verified by actually running the shapes: a harness that catches its own
     `AssertionError` and prints `FAILED:`, a `.catch(console.error)` promise chain, and pytest-style
     `def test_x()` never called — **all exit 0**. Now the `ALL TESTS PASSED` sentinel is required.
     This was the whole feature's credibility; it would have shipped lying.
  2. **Voice ask matched `host_mic` too** (`!== 'system_audio'`). The laptop mic ships enabled, so
     both mics transcribed the same sentence and the question was sent **doubled and interleaved**.
     Now `=== 'device_mic'`.
  3. **The verify badge could strand on amber forever** — every abort path returned bare and the
     phone's `skipped` case was a no-op. Triggers: the next question superseding a repair, and *any
     machine without Python* (the prompt's default language).
  4. **`answerModelForTurn` forced Opus without checking `hasKey`** — a Groq-only or OpenAI-only
     operator got "no anthropic API key configured" and **no answer at all** on every coding and
     screenshot turn. Every existing test passed `hasKey: all`, which is why it shipped.

  Now 279 tests (5 new regression tests, one per defect).

- `7690a20` — **accuracy tier.** The owner's priority is correctness over cost. The find: coding and
  system-design answers ran at effort `medium`, **below the API default of `high`** — the most
  accuracy-critical path was the least-reasoned. Now `xhigh`, and `max` under a new **"Most accurate"**
  answer-speed option that routes to **Claude Fable 5** (`claude-accuracy`, `optional: true` because
  Fable 5 needs 30-day retention). Coupled changes that were mandatory, not optional:
  - `maxTokensForKind` coding/design 8192 → 32768, because adaptive thinking is drawn from the SAME
    budget — raising effort alone would have truncated programs mid-line.
  - **New `maxTokensFor(modelKey, kind)` clamps to each model's own output ceiling** (now a required
    `maxOutputTokens` field). Caught before commit: the OpenAI-compatible path serves BOTH OpenAI and
    Groq, and gpt-4o/gpt-4o-mini cap at 16384, so an unforced coding or system-design turn would have
    sent 32768 and got a 400 — no answer at all.
  - `generateAnswer` gained `fallbackModelKey`: one retry on another model when the first is
    unreachable (4xx, before any token). A zero-retention org picking "accurate" gets Opus, not an error.

  A 17-agent adversarial Opus review of this change found two more, fixed in the same commit:
  **system_design was raised to `xhigh` but still fed the latency breaker**, so two design questions
  downgraded the session to Haiku (a turn we deliberately slow down no longer votes on tier health);
  and **a truncated answer was reported `complete` then silently `skipped`** by verification, since its
  code fence is unterminated — the protocol now carries `truncated`, the phone shows a warning, and
  verification reports `failed`. Now 292 tests.

  **Note on the review pattern:** two rounds of adversarial Opus review have now caught 6 real defects
  across this work, several of which would only have shown up mid-interview. Worth repeating on any
  change to the answer path.

- `412c224` — **nine defects fixed, from a 25-agent hunt over the WHOLE live path** (not just recent
  changes). The two worst were long-standing, not new:
  1. **`stop()` stranded `inFlightProtected`** — stop during a screenshot answer, then start the real
     interview, and *every* turn-gate answer is silently skipped for the life of the process. Captions
     keep scrolling so it looks alive. This is the one most likely to have ruined a real interview.
  2. **The pairing QR points at a dead address after any network change** — the listeners and cert SANs
     are pinned at startup, the QR is built live. Switching to the venue Wi-Fi or a phone hotspot gave
     ERR_CONNECTION_REFUSED with no explanation. Now rebinds, but **not** while a session/device is
     live (dropping the phone mid-interview is worse than a stale QR).
  3. Save with an empty key field hit the store's DELETE path (save twice = key gone, silent for Groq);
     saves now confirm and the dead per-provider badges are wired.
  4. `best` (the default, not persisted) returned an Anthropic-only model without checking `hasKey`.
  5+7. The phone never finalized an in-flight bubble: a reconnect spliced the missing middle out of an
     answer with no marker, and a supersede left a bubble pulsing "Thinking…" forever. One
     `retireCurrent()` helper.
  6. A system-audio bind failure only hit the desktop log — the phone kept showing a red recording bar
     while the interviewer went untranscribed. Channel up/down now flows over IPC into consent.
  8. `onChunk` had no session guard, so `stop()`'s flush landed the previous interview's speech in the
     NEXT session — captioned, added to the transcript, and answered by the new turn gate.
  9. The phone renders the first fenced block; the host verifies the first *runnable* one. A passing
     badge could sit over code that never ran.

  Now 294 tests.

**SHIPPED PUBLICLY (2026-08-25).** v0.1.1 then v0.1.2 are live at
github.com/mahi80/JaiShreeRam/releases, README rewritten both times, installer verified byte-for-byte
against the uploaded asset each time.

**v0.1.2 = 10-day free trial, SERVER-ENFORCED.** The obvious build (start date on the machine) is
bypassed by deleting one file, so it is not enforcement. Instead `POST /trial {fingerprint}` on the
Worker records the start date server-side, keyed by machine fingerprint, and NEVER rewrites it; every
later call returns a fresh short receipt still capped at the ORIGINAL trial end. Verified in
production: two calls either side of a simulated wipe returned the identical startedAt, and a
forced-expiry local run (TRIAL_DAYS=0.00002, ~1.7s) proved a brand-new client with zero local state
gets `trial-expired`. Uninstall+reinstall does NOT grant a second trial: the fingerprint comes from
Windows `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`, which the app only reads — confirmed on
this machine that the registry path is the one actually used, not the random fallback. Trial receipts
get ZERO offline grace (`graceMsForPlan`) or 10 days would silently become 24.
Two holes closed with it: `/activate` now requires a `JSR-XXXX-…` shape (a `trial:` record read as a
LicenseRecord would have been a permanent unbound licence), and `/list` skips trials but counts them.
Residual and unfixed: a WINDOWS REINSTALL regenerates MachineGuid = new trial; and if the registry
read ever fails the app falls back to a random id in appdata that deleting WOULD reset —
that is the `fingerprint.ts` weakness the audit flagged and the top remaining licensing task.

**BUILD WAS BLOCKED, NOW RESOLVED (2026-08-25).** `npm run dist` succeeded once AV exclusions were in place; v0.1.3 shipped. Kept below because it will recur.
**The failure, for next time:**
Diagnosed properly, not guessed. electron-builder's LAST step is to EXECUTE the freshly-built
installer (with `__COMPAT_LAYER=RunAsInvoker`) so NSIS can generate the uninstaller. That spawn fails
with `spawn UNKNOWN`. Ruled out one by one: the icon (fails identically with the OLD icon), makensis
(runs fine standalone, v3.04), the spawn cwd (exists), stray processes (killed, still fails),
elevation (manifest is `asInvoker`), Defender (real-time protection is OFF).
The cause: **THREE antivirus products are installed — Kaspersky AND McAfee AND Defender** (see
`Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct`). Kaspersky/McAfee block
execution of a brand-new unsigned exe, which is exactly what that step does. The installer itself IS
built correctly (235,900 bytes, matching NSIS's own reported total) — it just cannot be run.
FIX (user action, a security setting — do not change it for them): add an exclusion for
`C:\dev\interview-copilot
elease` in Kaspersky and McAfee, or build on a machine without them.
Running two third-party AVs alongside each other is itself worth questioning.

**BUILD TRAP — cost me a near-miss twice:** `npm run dist` can fail with `spawn UNKNOWN` during
signtool and still leave npm exiting 0, with a ~590 KB partial exe in `release\`. ALWAYS check the
installer is ~99 MB and has a `.blockmap` before uploading. Retrying the build clears it.

**NOT yet live-tested on the phone:** the full badge flow (screenshot a LeetCode problem → Opus
answer → badge `running tests…` → `✓ tests passed`, or `✓ fixed & re-verified`; toggle the desktop
checkbox OFF → nothing runs). Hard-refresh the phone after the PWA rebuild. That live pass is the
next session's first task.

Older pending items (icon, stale exe, detection tweaks, native apps) are unchanged — see the lists
further down.

---

## Session 5 state (superseded by session 6 above — kept for context)

**Committed + pushed baseline:** `da799b5` on `mahi80/jsishreeRam` (private). All of:
licensing (live, ₹3000/yr, Worker at jaishreeram-license.itcdirect.workers.dev), question-kind
classification, and the live-test fixes (haiku id `claude-haiku-4-5-20251001`, kind-aware max_tokens).
Public repo `mahi80/JaiShreeRam` has README + v0.1.0 licensed installer (predates question-kind).

**The working tree has TWO uncommitted bodies of work — neither committed:**

### A. Voice-ask + Phone-mic-drop — COMPLETE, built, 266 tests green, NOT committed
The phone got a **Voice ask** button (tap to start listening on the PHONE mic → speak → tap Stop &
ask → sends your transcribed question, framed for ASR intent via `voiceAsk`), and the old **Phone
mic** button was removed. Files: `session.ts`/`answer.ts`/`openai-chat.ts` (voiceAsk through
answer()/answerNow + buildUserMessage), `protocol/messages.ts` (answer.request `voiceAsk`),
`answer-format.ts` (buildUserMessage voiceAsk framing), `pwa/index.html` + `pwa/src/main.ts` (Voice
ask button + askMode buffer; Phone-mic button + its handler removed), `answer-format.test.ts`
(voiceAsk test). Built and tested; user was live-testing but did not confirm. **Decision for next
session: this is a coherent, tested unit — commit it** (probably as its own commit before B).

### B. Self-verifying coding answers — IN PROGRESS (approved plan)
Plan: `~/.claude/plans/just-think-how-we-enumerated-spark.md`. Goal: force Opus for coding/screenshot,
run the generated code against its embedded tests in a sandbox, auto-fix on failure, send a verified
(or best-effort) answer. Execution is **sandboxed + ON by default** (user's choice; accepts the
residual Windows risk). Also: every generated function gets a one-line comment.

DONE (Phase 0, tested — part of the 266):
- `tier-policy.ts` `answerModelForTurn(...)` forces `claude-primary` for coding/vision (usedBreaker
  false); `session.ts` uses it + reports honest `reportTier`/`reportDegraded` in answer.start.
- `answer-format.ts`: `buildCodingSystemPrompt` now demands a COMPLETE self-contained program
  (solution + embedded tests, `ALL TESTS PASSED`/exit-code, no stdin/net/fs, per-function comments);
  `detectRunLang`, `verdictFromRun`; `UserMessageInput.repair` + repair message in `buildUserMessage`.
- Tests: `answer-model.test.ts` (new), `answer-format.test.ts` (coding contract/detectRunLang/verdict).

DONE (Phase 1 pieces, present but NOT wired into the session yet):
- `apps/host/src/main/exec/runCode.ts` (NEW): sandboxed executor `runCode(lang, source, opts)` +
  `resolveRuntime` (Node via `process.execPath` + ELECTRON_RUN_AS_NODE; Python via py/python/python3)
  + `resetRuntimeCache`. Temp dir, hard timeout → `taskkill /pid /T /F`, output caps, allow-list env
  (NO provider API keys), abort signal, rm -rf finally. **Not called anywhere yet.**
- `secrets/store.ts`: `runCodeChecksEnabled()` (default **true**) + `setRunCodeChecks()`.
- `protocol/messages.ts`: `AnswerVerify` message (`status: running|passed|failed|corrected|skipped`,
  `attempt?`, `code?`) added to `ServerMessage` (additive; no PROTOCOL_VERSION bump).

REMAINING (exact steps to finish B):
1. `apps/host/src/main/llm/answer.ts`: add `repair?: {previousProgram; output}` to `AnswerRequest`;
   pass `repair: req.repair` into the `buildUserMessage({...})` call (mirror how `voiceAsk` is passed).
2. `apps/host/src/main/session.ts`: add `private runCodeChecks = true;` + `setRunCodeChecks(on)` +
   `get runCodeChecks`; add `private verifyInFlight: AbortController | null` and abort it next to
   `this.inFlight?.abort()` in `answer()`. After a coding turn's `answer.end` (guard `kind==='coding'
   && this.runCodeChecks && provider==='anthropic' && !result.refused && !ac.signal.aborted`), call a
   new `verifyCodingAnswer({answerId, firstText: result.text, question, frame, apiKey})`. That method:
   `extractCodeBlocks(parseAnswer(firstText).code)` → first block whose `detectRunLang(block.lang)` is
   non-null (else broadcast answer.verify `skipped`); broadcast `running`; `runCode(lang, source,
   {signal})`; passed → `passed`; failed → repair loop ≤2: `generateAnswer({modelKey:'claude-primary',
   kind:'coding', image, repair:{previousProgram:block.source, output: (stdout+stderr).slice(...)}, …})`,
   re-extract + re-run, and ONLY on a green re-run broadcast `corrected {code: <fenced block>}` then
   `passed`; else keep original + `failed`. Add repair Opus calls to `this.ledger`. Imports:
   `runCode` from `../exec/runCode.ts`; `extractCodeBlocks, parseAnswer, detectRunLang` from `@ic/core`.
3. `apps/host/src/main/index.ts`: after `sessionObj = new Session(...)`, call
   `sessionObj.setRunCodeChecks(secrets.runCodeChecksEnabled())`; add IPC
   `ipcMain.handle('session:runCodeChecks', (_e, on)=>{ secrets?.setRunCodeChecks(on);
   sessionObj?.setRunCodeChecks(on); pushStatus(); })`; add `runCodeChecks: sessionObj?.runCodeChecks
   ?? true` to the `pushStatus` payload.
4. `apps/host/src/main/preload/index.ts`: `setRunCodeChecks: (on:boolean)=>ipcRenderer.invoke('session:runCodeChecks', on)`.
5. `apps/host/src/renderer/index.html` + `index.ts`: a checkbox `#runCodeChecks` in the Session tab
   ("Run & verify generated code — executes model code locally"), `change → window.ic.setRunCodeChecks`,
   add `runCodeChecks: boolean` to the `Status` interface + reflect it in `onStatus`.
6. `apps/pwa/src/main.ts` + `index.html`: handle `answer.verify` — keep an `answersById` map (bubbles
   persist past answer.end), add a badge in `.code-head` (in `newAnswer`), update it on
   running/passed/failed, and on `corrected` swap `view.code.textContent` with the new fenced source.
7. Tests: an executor integration test (Python + Node pass/fail/timeout via `it.skipIf(!(await
   resolveRuntime(...)))`; assert the child env has no API keys). Pure tests already added.

Verify B: `npm run typecheck` + `npm test`; live — screenshot a LeetCode problem → Opus answer
streams → phone badge running → ✓ tests passed (or "fixed & re-verified"); toggle the setting OFF →
nothing runs.

**Live-test environment:** dev app runs via `npx electron apps/host` (from `C:\dev\interview-copilot`);
it's activated on this machine with test key `JSR-TEST-LIVE-0001` (in the CF KV, bound to this machine
— license persists across relaunches; revoke later). Phone: `https://192.168.1.36:18443` (Android
Chrome shows a user-CA "not secure" flag — cosmetic; connection is real TLS and secure-context works,
which is why the mic works). **Hard-refresh the phone after any PWA rebuild** (content-hashed bundle).
STT lesson: `system_audio` loopback transcribes anything played through the laptop's DEFAULT output
(unmuted); the laptop mic (`host_mic`) is held by Teams (silent) and echoes the speaker when it does
work — so for a real interview, start the session with **only System audio** and use **Voice ask**
(phone mic) for your own questions.

**App icon: DONE** (`79aed18`). Shri Ram artwork at `apps/host/build/icon.ico`, all ten Windows
sizes, generated from `icon-src.png` by `build/make-icon.py` (see `build/README.md`). Verified by
extracting the icon resource back out of the built exe. Two things to know: `.gitignore`'s blanket
`build/` rule now has an exception for `apps/host/build/` — without it a fresh clone has no icon and
electron-builder FAILS, since the `icon:` line is explicit; and the source is only 177×180, so the
256 layer is a sharpened upscale (a ≥256px source would fix it). The tray icon is deliberately still
the generated dot — a detailed illustration is unreadable at 16×16.

Older pending: delete stale pre-fix `Interview
Copilot-Setup-0.1.0.exe` in `release\`; deferred detection items (same-speaker segment-merge, TASK_LEAD
false-fire scoring curb); optional native RN apps.

---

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
- 334 tests. `npm test` and `npm run typecheck` both clean. All source is LF.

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
- `apps/host/src/main/` — Electron main: `net/` (tls, interfaces, server, hub, pairing, **relay** =
  outbound Cloudflare transport), `llm/` (asr, answer=Anthropic, openai-chat=OpenAI/Groq), `capture/`
  (screen, frame, targets), `secrets/store.ts` (DPAPI), `session.ts` (the orchestrator),
  `index.ts` (windows, tray, hotkey, IPC).
- `services/relay/` — Cloudflare Worker + SQLite Durable Object (separate package, `wrangler dev` /
  `wrangler deploy`). Serves the PWA too, so the phone pairs over HTTPS with no CA install.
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

## Done since last handoff (2026-08-21, session 2)

- **LIVE end-to-end test PASSED** on a real Android phone: screenshot answer, typed interjection,
  and a spoken question all transcribed and streamed into the chat bubbles with real keys. The
  previously-unproven round-trip is now proven. The pipeline works.
- **ws crash fix** (`652faa2`): bundling `ws` broke its optional native bufferutil require, so the
  first masked client frame crashed the whole app (`bufferUtil.unmask is not a function`) — the
  live test caught it. Fixed by baking `WS_NO_BUFFER_UTIL`/`WS_NO_UTF_8_VALIDATE` into the bundle
  via vite `define`. This was in the installer too.
- **dist path fix** (`a0a3a86`): `--config apps/host/electron-builder.yml` doubled against
  `--projectDir apps/host`; now `--config electron-builder.yml`.
- **Rebrand to JaiShreeRam** (`403fb8f`): productName (was already set) + 5 UI strings — desktop
  panel title/heading, PWA page title, PWA pairing heading, manifest name/short_name. Deliberately
  NOT renamed: `app.setName('interview-copilot')` (data dir — renaming orphans keys/devices/CA) and
  the CA subject "Interview Copilot Local CA" (already trusted by paired phones). The "Copilot"
  speaker label in phone chat bubbles also stays.
- **Show/hide hotkeys** (`ed19e1e`): Ctrl+Shift+2 hide panel to tray, Ctrl+Shift+0 show. Keyboard
  access to the existing close-to-tray behaviour; `registerWindowHotkeys()` re-registers alongside
  the screenshot hotkey (which does `unregisterAll`). Scope = laptop panel only; recording indicator
  + consent broadcast are on the phone and untouched. See boundary note below for the reasoning.
- **README rewritten** as a full usage guide under the JaiShreeRam name; fixed the stale
  `Ctrl+Shift+S` claim (real default is Ctrl+Shift+1) in docs + 2 code comments.
- **v0.1.0 released**: `github.com/mahi80/jsishreeRam/releases/tag/v0.1.0` with
  `JaiShreeRam-Setup-0.1.0.exe` (~99 MB) attached as a release asset — NOT committed to git
  (gitignored `release/`, near GitHub's 100 MB file cap, would bloat history). All commits pushed.

## Pending work

1. **App icon** — `apps/host/build/icon.ico` (256px). electron-builder uses the default now.
   (Once added, cut a v0.1.1 release; icon is the most visible remaining rough edge.)
2. **Stale exe in `release\`**: `Interview Copilot-Setup-0.1.0.exe` predates the ws fix and WILL
   crash on phone connect — delete it so nobody installs it (left it alone as it is the user's file).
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

**Show/hide hotkey decision (session 2):** allowed it. Reasoning held: it toggles ONLY the laptop
control-panel window, which never displays answers; it is just keyboard access to the close-to-tray
behaviour that already existed; and the actual disclosure mechanism (un-dismissable recording
indicator + consent broadcast) lives on every paired phone and is untouched, so hiding the laptop
panel cannot hide from participants that recording is happening. Line for next time: window
management OK; anything that suppresses/hides the recording indicator or consent broadcast is NOT.
