/**
 * JaiShreeRam licence server — a Cloudflare Worker that is the single authority
 * for "which machine claimed this key". Free-tier friendly: one Worker + one KV
 * namespace, no database.
 *
 * Endpoints
 *   POST /activate  { licenseKey, fingerprint }  -> { receipt, plan }
 *   POST /trial     { fingerprint } -> { receipt, plan:'trial', endsAt }
 *   POST /mint      (admin)  { plan?, note?, expDays? } -> { licenseKey, ... }
 *   POST /revoke    (admin)  { licenseKey } -> { ok }
 *   GET  /list      (admin)  ?cursor= -> { keys, cursor, listComplete }
 *   GET  /health    -> { ok }
 *
 * The private Ed25519 key lives ONLY here, as the SIGNING_KEY_PKCS8 secret; the
 * app embeds only the matching public key and verifies receipts offline. See
 * ../README.md and ../../LICENSING.md.
 *
 * Consistency note: KV is eventually consistent, so two simultaneous first
 * activations of the same key on two machines could in theory both bind. For a
 * licence gate this window is negligible; use Durable Objects if you need
 * strict once-only semantics.
 */

export interface Env {
  LICENSES: KVNamespace;
  /** base64 PKCS8 of the Ed25519 private key (wrangler secret). */
  SIGNING_KEY_PKCS8: string;
  /** Shared secret required by /mint and /revoke (wrangler secret). */
  ADMIN_TOKEN: string;
  /** Days a receipt stays valid before the app re-activates. Default 30. */
  RECEIPT_TTL_DAYS?: string;
  /** Length of the built-in free trial in days. 0 disables it. Default 10. */
  TRIAL_DAYS?: string;
}

interface LicenseRecord {
  plan: string;
  note: string;
  createdAt: number;
  /** License-level expiry in days from createdAt; 0 = perpetual. */
  expDays: number;
  revoked: boolean;
  fingerprint: string | null;
  activatedAt: number | null;
}

const JSON_HEADERS = { 'content-type': 'application/json' };

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (req.method === 'GET' && url.pathname === '/health') return json({ ok: true });
      if (req.method === 'POST' && url.pathname === '/activate') return activate(req, env);
      if (req.method === 'POST' && url.pathname === '/trial') return trial(req, env);
      if (req.method === 'POST' && url.pathname === '/mint') return mint(req, env);
      if (req.method === 'POST' && url.pathname === '/revoke') return revoke(req, env);
      if (req.method === 'GET' && url.pathname === '/list') return list(req, env);
      return json({ error: 'not-found' }, 404);
    } catch (e) {
      // Log server-side only; never echo internal exception text to callers.
      console.error('license-server error', e);
      return json({ error: 'server' }, 500);
    }
  },
};

// --- activation ------------------------------------------------------------

async function activate(req: Request, env: Env): Promise<Response> {
  const body = await readJson(req);
  const licenseKey = str(body['licenseKey']);
  const fingerprint = str(body['fingerprint']);
  if (!licenseKey || !fingerprint) return json({ error: 'invalid' }, 400);
  // Only real licence keys reach the licence path. Without this, a trial record
  // (stored under `trial:<fp>`) could be fetched here and read as a
  // LicenseRecord - its missing fields would make expDays NaN and leave it
  // unrevoked and unbound, i.e. a permanent licence. Deliberately shape-only,
  // not alphabet-strict, so hand-made keys like JSR-TEST-LIVE-0001 still work.
  if (!/^JSR-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(licenseKey)) {
    return json({ error: 'invalid' }, 404);
  }

  const raw = await env.LICENSES.get(licenseKey);
  if (!raw) return json({ error: 'invalid' }, 404);
  const rec = JSON.parse(raw) as LicenseRecord;

  if (rec.revoked) return json({ error: 'revoked' }, 403);

  const now = Date.now();
  // Machine lock. The fingerprint may be pre-set at mint (a key locked to one
  // Machine ID up front) or unset (locks to the first machine that activates).
  // Either way, a mismatch is refused.
  if (rec.fingerprint && rec.fingerprint !== fingerprint) {
    return json({ error: 'in-use' }, 409);
  }
  if (!rec.fingerprint) rec.fingerprint = fingerprint;

  // The licence term runs from FIRST activation (tracked by activatedAt), not
  // from mint - a key can sit unsold, or be pre-bound, and the customer still
  // gets their full year from when they actually start.
  const firstActivation = !rec.activatedAt;
  const anchor = rec.activatedAt ?? now;
  const licenseExpMs = rec.expDays > 0 ? anchor + rec.expDays * 86_400_000 : 0;
  if (licenseExpMs && now > licenseExpMs) return json({ error: 'expired' }, 403);

  if (firstActivation) {
    rec.activatedAt = now;
    await env.LICENSES.put(licenseKey, JSON.stringify(rec));
  }

  const ttlDays = Number(env.RECEIPT_TTL_DAYS ?? '30') || 30;
  const nowSec = Math.floor(now / 1000);
  let expSec = nowSec + ttlDays * 86_400;
  if (licenseExpMs) expSec = Math.min(expSec, Math.floor(licenseExpMs / 1000));

  const receipt = await signReceipt(
    { v: 1, licenseId: licenseKey, fp: fingerprint, plan: rec.plan, iat: nowSec, exp: expSec },
    env,
  );
  return json({ receipt, plan: rec.plan });
}

