# JaiShreeRam licence server

A single Cloudflare Worker + one KV namespace. It is the authority for
"which machine claimed this key" and signs the activation receipts the app
verifies offline. Full walkthrough: [`../../LICENSING.md`](../../LICENSING.md).

## Endpoints

| Method | Path | Auth | Body | Returns |
|---|---|---|---|---|
| POST | `/activate` | none | `{ licenseKey, fingerprint }` | `{ receipt, plan }` |
| POST | `/mint` | `Bearer ADMIN_TOKEN` | `{ plan?, note?, expDays? }` | `{ licenseKey, plan, expDays, note }` |
| POST | `/revoke` | `Bearer ADMIN_TOKEN` | `{ licenseKey }` | `{ ok: true }` |
| GET | `/health` | none | — | `{ ok: true }` |

Error responses are `{ error: <code> }` with codes the app understands:
`invalid`, `expired`, `revoked`, `in-use`, `unauthorized`, `server`.

## Commands

```bash
npm install
npm run keygen      # generate the Ed25519 keypair (run once)
npm run typecheck   # tsc against @cloudflare/workers-types
npm run dev         # wrangler dev (local)
npm run deploy      # wrangler deploy
```

## Secrets & config

- `SIGNING_KEY_PKCS8` (secret) — base64 PKCS8 Ed25519 private key. **Private.**
- `ADMIN_TOKEN` (secret) — gates `/mint` and `/revoke`.
- `RECEIPT_TTL_DAYS` (var, `wrangler.toml`) — receipt validity, default 30.
- KV binding `LICENSES` — the id goes in `wrangler.toml`.

## Notes

- KV is eventually consistent: the activate read-then-write binding has a tiny
  double-activation window under simultaneous first use. Use Durable Objects if
  you need strict once-only semantics.
- Nothing here logs secrets or the signing key.
