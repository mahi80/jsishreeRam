# Licensing — setup & operation

JaiShreeRam can require a **licence key** to run, with each key locked to **one
machine**. This is optional: builds ship **unlocked** until you configure a
public key, so you are never shut out of your own dev build.

## How it works

```
  You (GitHub Action "Mint licence")          Customer's laptop
        │  POST /mint (admin token)                  │
        ▼                                            │  first launch, no licence
  ┌─────────────────────┐   POST /activate           ▼
  │ Cloudflare Worker   │◄──── {licenseKey, ────  app shows Machine ID + key box
  │  + KV binding ledger │       fingerprint}         │
  │  (private key here)  │────► signed receipt ─────► stored (DPAPI), verified
  └─────────────────────┘                            offline on every launch
```

- The **Worker** is the only authority for "which machine claimed this key". The
  first machine to activate a key binds it (recorded in KV); a second machine
  gets `in-use`. That is what makes "one machine per key" real.
- The Worker returns a **signed activation receipt**. The app verifies it
  **offline** against an embedded public key on every launch, so no internet is
  needed again until the receipt's 30-day expiry — then it re-activates silently
  (which is also how revocation eventually bites).
- The **private key never ships**. It lives only as a Worker secret. The app has
  only the public key.

**Honest limits.** No client-side check is unbreakable — the app is Electron
(JavaScript you can unpack), so a determined person can patch out the gate.
Code-signing raises the bar but does not close it. Licensing here stops casual
sharing and enforces one-machine-per-key for honest users; it is not DRM against
a skilled cracker. Also: KV is eventually consistent, so two *simultaneous*
first activations of the same key could both succeed (negligible in practice);
and the offline grace period trusts the local clock.

## One-time setup

### 1. Generate the keypair

```bash
cd services/license-server
npm install
npm run keygen
```

It prints two values. Keep the private one secret.

### 2. Deploy the Worker (Cloudflare free tier)

```bash
cd services/license-server
npx wrangler login
npx wrangler kv namespace create LICENSES     # paste the printed id into wrangler.toml
npx wrangler secret put SIGNING_KEY_PKCS8      # paste the PRIVATE value from keygen
npx wrangler secret put ADMIN_TOKEN            # paste any long random string
npx wrangler deploy                            # note the printed https://…workers.dev URL
```

### 3. Point the app at it

Edit [`apps/host/src/main/license/config.ts`](apps/host/src/main/license/config.ts):

```ts
publicKeyRawB64: 'PASTE_THE_PUBLIC_VALUE_FROM_KEYGEN',
activationUrl:   'https://jaishreeram-license.<you>.workers.dev',
```

The moment a real public key is in place, `LICENSE_CONFIG.enabled` flips true and
the built app enforces activation.

### 4. Wire up key minting in GitHub

Repo → Settings → Secrets and variables → Actions, add:

- `LICENSE_WORKER_URL` — the Worker URL from step 2
- `LICENSE_ADMIN_TOKEN` — the same `ADMIN_TOKEN` you set on the Worker

### 5. Build the installer

```bash
npm run dist
```

Ship `release\JaiShreeRam-Setup-0.1.0.exe`. It now requires a licence.

## Day-to-day: issuing keys

1. GitHub → **Actions** → **Mint licence** → **Run workflow**. Enter the customer
   note, plan, and validity days (0 = perpetual). The new key appears in the run
   summary.
2. Send the customer the key. On first launch they paste it into the activation
   screen (their Machine ID is shown there too, for support).

**Revoke** a key: Actions → **Revoke licence** → enter the key. It stops working
once that machine's current receipt expires (default 30 days).

## Tuning

- **Receipt lifetime / max offline window**: `RECEIPT_TTL_DAYS` in
  [`wrangler.toml`](services/license-server/wrangler.toml) (default 30) plus the
  app's `graceMs` in `config.ts` (default 14 days). A user can be offline for up
  to roughly TTL + grace before needing to reconnect once.
- **Per-licence expiry**: keys default to **365 days, counted from first
  activation** (a key can sit unsold and the customer still gets a full year).
  Pass `expDays` when minting to change it (`0` = perpetual). When a licence
  expires the app locks at its term and tells the user to email support for a
  new key.

## Turning licensing back off

Restore the placeholder `publicKeyRawB64` in `config.ts` (or build from a branch
that has it) and rebuild — the app runs unlocked again.
