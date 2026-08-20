// M0 secure-context spike.
// Question it answers: on THIS Android phone, which trust tier makes
// navigator.mediaDevices available on a LAN origin?
import https from 'node:https';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import qrcode from 'qrcode-terminal';
import { ensureCerts, lanAddresses } from './ca.mjs';

const HTTPS_PORT = 18443;
const CA_PORT = 18080; // NOT 8080 — wslrelay claims 8080-8092 when WSL/Docker start

const { caPem, certPem, keyPem, ips } = ensureCerts();
const lan = lanAddresses();
const primary = lan[0]?.address;

if (!primary) {
  console.error('\n  No LAN IPv4 found. Connect to Wi-Fi and retry.\n');
  process.exit(1);
}

const page = readFileSync(join(process.cwd(), 'index.html'), 'utf8');

const handler = (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === '/ca.crt') {
    res.writeHead(200, {
      'content-type': 'application/x-x509-ca-cert',
      'content-disposition': 'attachment; filename="interview-copilot-ca.crt"',
    });
    return res.end(caPem);
  }
  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, ips, t: Date.now() }));
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page);
};

const wss = new WebSocketServer({ noServer: true });
wss.on('connection', (ws, req) => {
  const who = req.socket.remoteAddress;
  console.log(`  [ws] connected from ${who}`);
  ws.send(JSON.stringify({ t: 'hello', from: 'host', at: Date.now() }));
  ws.on('message', (m) => {
    console.log(`  [ws] <- ${m}`);
    ws.send(JSON.stringify({ t: 'echo', payload: String(m), at: Date.now() }));
  });
  ws.on('close', () => console.log(`  [ws] closed ${who}`));
});

const upgrade = (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
};

// Bind explicitly. Never 0.0.0.0 — we want to know exactly what is exposed.
const bindAddrs = ['127.0.0.1', primary];
for (const addr of bindAddrs) {
  const s = https.createServer({ cert: certPem, key: keyPem }, handler);
  s.on('upgrade', upgrade);
  s.listen(HTTPS_PORT, addr, () =>
    console.log(`  https  ${addr}:${HTTPS_PORT}`),
  );
  s.on('error', (e) => console.error(`  https ${addr} FAILED: ${e.code} ${e.message}`));
}

// Plain HTTP, CA download only. The phone needs this BEFORE it can trust HTTPS.
const caServer = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === '/ca.crt') {
    res.writeHead(200, {
      'content-type': 'application/x-x509-ca-cert',
      'content-disposition': 'attachment; filename="interview-copilot-ca.crt"',
    });
    return res.end(caPem);
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
<style>body{font:16px/1.6 system-ui;padding:2rem;max-width:34rem;margin:auto}
a.b{display:block;padding:1rem;background:#2563eb;color:#fff;text-decoration:none;border-radius:.5rem;text-align:center;font-weight:600;margin:1.5rem 0}</style>
<h2>Step 1 — install the CA</h2>
<a class=b href="/ca.crt">Download certificate</a>
<p>Then: <b>Settings &rarr; Security &amp; privacy &rarr; More security settings &rarr;
Encryption &amp; credentials &rarr; Install a certificate &rarr; CA certificate</b>,
pick the downloaded file, accept the warning.</p>
<p>You need a screen lock (PIN/pattern) set, or Android refuses the install.</p>
<h2>Step 2</h2><p>Then open <code>https://${primary}:${HTTPS_PORT}/</code></p>`);
});
caServer.listen(CA_PORT, primary, () => console.log(`  http   ${primary}:${CA_PORT} (ca.crt only)`));
caServer.on('error', (e) => console.error(`  http ${primary} FAILED: ${e.code} ${e.message}`));

const appUrl = `https://${primary}:${HTTPS_PORT}/`;
const caUrl = `http://${primary}:${CA_PORT}/`;

setTimeout(() => {
  console.log('\n' + '='.repeat(58));
  console.log('  M0 SECURE-CONTEXT SPIKE');
  console.log('='.repeat(58));
  console.log(`\n  Interfaces found: ${lan.map((i) => `${i.address} (${i.name})`).join(', ')}`);
  console.log(`  SAN covers      : ${ips.join(', ')}`);
  console.log(`\n  STEP 1 — install the CA on the phone: ${caUrl}`);
  qrcode.generate(caUrl, { small: true });
  console.log(`  STEP 2 — then open the test page:      ${appUrl}`);
  qrcode.generate(appUrl, { small: true });
  console.log('  Ctrl-C to stop.\n');
}, 150);
