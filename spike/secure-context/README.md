# M0 — Secure-context spike

**The question:** on *this* Android phone, which trust tier makes
`navigator.mediaDevices` available on a LAN origin?

Everything else in the project waits on the answer. On `http://192.168.1.36`,
Android Chrome leaves `navigator.mediaDevices` **undefined** — no mic, no camera,
no service worker, no install-to-homescreen. Since the phone is meant to capture,
TLS is a blocker, not a nicety.

## Already verified on this machine (no phone needed)

| Check | Result |
|---|---|
| Interface filter excludes WSL `172.26.112.1` | ✅ only `192.168.1.36` selected |
| Leaf SAN encodes as iPAddress, not dNSName | ✅ `IP Address:192.168.1.36` |
| Chain validates against the local CA | ✅ Node TLS `authorized: true` |
| Hostname matching is actually enforced | ✅ rejects a name absent from the SAN |
| WSS echo over the LAN IP | ✅ 9 ms round-trip |
| `ca.crt` over plain HTTP | ✅ 200, `application/x-x509-ca-cert` |

**Gotcha worth remembering:** `curl` on Windows uses the **Schannel** backend,
which hard-fails with *"the revocation status is unknown"* because a local CA
publishes no CRL. That is not a trust failure. Use
`curl --ssl-revoke-best-effort --cacert certs/ca.crt ...` when testing from
Windows, or just use Node. Android Chrome soft-fails revocation for
user-installed roots, so this does not affect the phone.

## Run it

```powershell
# once, elevated (right-click PowerShell -> Run as administrator)
cd C:\dev\interview-copilot\spike\secure-context
.\setup-lan.ps1
```

```bash
npm start
```

Two QR codes print. Scan the **first** (CA install), then the **second** (test page).

## The trust ladder — work down until one tier works

| Tier | Mechanism | Cost if it works |
|---|---|---|
| **1** | Install `ca.crt` into the Android **user** trust store | One-time. Needs a screen lock set on the phone. |
| **2** | Skip the CA, open the HTTPS page, "Advanced → Proceed" | Warning every session. **Unverified** that this grants secure context on Android Chrome in 2026 — this spike settles it. |
| **3** | USB: `adb reverse tcp:18443 tcp:18443`, browse `http://localhost:18443` | Guaranteed. Kills secure-context *and* AP-isolation problems at once. Tethered by cable. |
| **4** | Plain HTTP, **display-only** | Always works. No mic, no camera. The floor the product must never fall below. |

## What to record

The test page prints a verdict plus timings. Note down:

1. Which tier you reached, and whether `window.isSecureContext` was `true`.
2. Whether the CA install needed a screen lock, and whether Android showed a
   "network may be monitored" warning afterwards.
3. **The rear-camera first-frame time.** This decides whether the frame-capture
   deadline can be 2500 ms or must be ~8000 ms. Live Android camera warm-up is
   typically 1.5–3 s, which is why the plan already assumes 8000 ms — this
   measures it rather than guessing.
4. Whether the WebSocket echo connected (if it times out at 8 s on a network
   where HTTPS loaded, that is AP isolation).

## Undo

```powershell
.\teardown-lan.ps1   # elevated; removes both rules, Wi-Fi back to Public
```
