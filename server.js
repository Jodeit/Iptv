#!/usr/bin/env node
// Tuner dev server: serves the app and relays IPTV playlists/streams with CORS
// headers, so providers that don't allow browser playback (e.g. Xtream panels) still work.
//
//   node server.js                      http://0.0.0.0:8080
//   PORT=9000 node server.js
//   CERT=cert.pem KEY=key.pem node server.js   HTTPS (needed for WebXR off localhost)
//
// The proxy is open to anyone who can reach this port. Keep it on your LAN.

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { xtreamDemo } from './proxy/xtream-demo.js';
import { handleProfileApi } from './proxy/profiles-api.js';

if (!globalThis.crypto) globalThis.crypto = (await import('node:crypto')).webcrypto; // Node 18

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = +process.env.PORT || 8080;
const HOST = process.env.HOST || '0.0.0.0';
// IPTV panels often allow only known players. Try these in order when one is refused,
// and remember what worked per host.
const UAS = [
  process.env.UPSTREAM_UA || 'VLC/3.0.20 LibVLC/3.0.20',
  'okhttp/4.12.0',
  'IPTVSmartersPro',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36',
];
const uaByHost = new Map();
const MAX_UA_CACHE = 200;
const rememberUa = (host, ua) => {
  if (uaByHost.size >= MAX_UA_CACHE && !uaByHost.has(host)) uaByHost.clear();
  uaByHost.set(host, ua);
};
// Reject loopback, private LAN, link-local, and metadata hosts so browser-to-LAN SSRF is blocked.
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.local') || h === '::1' || h === '0.0.0.0') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^(fc|fd|fe80:)/i.test(h)) return true;
  return false;
}
// 401 is left out: for Xtream it means login or connection limit, and retrying only uses up connections.
const REFUSED = new Set([403, 406, 451]);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8', '.m3u': 'audio/x-mpegurl', '.webm': 'video/webm', '.mp4': 'video/mp4',
};

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'range, content-type, authorization',
  'access-control-allow-methods': 'GET, PUT, POST, DELETE, OPTIONS',
  'access-control-expose-headers': 'content-length, content-range, content-type, x-final-url, x-proxy-kind, x-proxy-upstream, x-proxy-error',
  'access-control-allow-private-network': 'true',
  'x-proxy-kind': 'server',
};

