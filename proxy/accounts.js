// Accounts: sign in with Google, and every device on that account gets the same profiles.
//
// An account is a list of profile tokens ({ token, name }). Profile data itself is unchanged: encrypted
// in the browser and stored under /api/profile/:id. The account record is encrypted with a key derived
// from the AUTH_SECRET server secret. Unlike the profile data, the server can read these tokens, which
// is what lets a new device get its profiles from nothing more than a sign-in.
//
//   GET    /api/auth/config            → { google: clientId | null }     null = sign-in not set up here
//   POST   /api/auth/google            { credential } → { session, account }
//   GET    /api/account                (Bearer session) → { email, name, picture, profiles: [{ token, name }] }
//   POST   /api/account/profiles       (Bearer) { add?: [{ token, name }], remove?: [token] } → same as GET
//
// The session is our own signed token ({ a: account id, exp }), sent as "Authorization: Bearer …", so it
// works the same from the website, the TV apps and the local server.js.
//
// Config (`opts.auth`): { googleClientId, secret, allowedEmails } from the GOOGLE_CLIENT_ID variable (wrangler.toml)
// and the optional AUTH_SECRET (if unset, one is generated and kept in the server's storage) and ALLOWED_EMAILS
// (comma-separated; empty = anyone with a Google account who can get past the Google project's test-user list).

import { profileOp, cellFor } from './profiles-api.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const SESSION_DAYS = 400;
const MAX_PROFILES = 50;
const GOOGLE_JWKS = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISS = new Set(['accounts.google.com', 'https://accounts.google.com']);

const b64u = {
  enc: (bytes) => {
    const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let s = '';
    for (let i = 0; i < u.length; i += 0x4000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x4000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  dec: (s) => Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)),
};
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const json = (status, body) => ({ status, body });

export const authConfigured = (auth) => !!auth?.googleClientId;

export async function handleAccountApi({ method, path, body, authorization }, store, opts = {}) {
  if (path === '/api/auth/config' && method === 'GET') {
    return json(200, { google: authConfigured(opts.auth) ? opts.auth.googleClientId : null });
  }
  if (!authConfigured(opts.auth)) return json(503, { error: 'Sign-in is not set up on this server' });
  // Without an AUTH_SECRET variable, the server makes one up once and keeps it in its own storage
  const auth = { ...opts.auth, secret: opts.auth.secret || await storedSecret(store, opts) };
  opts = { ...opts, auth };

  if (path === '/api/auth/google' && method === 'POST') {
    let claims;
    try {
      claims = await verifyGoogleIdToken(String(body?.credential || ''), auth.googleClientId, opts.fetchJwks || fetchGoogleJwks);
    } catch (err) {
      return json(401, { error: `Google sign-in failed: ${err.message}` });
    }
    const email = String(claims.email || '').toLowerCase();
    const allowed = String(auth.allowedEmails || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (allowed.length && !allowed.includes(email)) return json(403, { error: `${email || 'This account'} isn’t allowed to sign in here` });
    const id = await accountId('google', claims.sub);
    const acct = await updateAccount(id, store, opts, (a) => ({
      ...a,
      email: email || a.email || '',
      name: String(claims.name || a.name || '').slice(0, 80),
      picture: String(claims.picture || a.picture || '').slice(0, 500),
      createdAt: a.createdAt || Date.now(),
    }));
    return json(200, { session: await signSession(id, auth.secret), account: publicView(acct) });
  }

  if (path === '/api/account' || path === '/api/account/profiles') {
    const id = await verifySession(String(authorization || '').replace(/^Bearer\s+/i, ''), auth.secret);
    if (!id) return json(401, { error: 'Signed out. Sign in again.' });
    if (path === '/api/account' && method === 'GET') {
      const acct = await readAccount(id, store, opts, auth.secret);
      return acct ? json(200, publicView(acct.data)) : json(401, { error: 'Account not found. Sign in again.' });
    }
    if (path === '/api/account/profiles' && method === 'POST') {
      const add = (Array.isArray(body?.add) ? body.add : []).filter((p) => typeof p?.token === 'string' && p.token.length <= 200);
      const remove = new Set((Array.isArray(body?.remove) ? body.remove : []).map(String));
      const acct = await updateAccount(id, store, opts, (a) => {
        // Deleted profiles stay listed as removed, so a device that still has one can't add it back
        const removed = new Set([...(a.removed || []), ...remove]);
        const byToken = new Map((a.profiles || []).map((p) => [p.token, p]));
        for (const p of add) if (!removed.has(p.token)) byToken.set(p.token, { token: p.token, name: String(p.name || 'Profile').slice(0, 40) });
        for (const t of removed) byToken.delete(t);
        return { ...a, profiles: [...byToken.values()].slice(0, MAX_PROFILES), removed: [...removed].slice(-200) };
      }, { mustExist: true });
      return acct ? json(200, publicView(acct)) : json(401, { error: 'Account not found. Sign in again.' });
    }
    return json(405, { error: 'method not allowed' });
  }
  return json(404, { error: 'not found' });
}

const publicView = ({ removed, ...a }) => a;

// ---------- Linking a TV to the account ----------
// A signed-in phone that answers a TV's code can also hand the TV a session of its own, so the TV follows the
// account (every profile, including ones added later). The session is RSA-encrypted to the TV's one-time key,
// like the profile token, so the server never leaves it readable in storage. Returns null when there's nothing
// to add (phone not signed in, or sign-in not set up), so plain profile linking carries on as before.
export async function tvSessionBlob(authorization, pub, store, opts) {
  if (!authConfigured(opts.auth) || !authorization) return null;
  const secret = opts.auth.secret || await storedSecret(store, opts);
  const id = await verifySession(String(authorization).replace(/^Bearer\s+/i, ''), secret);
  if (!id) return null;
  const session = await signSession(id, secret);
  const key = await crypto.subtle.importKey('spki', b64u.dec(pub), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  return b64u.enc(await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, enc.encode(session)));
}

// ---------- Account storage ----------
// Same optimistic-concurrency record as a profile (inside a Durable Object on Cloudflare), so two devices
// signing in at once can't drop each other's profiles.
const accountOp = (id, store, opts) => (method, body) => (opts.profileHandler
  ? opts.profileHandler(`acct:${id}`, method, body)
  : profileOp(method, body, cellFor(store, `account:${id}`)));

async function readAccount(id, store, opts, secret) {
  const r = await accountOp(id, store, opts)('GET');
  if (r.status === 404) return null;
  if (r.status !== 200) throw new Error(`account read failed (${r.status})`);
  return { version: r.body.version, data: await openBox(r.body.data, secret) };
}

async function updateAccount(id, store, opts, fn, { mustExist = false } = {}) {
  const { secret } = opts.auth;
  const op = accountOp(id, store, opts);
  for (let attempt = 0; attempt < 5; attempt++) {
    const cur = await readAccount(id, store, opts, secret);
    if (!cur && mustExist) return null;
    const next = fn(cur?.data || { profiles: [] });
    const r = await op('PUT', { version: cur?.version || 0, data: await sealBox(next, secret) });
    if (r.status === 200) return next;
    if (r.status !== 409) throw new Error(`account write failed (${r.status})`);
  }
  throw new Error('account kept changing, try again');
}

async function accountId(provider, sub) {
  if (!sub) throw new Error('no subject');
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(`tuner-account:${provider}:${sub}`)));
}

