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

## Day-to-day: issuing a key when a customer sends their Machine ID

There are **two locking modes** — pick per key:

- **Lock on first activation (default):** mint a generic key; it auto-locks to
  whichever machine activates it first. Simplest, and forgiving if the customer's
  hardware changes. Keep the Machine ID they sent in the `note` for your records.
- **Lock to a Machine ID at mint (strict):** paste the customer's Machine ID into
  the `machineId` field when minting. The key then **only ever works on that one
  machine** — useless to anyone else even if it leaks. Trade-off: if the customer
  reinstalls Windows their Machine ID changes and they'll need a fresh key.

To mint a key:

1. Go to the private repo → **Actions** tab → **Mint licence** (left sidebar) →
   **Run workflow**.
2. Fill in:
   - **note** — the customer's name/email and their Machine ID, e.g.
     `Ravi <ravi@x.com> — MachineID: a1b2c3…`
   - **plan** — `standard`
   - **expDays** — `365` (the default; `0` = perpetual)
   - **machineId** — leave **blank** for lock-on-activation, or paste the
     customer's Machine ID for a strictly pre-locked key.
3. Click **Run workflow**, wait ~15 seconds, open the run, and copy the key from
   the **"Licence minted"** summary (`JSR-XXXX-XXXX-XXXX-XXXX`) — it also shows
   **Locked to**. The key is in the run **summary**, not the logs.
4. Email that key to the customer. They paste it into the app's activation screen
   (which shows their Machine ID) and click **Activate**.

CLI equivalent (key still appears on the run's summary page):

```bash
# lock on first activation
gh workflow run mint-license.yml --repo mahi80/jsishreeRam \
  -f note="Ravi ravi@x.com" -f expDays=365

# pre-lock to a specific Machine ID
gh workflow run mint-license.yml --repo mahi80/jsishreeRam \
  -f note="Ravi ravi@x.com" -f expDays=365 -f machineId=a1b2c3...
```

**Move a customer to a new machine** (e.g. they reinstalled Windows, changing
their Machine ID): revoke the old key and mint a new one.

**Revoke** a key: Actions → **Revoke licence** → enter the key. It is refused at
activation immediately, and any machine already running it locks at its next
online re-check (within the 30-day receipt window).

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