async function proxy(req, res, target) {
  let url;
  try { url = new URL(target); } catch { return send(res, 400, 'Bad url'); }
  if (!/^https?:$/.test(url.protocol)) return send(res, 400, 'Only http(s) URLs');
  if (isPrivateHost(url.hostname)) return send(res, 403, 'Private network addresses are not allowed', { 'x-proxy-error': 'private-host-blocked' });

  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const base = { accept: '*/*' };
  if (req.headers.range) base.range = req.headers.range;
  const known = uaByHost.get(url.host);
  const order = known ? [known, ...UAS.filter((u) => u !== known)] : UAS;

  let up;
  let finalUrl = url.href;
  for (const ua of order) {
    let cur = url;
    try {
      for (let hop = 0; hop < 6; hop++) {
        if (!/^https?:$/.test(cur.protocol) || isPrivateHost(cur.hostname)) {
          send(res, 403, 'Redirect to disallowed address', { 'x-proxy-error': 'private-host-blocked' });
          return;
        }
        up = await fetch(cur, { headers: { ...base, 'user-agent': ua }, redirect: 'manual', signal: ac.signal });
        finalUrl = cur.href;
        const loc = up.headers.get('location');
        if (up.status >= 300 && up.status < 400 && loc) {
          await up.body?.cancel().catch(() => {});
          cur = new URL(loc, cur);
          continue;
        }
        break;
      }
    } catch (err) {
      if (!ac.signal.aborted) send(res, 502, `Upstream error: ${err.cause?.code || err.message}`, { 'x-proxy-error': 'upstream-unreachable' });
      return;
    }
    if (!REFUSED.has(up.status)) { rememberUa(url.host, ua); break; }
    if (ua !== order.at(-1)) await up.body?.cancel().catch(() => {}); // keep the last refusal to pass on
  }

  const type = up.headers.get('content-type') || '';
  const out = { ...CORS, 'cache-control': 'no-store', 'x-final-url': finalUrl, 'x-proxy-upstream': String(up.status) };
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    const v = up.headers.get(h);
    if (v) out[h] = v;
  }

  // HLS media playlists reference segments/keys by (often relative) URL: rewrite them
  // to absolute proxied URLs so every request keeps flowing through here.
  const looksHls = /mpegurl/i.test(type) || /\.m3u8(\?|$)/i.test(finalUrl);
  const declaredLen = Number(up.headers.get('content-length')) || 0;
  const MAX_HLS_BYTES = 2 * 1024 * 1024;
  if (looksHls && up.ok && declaredLen <= MAX_HLS_BYTES) {
    let text;
    try {
      const reader = up.body?.getReader();
      if (!reader) {
        text = '';
      } else {
        const chunks = [];
        let size = 0;
        let overflow = false;
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          chunks.push(value);
          if (size > MAX_HLS_BYTES) { overflow = true; break; }
        }
        if (overflow) {
          res.socket?.setNoDelay(true);
          res.writeHead(up.status, out);
          for (const c of chunks) res.write(c);
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!res.write(value)) await new Promise((r) => res.once('drain', r));
          }
          return res.end();
        }
        const merged = new Uint8Array(size);
        let o = 0;
        for (const c of chunks) { merged.set(c, o); o += c.byteLength; }
        text = new TextDecoder().decode(merged);
      }
    } catch (err) {
      if (!ac.signal.aborted) send(res, 502, `Upstream error: ${err?.message || err}`, { 'x-proxy-error': 'upstream-unreachable' });
      return;
    }
    if (text.includes('#EXT-X-')) {
      const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
      const fwdHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      const selfProxy = fwdHost ? `${fwdProto || (tls ? 'https' : 'http')}://${fwdHost}/proxy` : '/proxy';
      const body = rewriteHls(text, finalUrl, selfProxy);
      delete out['content-length'];
      res.writeHead(up.status, { ...out, 'content-type': 'application/vnd.apple.mpegurl' });
      return res.end(body);
    }
    delete out['content-length'];
    res.writeHead(up.status, out);
    return res.end(text);
  }

  res.socket?.setNoDelay(true);
  res.writeHead(up.status, out);
  if (!up.body) return res.end();
  Readable.fromWeb(up.body).on('error', () => res.destroy()).pipe(res);
}

function rewriteHls(text, base, proxyBase = '/proxy') {
  const wrap = (u) => {
    try { return `${proxyBase}?url=${encodeURIComponent(new URL(u, base).href)}`; } catch { return u; }
  };
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${wrap(u)}"`);
    return wrap(t);
  }).join('\n');
}

function serveStatic(req, res, pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname === '/' ? '/index.html' : pathname); } catch { return send(res, 400, 'Bad request'); }
  const file = path.normalize(path.join(ROOT, decoded));
  if (!file.startsWith(ROOT + path.sep)) return send(res, 403, 'Forbidden');
  // Reject dotfiles and dot-directories in any path segment (blocks /.git/*, /.github/*, etc.).
  if (path.relative(ROOT, file).split(path.sep).some((seg) => seg.startsWith('.'))) return send(res, 403, 'Forbidden');
  // Never serve profile storage, keys or certificates.
  if (file.startsWith(path.dirname(DATA_FILE) + path.sep) || /\.(pem|key)$/i.test(file)) return send(res, 403, 'Forbidden');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'content-length': st.size });
    const stream = fs.createReadStream(file);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });
}

function send(res, status, msg, extra = {}) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { ...CORS, ...extra, 'content-type': 'text/plain; charset=utf-8' });
  res.end(msg);
}

const SYNC_URL = process.env.SYNC_URL || '';

// Profile storage for server.js: a JSON file next to the app (DATA_DIR to move it).
const DATA_FILE = path.join(process.env.DATA_DIR || path.join(ROOT, 'data'), 'profiles.json');
const fileStore = (() => {
  let db = {};
  try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { /* first run */ }
  const save = () => {
    const now = Date.now();
    for (const [k, e] of Object.entries(db)) if (e?.exp && e.exp < now) delete db[k];
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const tmp = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DATA_FILE);
  };
  const live = (key) => {
    const e = db[key];
    if (e && e.exp && e.exp < Date.now()) { delete db[key]; save(); return null; }
    return e || null;
  };
  return {
    get: (key) => live(key)?.value ?? null,
    put: (key, value, ttl) => { db[key] = { value, exp: ttl ? Date.now() + ttl * 1000 : 0 }; save(); },
    delete: (key) => { delete db[key]; save(); },
  };
})();

