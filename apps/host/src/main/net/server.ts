import https from 'node:https';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { SESSION_COOKIE } from '@ic/protocol';
import type { Hub } from './hub.ts';
import type { PairingStore } from './pairing.ts';
import { ensureCerts } from './tls.ts';
import { enumerateCandidates, qrCandidates } from './interfaces.ts';

/**
 * The LAN server.
 *
 * Binds to explicit addresses, never 0.0.0.0. On a laptop with WSL, Docker and
 * a VPN adapter, 0.0.0.0 exposes the app on interfaces you never intended and
 * gives you no way to know which ones. Listing them explicitly means the set of
 * things reachable from outside is exactly the set printed at startup.
 */

/** 18443 first. Everything below 18000 collides with something on this machine:
 *  wslrelay claims 8000-8003 and 8080-8092 whenever WSL or Docker starts. */
const PORT_LADDER = [18443, 18444, 28443, 38443, 41443];
/** Plain HTTP, CA download only. The phone needs this BEFORE it can trust HTTPS. */
export const CA_PORT = 18080;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

export interface ServerHandle {
  port: number;
  addresses: string[];
  caPem: string;
  close(): Promise<void>;
}

export interface ServerOptions {
  certDir: string;
  /** Directory of built PWA assets. */
  staticDir: string;
  pairing: PairingStore;
  hub: Hub;
  onLog?(line: string): void;
}

async function listen(server: http.Server | https.Server, port: number, addr: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (e: NodeJS.ErrnoException) => reject(e);
    server.once('error', onError);
    server.listen(port, addr, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

export async function startServer(opts: ServerOptions): Promise<ServerHandle> {
  const { certDir, staticDir, pairing, hub, onLog } = opts;
  const certs = ensureCerts(certDir);
  const log = (s: string) => onLog?.(s);

  const bindAddrs = ['127.0.0.1', ...enumerateCandidates().map((c) => c.address)];
  const allowedOrigins = (port: number) => bindAddrs.map((a) => `https://${a}:${port}`);

  const serveStatic = async (urlPath: string, res: http.ServerResponse) => {
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    // Contain the path inside staticDir. Without this, `/../../secrets.enc`
    // reads whatever it likes.
    const full = normalize(join(staticDir, rel));
    if (!full.startsWith(normalize(staticDir)) || !existsSync(full)) {
      // SPA fallback so a deep link still boots the app.
      const idx = join(staticDir, 'index.html');
      if (!existsSync(idx)) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': MIME['.html']! });
      res.end(await readFile(idx));
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[extname(full).toLowerCase()] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(await readFile(full));
  };

  const handler = (port: number) => async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', `https://${req.headers.host ?? 'localhost'}`);

    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');

    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, addresses: bindAddrs, port }));
      return;
    }

    if (url.pathname === '/ca.crt') {
      res.writeHead(200, {
        'content-type': 'application/x-x509-ca-cert',
        'content-disposition': 'attachment; filename="interview-copilot-ca.crt"',
      });
      res.end(certs.caPem);
      return;
    }

    // Exchange the one-time pair token for a session cookie.
    if (url.pathname === '/pair' && req.method === 'POST') {
      const body = await readBody(req);
      let token = '';
      try {
        token = String(JSON.parse(body).token ?? '');
      } catch {
        /* fall through to the empty-token rejection */
      }
      const address = req.socket.remoteAddress ?? 'unknown';
      const result = pairing.redeem(token, address);
      if (!result.ok) {
        log(`pair rejected from ${address}: ${result.reason}`);
        res.writeHead(result.reason === 'rate_limited' ? 429 : 401, {
          'content-type': 'application/json',
        });
        res.end(JSON.stringify({ ok: false, reason: result.reason }));
        return;
      }
      log(`paired ${address}`);
      res.writeHead(200, {
        'content-type': 'application/json',
        // __Host- prefix forces Secure + path=/ + no Domain, so the cookie
        // cannot be planted by a sibling host. HttpOnly keeps it away from
        // any script on the page; SameSite=Strict blocks cross-site sends.
        'set-cookie': `${SESSION_COOKIE}=${result.sid}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=43200`,
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    await serveStatic(url.pathname, res);
  };

  // Try each port until one binds on every address.
  let port = 0;
  let servers: https.Server[] = [];
  let lastErr: unknown = null;

  for (const candidate of PORT_LADDER) {
    servers = [];
    try {
      for (const addr of bindAddrs) {
        const s = https.createServer({ cert: certs.certPem, key: certs.keyPem }, handler(candidate));
        s.on('upgrade', (req, socket, head) =>
          hub.handleUpgrade(req, socket, head, allowedOrigins(candidate)),
        );
        await listen(s, candidate, addr);
        servers.push(s);
      }
      port = candidate;
      break;
    } catch (e) {
      lastErr = e;
      await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    }
  }

  if (!port) throw new Error(`could not bind any port in ${PORT_LADDER.join(', ')}: ${String(lastErr)}`);

  // Plain-HTTP CA download. Deliberately serves ONE file and nothing else -
  // it exists solely so the phone can obtain trust before HTTPS can work.
  const caServer = http.createServer((req, res) => {
    if ((req.url ?? '').startsWith('/ca.crt')) {
      res.writeHead(200, {
        'content-type': 'application/x-x509-ca-cert',
        'content-disposition': 'attachment; filename="interview-copilot-ca.crt"',
      });
      res.end(certs.caPem);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(caInstallPage(qrCandidates()[0] ?? '127.0.0.1', port));
  });
  const primary = qrCandidates()[0];
  if (primary) {
    try {
      await listen(caServer, CA_PORT, primary);
    } catch {
      log(`CA download port ${CA_PORT} unavailable; install the CA from the desktop app instead`);
    }
  }

  log(`listening on ${bindAddrs.map((a) => `https://${a}:${port}`).join('  ')}`);

  return {
    port,
    addresses: bindAddrs,
    caPem: certs.caPem,
    async close() {
      await Promise.all([
        ...servers.map((s) => new Promise<void>((r) => s.close(() => r()))),
        new Promise<void>((r) => caServer.close(() => r())),
      ]);
    },
  };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
      // A pairing request is a few dozen bytes. Anything larger is an attack
      // or a bug, and either way must not be buffered.
      if (body.length > 4096) req.destroy();
    });
    req.on('end', () => resolve(body));
    req.on('error', () => resolve(''));
  });
}

function caInstallPage(ip: string, httpsPort: number): string {
  return `<!doctype html><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1">
<title>Install certificate</title>
<style>body{font:16px/1.6 system-ui;padding:1.5rem;max-width:34rem;margin:auto;color-scheme:light dark}
a.b{display:block;padding:1rem;background:#2563eb;color:#fff;text-decoration:none;border-radius:.6rem;text-align:center;font-weight:600;margin:1.25rem 0}
ol{padding-left:1.2rem}code{background:#8883;padding:.1rem .3rem;border-radius:.25rem}</style>
<h2>Step 1 &mdash; install the certificate</h2>
<a class=b href="/ca.crt">Download certificate</a>
<ol>
<li>Open <b>Settings &rarr; Security &amp; privacy &rarr; More security settings
&rarr; Encryption &amp; credentials &rarr; Install a certificate &rarr; CA certificate</b></li>
<li>Choose the downloaded file and accept the warning</li>
</ol>
<p>Your phone needs a screen lock set, or Android refuses the install.</p>
<h2>Step 2</h2>
<p>Open <code>https://${ip}:${httpsPort}/</code> and scan the pairing code again.</p>`;
}