// --- free trial ------------------------------------------------------------

/** Machine fingerprints are exactly 32 lowercase hex chars (see fingerprint.ts). */
const FINGERPRINT_RE = /^[0-9a-f]{32}$/;

/** KV key for a machine's trial record. The prefix keeps it out of /activate. */
const trialKey = (fp: string): string => `trial:${fp}`;

interface TrialRecord {
  /** Server time of the machine's FIRST ever trial request. Never rewritten. */
  startedAt: number;
}

/**
 * The built-in free trial, and the reason it cannot simply be reset.
 *
 * The start date is remembered HERE, against the machine fingerprint, on the
 * server's own clock. Deleting the app's local files, reinstalling the app, or
 * moving the system clock changes nothing: the next request finds the original
 * record and gets a receipt that still expires at the original trial end.
 *
 * Only the FIRST request for a machine writes to KV; every later one is a read
 * plus a signature. That matters - this endpoint is unauthenticated, and the
 * free tier has a daily write budget that paying customers' activations also
 * draw on.
 *
 * Residual limits, which no server can close: a genuinely new machine (or a
 * Windows reinstall, which regenerates the machine GUID) is a new fingerprint
 * and therefore a new trial.
 */
async function trial(req: Request, env: Env): Promise<Response> {
  const body = await readJson(req);
  const fingerprint = str(body['fingerprint']).toLowerCase();
  // Shape-check before touching KV: this route is public, and an arbitrary
  // string would let anyone create unbounded keys in the namespace.
  if (!FINGERPRINT_RE.test(fingerprint)) return json({ error: 'invalid' }, 400);

  const days = Number(env.TRIAL_DAYS ?? '10') || 0;
  if (days <= 0) return json({ error: 'trial-disabled' }, 403);

  const key = trialKey(fingerprint);
  const raw = await env.LICENSES.get(key);
  const now = Date.now();

  let startedAt: number;
  if (raw) {
    const rec = JSON.parse(raw) as TrialRecord;
    startedAt = typeof rec.startedAt === 'number' ? rec.startedAt : now;
  } else {
    startedAt = now;
    await env.LICENSES.put(key, JSON.stringify({ startedAt } satisfies TrialRecord));
  }

  const endsAt = startedAt + days * 86_400_000;
  if (now >= endsAt) return json({ error: 'trial-expired', startedAt, endsAt }, 403);

  // Cap the receipt at the end of the trial, so it can never outlive it even if
  // the machine goes offline immediately after asking.
  const ttlDays = Number(env.RECEIPT_TTL_DAYS ?? '30') || 30;
  const nowSec = Math.floor(now / 1000);
  const expSec = Math.min(nowSec + ttlDays * 86_400, Math.floor(endsAt / 1000));

  const receipt = await signReceipt(
    { v: 1, licenseId: key, fp: fingerprint, plan: 'trial', iat: nowSec, exp: expSec },
    env,
  );
  return json({ receipt, plan: 'trial', startedAt, endsAt });
}

// --- admin: mint / revoke --------------------------------------------------

async function mint(req: Request, env: Env): Promise<Response> {
  if (!authorized(req, env)) return json({ error: 'unauthorized' }, 401);
  const body = await readJson(req);
  const plan = str(body['plan']) || 'standard';
  const note = str(body['note']);
  // Default to a 1-year term (measured from first activation). Pass expDays: 0
  // explicitly for a perpetual key.
  const rawExp = body['expDays'];
  const expDays = rawExp === undefined || rawExp === null ? 365 : Math.max(0, Math.floor(Number(rawExp)) || 0);
  // Optional: pre-lock the key to a specific Machine ID at mint time. Blank ->
  // the key locks to whichever machine activates it first.
  const machineId = str(body['machineId']);

  const licenseKey = newLicenseKey();
  const rec: LicenseRecord = {
    plan,
    note,
    createdAt: Date.now(),
    expDays,
    revoked: false,
    fingerprint: machineId || null,
    activatedAt: null,
  };
  await env.LICENSES.put(licenseKey, JSON.stringify(rec));
  return json({ licenseKey, plan, expDays, note, boundTo: machineId || null });
}

