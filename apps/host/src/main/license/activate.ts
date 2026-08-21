/**
 * Talks to the licence Worker's /activate endpoint. The Worker is the single
 * authority for "which machine claimed this key"; this is the only place the app
 * needs the network for licensing.
 */

export type ActivateResult =
  | { ok: true; receipt: string }
  | { ok: false; code: ActivateErrorCode; message: string };

export type ActivateErrorCode =
  | 'offline' // could not reach the server
  | 'invalid' // key not recognised
  | 'expired' // licence past its own expiry
  | 'revoked'
  | 'in-use' // already activated on a different machine
  | 'server'; // unexpected server response

interface ActivateOk {
  ok: true;
  receipt: string;
}
interface ActivateErr {
  ok: false;
  code: ActivateErrorCode;
  message: string;
}

const MESSAGES: Record<ActivateErrorCode, string> = {
  offline: 'Could not reach the licence server. Check your internet connection and try again.',
  invalid: 'That licence key was not recognised. Check for typos.',
  expired: 'This licence has expired.',
  revoked: 'This licence has been revoked.',
  'in-use': 'This licence is already activated on another machine.',
  server: 'The licence server returned an unexpected response. Try again shortly.',
};

/**
 * POST {licenseKey, fingerprint} to <activationUrl>/activate. On success the
 * Worker returns a signed receipt string. Network and non-2xx failures are
 * mapped to a typed code so the UI can explain them.
 */
export async function activateLicense(
  activationUrl: string,
  licenseKey: string,
  fingerprint: string,
): Promise<ActivateResult> {
  let res: Response;
  try {
    res = await fetch(new URL('/activate', activationUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ licenseKey: licenseKey.trim(), fingerprint }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return err('offline');
  }

  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // fall through - handled by status code below
  }

  if (res.ok) {
    const receipt = (body as { receipt?: unknown })?.receipt;
    if (typeof receipt === 'string' && receipt.includes('.')) return { ok: true, receipt } satisfies ActivateOk;
    return err('server');
  }

  const serverCode = (body as { error?: unknown })?.error;
  if (typeof serverCode === 'string' && serverCode in MESSAGES) {
    return err(serverCode as ActivateErrorCode);
  }
  return err('server');
}

function err(code: ActivateErrorCode): ActivateErr {
  return { ok: false, code, message: MESSAGES[code] };
}
