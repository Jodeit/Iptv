// Playlist health: does a playlist actually stream, not just log in? One well-known channel (ESPN, else the most watched
// network it has) is opened the way the player opens it (same addresses, same proxy), read until real video arrives, and
// closed again at once, so a one-stream account is only busy for a second or two.

import { kindOf } from './filter.js';
import { cleanName, regionScore } from './normalize.js';
import { networkKey, viewers } from './popular.js';

// Channels worth trying, best first: ESPN, then the most watched networks the playlist carries. A US, non-"plus", plain
// HD copy wins over a foreign or 4K one.
export function bellwethers(channels, limit = 2) {
  const live = (channels || []).filter((ch) => ch?.url && kindOf(ch) === 'live');
  const keyOf = (ch) => networkKey(ch.clean || cleanName(ch.name, ch.group));
  const score = (ch) => regionScore(ch) - (/\b(4K|UHD|RAW|8K)\b/i.test(ch.name) ? 10 : 0);
  const pick = (list) => list.slice().sort((a, b) => score(b) - score(a))[0];
  const out = [];
  const espn = pick(live.filter((ch) => keyOf(ch) === 'ESPN'));
  if (espn) out.push(espn);
  // Then one per network, most watched first
  const byNet = new Map();
  for (const ch of live) {
    const v = viewers(ch);
    if (!v) continue;
    const k = ch.net || keyOf(ch);
    if (k === 'ESPN') continue;
    const cur = byNet.get(k);
    if (!cur || score(ch) > score(cur.ch)) byNet.set(k, { ch, v });
  }
  for (const { ch } of [...byNet.values()].sort((a, b) => b.v - a.v)) {
    if (out.length >= limit) break;
    out.push(ch);
  }
  // A playlist of channels nobody has heard of: its first one
  if (!out.length && live.length) out.push(live[0]);
  return out.slice(0, limit);
}

const isHls = (u) => /\.m3u8(\?|$)/i.test(u);

// Reads up to `bytes` of a response, then lets go of it. Returns the bytes read.
async function readSome(res, bytes) {
  if (!res.body?.getReader) return new Uint8Array(await res.arrayBuffer()).slice(0, bytes);
  const reader = res.body.getReader();
  const parts = [];
  let n = 0;
  try {
    while (n < bytes) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      n += value.length;
    }
  } finally { reader.cancel().catch(() => {}); }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// What the proxy (or provider) said when it refused: the upstream status if the proxy passed one on.
const refusal = (res) => +(res.headers?.get?.('x-proxy-upstream')) || res.status;

// The first media segment of an HLS stream (following a master playlist to its first variant). Live playlists list
// the newest segment last, and that one is the most likely to still exist.
function nextUri(text, base) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const uris = lines.filter((l) => l && !l.startsWith('#'));
  if (!uris.length) return null;
  const master = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'));
  return { url: new URL(master ? uris[0] : uris.at(-1), base).href, master };
}

// Opens one stream address. Resolves { ok, status?, why, ms }: ok when video bytes came back (an MPEG-TS sync byte, or
// any media segment of an HLS stream), else why it didn't.
export async function probeStream(src, { fetch: f = fetch, timeout = 8000, bytes = 32 * 1024 } = {}) {
  const t0 = Date.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  const done = (r) => ({ ...r, ms: Date.now() - t0 });
  const get = async (url) => {
    const res = await f(url, { signal: ctl.signal, cache: 'no-store' });
    if (!res.ok) {
      const proxyError = res.headers?.get?.('x-proxy-error') || '';
      res.body?.cancel?.().catch(() => {});
      throw Object.assign(new Error(`HTTP ${refusal(res)}`), { status: refusal(res), proxyError });
    }
    return res;
  };
  try {
    let url = src, res = await get(url);
    const type = res.headers?.get?.('content-type') || '';
    if (isHls(url) || /mpegurl/i.test(type)) {
      for (let hop = 0; hop < 3; hop++) {
        const text = await res.text();
        if (!/#EXTM3U/.test(text)) return done({ ok: false, why: 'not a stream' });
        const next = nextUri(text, res.url || url);
        if (!next) return done({ ok: false, why: 'empty stream list' });
        url = next.url;
        res = await get(url);
        if (!next.master) break;
      }
      const got = await readSome(res, Math.min(bytes, 2048));
      return done(got.length ? { ok: true } : { ok: false, why: 'no video' });
    }
    const got = await readSome(res, bytes);
    if (!got.length) return done({ ok: false, why: 'no video' });
    if (/^\s*</.test(new TextDecoder().decode(got.slice(0, 64)))) return done({ ok: false, why: 'a web page, not video' });
    return done({ ok: true });
  } catch (err) {
    if (ctl.signal.aborted) return done({ ok: false, why: 'timeout' });
    if (err.status) return done({ ok: false, status: err.status, proxyError: err.proxyError || '', why: err.proxyError ? `proxy ${err.proxyError}` : `HTTP ${err.status}` });
    return done({ ok: false, why: 'unreachable', blocked: err instanceof TypeError });
  } finally { clearTimeout(timer); }
}

// Tries a channel's addresses in the player's order and stops at the first that plays. The most telling failure is
// kept: a refusal, then a timeout, then any other error status (a missing .m3u8 copy), then a browser block.
const weight = (r) => (r.status === 401 || r.status === 403 ? 4 : r.why === 'timeout' ? 3 : r.status ? 2 : 1);
export async function probeChannel(sources, opts = {}) {
  let worst = { ok: false, why: 'no address' };
  for (const s of sources) {
    const r = { ...(await probeStream(s.src, opts)), via: s.label || 'direct' };
    if (r.ok) return r;
    if (weight(r) >= weight(worst)) worst = r;
  }
  return worst;
}