/**
 * The ledger. Without this there is no way to answer "which keys have I issued,
 * who has them, and are they live" - the only record was the note typed into a
 * GitHub Actions run, and the key itself was never stored anywhere you could
 * look it up.
 *
 * Read-only, admin-authed, and paginated because KV list returns at most 1000
 * names per call. Each name then costs one KV read to fetch its record, so a
 * full page is ~1000 reads against a 100k/day free-tier budget.
 */
async function list(req: Request, env: Env): Promise<Response> {
  if (!authorized(req, env)) return json({ error: 'unauthorized' }, 401);

  const cursor = str(new URL(req.url).searchParams.get('cursor') ?? '');
  const page = await env.LICENSES.list(cursor ? { cursor } : {});

  const now = Date.now();
  const keys = [];
  let trials = 0;
  for (const entry of page.keys) {
    // Trial records share the namespace but are not licences - counting them is
    // useful, listing them as malformed licences is not.
    if (entry.name.startsWith('trial:')) {
      trials++;
      continue;
    }
    const raw = await env.LICENSES.get(entry.name);
    if (!raw) continue; // expired or deleted between list and get
    let rec: LicenseRecord;
    try {
      rec = JSON.parse(raw) as LicenseRecord;
    } catch {
      continue; // not one of ours; never let a bad record break the listing
    }
    // Expiry runs from first activation, so an unactivated key has not started
    // its term and cannot be expired yet.
    const expiresAt = rec.activatedAt && rec.expDays > 0 ? rec.activatedAt + rec.expDays * 86_400_000 : null;
    keys.push({
      licenseKey: entry.name,
      note: rec.note,
      plan: rec.plan,
      createdAt: rec.createdAt,
      activatedAt: rec.activatedAt,
      expDays: rec.expDays,
      expiresAt,
      revoked: rec.revoked,
      boundTo: rec.fingerprint,
      status: rec.revoked
        ? 'revoked'
        : !rec.activatedAt
          ? 'unused'
          : expiresAt && now > expiresAt
            ? 'expired'
            : 'active',
    });
  }
  keys.sort((a, b) => b.createdAt - a.createdAt);

  // KV's list_complete tells you whether another page exists; pass the cursor
  // back as ?cursor= to continue.
  const complete = (page as { list_complete?: boolean }).list_complete ?? true;
  return json({
    keys,
    count: keys.length,
    /** Machines that have started a free trial, on this page. */
    trials,
    listComplete: complete,
    cursor: complete ? null : ((page as { cursor?: string }).cursor ?? null),
  });
}

async function revoke(req: Request, env: Env): Promise<Response> {
  if (!authorized(req, env)) return json({ error: 'unauthorized' }, 401);
  const body = await readJson(req);
  const licenseKey = str(body['licenseKey']);
  if (!licenseKey) return json({ error: 'invalid' }, 400);
  const raw = await env.LICENSES.get(licenseKey);
  if (!raw) return json({ error: 'invalid' }, 404);
  const rec = JSON.parse(raw) as LicenseRecord;
  rec.revoked = true;
  await env.LICENSES.put(licenseKey, JSON.stringify(rec));
  return json({ ok: true });
}

// --- crypto ----------------------------------------------------------------

async function signReceipt(payload: Record<string, unknown>, env: Env): Promise<string> {
  const key = await crypto.subtle.importKey(
    'pkcs8',
    b64ToBytes(env.SIGNING_KEY_PKCS8),
    { name: 'Ed25519' },
    false,
    ['sign'],
  );
  const payloadB64 = bytesToB64url(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, new TextEncoder().encode(payloadB64)));
  return `${payloadB64}.${bytesToB64url(sig)}`;
}

// --- helpers ---------------------------------------------------------------

function authorized(req: Request, env: Env): boolean {
  const header = req.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return !!token && !!env.ADMIN_TOKEN && timingSafeEqual(token, env.ADMIN_TOKEN);
}

/** Constant-time string compare, to keep the admin token off timing side-channels. */
function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i]! ^ eb[i]!;
  return diff === 0;
}

const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I,O,0,1 — unambiguous

function newLicenseKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const chars = Array.from(bytes, (b) => KEY_ALPHABET[b % KEY_ALPHABET.length]!);
  const groups = [chars.slice(0, 4), chars.slice(4, 8), chars.slice(8, 12), chars.slice(12, 16)];
  return 'JSR-' + groups.map((g) => g.join('')).join('-');
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const v = await req.json();
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: JSON_HEADERS });
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