async function api(req, res, pathname) {
  let body = null;
  if (req.method === 'POST' || req.method === 'PUT') {
    const chunks = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size > 2.5 * 1024 * 1024) return send(res, 413, 'Too large'); chunks.push(c); }
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
  }
  // SYNC_URL: keep profiles on another deployment (e.g. the Cloudflare Worker) instead of
  // this machine, so a local copy of the app shares the same profiles as the hosted one.
  if (SYNC_URL) {
    const up = await fetch(new URL(req.url, SYNC_URL), {
      method: req.method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    if (up.status === 204) { res.writeHead(204, CORS); return res.end(); }
    res.writeHead(up.status, { ...CORS, 'content-type': up.headers.get('content-type') || 'application/json', 'cache-control': 'no-store' });
    return res.end(Buffer.from(await up.arrayBuffer()));
  }
  // Sign-in: same variables as the Worker (GOOGLE_CLIENT_ID, AUTH_SECRET, optional ALLOWED_EMAILS)
  const auth = { googleClientId: process.env.GOOGLE_CLIENT_ID, secret: process.env.AUTH_SECRET, allowedEmails: process.env.ALLOWED_EMAILS };
  const out = await handleProfileApi({ method: req.method, path: pathname, body, ip: req.socket.remoteAddress, authorization: req.headers.authorization }, fileStore, { auth });
  if (out.status === 204) { res.writeHead(204, CORS); return res.end(); }
  res.writeHead(out.status, { ...CORS, 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(out.body));
}

function handler(req, res) {
  const { pathname, searchParams } = new URL(req.url, 'http://x');
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (pathname === '/proxy/health') return send(res, 200, 'ok');
  if (pathname === '/logs') {
    handleProfileApi({ method: 'GET', path: '/api/logs', body: null, ip: '' }, fileStore).then((out) => {
      const k = searchParams.get('k');
      // Times in the owner's zone (Central) unless ?tz= names another, e.g. ?tz=UTC
      const tz = searchParams.get('tz') || 'America/Chicago';
      let when;
      try {
        const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'short' });
        when = (t) => { const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value])); return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} ${p.timeZoneName}`; };
      } catch { when = (t) => `${new Date(t).toISOString().replace('T', ' ').slice(0, 19)}Z`; }
      const lines = (out.body || []).filter((e) => !k || k.split(',').includes(e.k)).map((e) => `${when(e.t)}  v${e.v}  ${e.d}  ${e.k}  ${e.m}${e.x ? `  ${e.x}` : ''}`);
      res.writeHead(200, { ...CORS, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(lines.length ? lines.join('\n') : 'No problems reported yet.');
    }).catch(() => send(res, 500, 'API error'));
    return;
  }
  if (pathname === '/proxy') return proxy(req, res, searchParams.get('url')).catch((err) => { console.error('[proxy]', err?.message || err); send(res, 502, 'Proxy error'); });
  if (pathname.startsWith('/api/')) return api(req, res, pathname).catch(() => send(res, 500, 'API error'));
  xtreamDemo(new URL(req.url, `${tls ? 'https' : 'http'}://${req.headers.host}`)).then((demo) => {
    if (!demo) return serveStatic(req, res, pathname);
    if (res.destroyed) return; // the player gave up on a deliberately slow answer
    res.writeHead(demo.status, demo.headers);
    res.end(demo.body);
  }, () => send(res, 500, 'Demo panel error'));
}

const tls = process.env.CERT && process.env.KEY
  ? { cert: fs.readFileSync(process.env.CERT), key: fs.readFileSync(process.env.KEY) }
  : null;
const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
server.requestTimeout = 0;
server.listen(PORT, HOST, () => {
  const scheme = tls ? 'https' : 'http';
  console.log(`Tuner on ${scheme}://localhost:${PORT} (proxy at /proxy)`);
  if (SYNC_URL) console.log(`  profiles sync through ${SYNC_URL}`);
  if (HOST === '0.0.0.0') {
    const lan = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal);
    for (const i of lan) console.log(`  on your network: ${scheme}://${i.address}:${PORT}`);
  }
  if (!tls) console.log('  For VR on a headset, give it HTTPS: npm run tunnel (needs cloudflared) — see README “Home proxy”.');
});
