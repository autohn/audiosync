// AudioSync server: serves the web app and relays WebRTC signaling.
// Zero dependencies. Audio flows browser-to-browser over WebRTC and never passes through here.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignalingHub, json } from './signaling.js';
import { createSelfSignedCert } from './selfsigned.js';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PUBLIC_DIR = path.join(ROOT, 'public');
const CERT_DIR = path.join(ROOT, '.cert');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

export function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) out.push(a.address);
    }
  }
  // Typical home/office ranges first.
  const rank = (ip) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3);
  return [...new Set(out)].sort((a, b) => rank(a) - rank(b));
}

function iceServers() {
  if (process.env.ICE_SERVERS) {
    try {
      return JSON.parse(process.env.ICE_SERVERS);
    } catch {
      console.warn('ICE_SERVERS is not valid JSON, using default STUN');
    }
  }
  return [{ urls: 'stun:stun.l.google.com:19302' }];
}

function loadOrCreateCert(ips) {
  const certFile = path.join(CERT_DIR, 'cert.pem');
  const keyFile = path.join(CERT_DIR, 'key.pem');
  try {
    const cert = fs.readFileSync(certFile, 'utf8');
    const key = fs.readFileSync(keyFile, 'utf8');
    const x = new crypto.X509Certificate(cert);
    const sans = x.subjectAltName ?? '';
    const fresh = new Date(x.validTo).getTime() - Date.now() > 30 * 24 * 3600 * 1000;
    if (fresh && ips.every((ip) => sans.includes(`IP Address:${ip}`))) return { cert, key };
  } catch {
    // missing or unreadable: regenerate
  }
  const { cert, key } = createSelfSignedCert({
    commonName: 'AudioSync (local)',
    dnsNames: ['localhost', os.hostname().toLowerCase()].filter((n) => /^[a-z0-9.-]+$/.test(n)),
    ipAddresses: ['127.0.0.1', ...ips],
  });
  fs.mkdirSync(CERT_DIR, { recursive: true });
  fs.writeFileSync(certFile, cert);
  fs.writeFileSync(keyFile, key, { mode: 0o600 });
  return { cert, key };
}

function serveStatic(req, res, url) {
  let rel;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      // Unknown extension-less paths fall back to the app shell.
      if (!path.extname(rel)) return serveStatic(req, res, new URL('/', url));
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

export function createApp({ httpsPort = null, hubOptions } = {}) {
  const hub = new SignalingHub(hubOptions);
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (hub.handle(req, res, url)) return;
    if (url.pathname === '/api/config') {
      const ips = lanAddresses();
      json(res, 200, {
        version: VERSION,
        iceServers: iceServers(),
        lanUrls: httpsPort ? ips.map((ip) => `https://${ip}:${httpsPort}`) : [],
      });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    serveStatic(req, res, url);
  };
  return { handler, hub };
}

function main() {
  const port = Number(process.env.PORT ?? 8080);
  const httpsPort = process.env.HTTPS_PORT === '0' ? null : Number(process.env.HTTPS_PORT ?? 8443);
  const bind = process.env.HOST ?? '0.0.0.0';
  const ips = lanAddresses();
  const { handler } = createApp({ httpsPort });

  http.createServer(handler).listen(port, bind, () => {
    console.log(`\n  AudioSync is running\n`);
    console.log(`  Host (this computer):  http://localhost:${port}`);
  });

  if (httpsPort) {
    const tls = loadOrCreateCert(ips);
    https.createServer(tls, handler).listen(httpsPort, bind, () => {
      for (const ip of ips) console.log(`  Listeners (LAN):       https://${ip}:${httpsPort}`);
      console.log(`\n  The LAN address uses a self-signed certificate: on each device`);
      console.log(`  confirm "proceed anyway" once. Browsers need HTTPS for audio worklets.\n`);
    });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
