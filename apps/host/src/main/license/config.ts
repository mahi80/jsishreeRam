/**
 * Licensing configuration, baked into the build.
 *
 * HOW LICENSING TURNS ON: it is OFF until you paste a real public key below.
 * A dev build with the placeholder key runs fully unlocked, so you are never
 * locked out of your own machine while developing. The moment you paste the
 * public key printed by `services/license-server/scripts/gen-keypair.mjs` and
 * rebuild the installer, every copy of that build requires activation.
 *
 * Do NOT put the PRIVATE key here or anywhere in the app - it lives only as a
 * Cloudflare Worker secret. The app needs the public key (to verify receipts)
 * and the Worker's URL (to activate). See LICENSING.md.
 */

const PLACEHOLDER = '<<PASTE_PUBLIC_KEY_RAW_B64>>';

interface LicenseConfig {
  /** Raw 32-byte Ed25519 public key, base64. From gen-keypair.mjs. */
  publicKeyRawB64: string;
  /** The deployed Cloudflare Worker origin, e.g. https://jaishreeram-license.<you>.workers.dev */
  activationUrl: string;
  /** Offline grace after a receipt's exp before re-activation is forced. */
  graceMs: number;
  /** Licensing is enforced only once a real public key is configured. */
  readonly enabled: boolean;
}

export const LICENSE_CONFIG: LicenseConfig = {
  // The PRIVATE key never appears here or anywhere in the app - it lives only as
  // the Cloudflare Worker's SIGNING_KEY_PKCS8 secret.
  publicKeyRawB64: 'wXqKQCPxfkoH4ZTPtydtjzR/3Wuct4TsoNLOzqEoHhk=',

  activationUrl: 'https://jaishreeram-license.itcdirect.workers.dev',

  // Receipts are minted with a 30-day exp by the Worker; 14 days of grace means
  // a user can be fully offline for up to ~6 weeks before needing to reconnect.
  graceMs: 14 * 24 * 60 * 60 * 1000,

  get enabled(): boolean {
    return this.publicKeyRawB64 !== PLACEHOLDER && this.publicKeyRawB64.length > 0;
  },
};