// Generated on first use. Written with version 0, so if two requests race, both end up with the first one's.
async function storedSecret(store, opts) {
  const op = accountOp('server-secret', store, opts);
  const got = await op('GET');
  if (got.status === 200) return got.body.data;
  const fresh = b64u.enc(crypto.getRandomValues(new Uint8Array(32)));
  const put = await op('PUT', { version: 0, data: fresh });
  if (put.status === 200) return fresh;
  if (put.status === 409) return put.body.data;
  throw new Error('could not set up the sign-in key');
}

// ---------- Keys from AUTH_SECRET ----------
async function subkey(secret, label, alg, usages) {
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode('tuner-auth'), info: enc.encode(label) }, base, alg, false, usages);
}
const boxKey = (secret) => subkey(secret, 'account-box', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']);
const macKey = (secret) => subkey(secret, 'session-mac', { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign', 'verify']);

async function sealBox(obj, secret) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await boxKey(secret), enc.encode(JSON.stringify(obj)));
  return `${b64u.enc(iv)}.${b64u.enc(ct)}`;
}
async function openBox(data, secret) {
  const [iv, ct] = String(data).split('.');
  return JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64u.dec(iv) }, await boxKey(secret), b64u.dec(ct))));
}

// ---------- Sessions ----------
export async function signSession(id, secret, now = Date.now()) {
  const payload = b64u.enc(enc.encode(JSON.stringify({ a: id, exp: now + SESSION_DAYS * 86400000 })));
  const mac = await crypto.subtle.sign('HMAC', await macKey(secret), enc.encode(payload));
  return `${payload}.${b64u.enc(mac)}`;
}
export async function verifySession(token, secret, now = Date.now()) {
  const [payload, mac] = String(token || '').split('.');
  if (!payload || !mac) return null;
  try {
    if (!await crypto.subtle.verify('HMAC', await macKey(secret), b64u.dec(mac), enc.encode(payload))) return null;
    const { a, exp } = JSON.parse(dec.decode(b64u.dec(payload)));
    return typeof a === 'string' && exp > now ? a : null;
  } catch { return null; }
}

// ---------- Google ID tokens ----------
let jwksCache = { at: 0, keys: [] };
async function fetchGoogleJwks(force = false) {
  if (!force && Date.now() - jwksCache.at < 3600000 && jwksCache.keys.length) return jwksCache.keys;
  const r = await fetch(GOOGLE_JWKS);
  if (!r.ok) throw new Error(`Google keys unavailable (${r.status})`);
  jwksCache = { at: Date.now(), keys: (await r.json()).keys || [] };
  return jwksCache.keys;
}

export async function verifyGoogleIdToken(jwt, clientId, fetchJwks, now = Date.now()) {
  const [h, p, s] = jwt.split('.');
  if (!h || !p || !s) throw new Error('malformed token');
  const header = JSON.parse(dec.decode(b64u.dec(h)));
  if (header.alg !== 'RS256') throw new Error('unexpected algorithm');
  let jwk = (await fetchJwks(false)).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await fetchJwks(true)).find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('unknown signing key');
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u.dec(s), enc.encode(`${h}.${p}`))) throw new Error('bad signature');
  const c = JSON.parse(dec.decode(b64u.dec(p)));
  if (!GOOGLE_ISS.has(c.iss)) throw new Error('wrong issuer');
  if (c.aud !== clientId) throw new Error('token is for another app');
  if (!(c.exp * 1000 > now - 60000)) throw new Error('token expired');
  if (c.email && c.email_verified === false) throw new Error('email not verified');
  return c;
}
