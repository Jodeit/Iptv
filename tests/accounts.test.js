import test from 'node:test';
import assert from 'node:assert/strict';
import { handleProfileApi } from '../proxy/profiles-api.js';
import { signSession, verifySession } from '../proxy/accounts.js';

const CLIENT = 'test-client.apps.googleusercontent.com';
const b64u = (bytes) => Buffer.from(bytes).toString('base64url');

const memStore = () => {
  const m = new Map();
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); } };
};

const { privateKey, publicKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
);
const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1' };
const fetchJwks = async () => [jwk];

async function googleToken(claims, { key = privateKey, kid = 'k1' } = {}) {
  const h = b64u(JSON.stringify({ alg: 'RS256', kid }));
  const p = b64u(JSON.stringify({ iss: 'https://accounts.google.com', aud: CLIENT, sub: '123', email: 'tom@example.com', email_verified: true, exp: Math.floor(Date.now() / 1000) + 3600, ...claims }));
  const s = b64u(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${s}`;
}

const auth = { googleClientId: CLIENT, secret: 'test-secret-1234567890' };
const call = (store, req, extra = {}) => handleProfileApi({ ip: '1.2.3.4', body: null, ...req }, store, { auth, fetchJwks, ...extra });

test('config hides sign-in until a client ID and secret are set', async () => {
  const store = memStore();
  assert.deepEqual((await handleProfileApi({ method: 'GET', path: '/api/auth/config' }, store, {})).body, { google: null });
  assert.deepEqual((await call(store, { method: 'GET', path: '/api/auth/config' })).body, { google: CLIENT });
  assert.equal((await handleProfileApi({ method: 'POST', path: '/api/auth/google', body: {} }, store, {})).status, 503);
});

test('without AUTH_SECRET a key is generated once and reused', async () => {
  const store = memStore();
  const opts = { auth: { googleClientId: CLIENT }, fetchJwks };
  const r = await handleProfileApi({ method: 'POST', path: '/api/auth/google', body: { credential: await googleToken({}) } }, store, opts);
  assert.equal(r.status, 200);
  const got = await handleProfileApi({ method: 'GET', path: '/api/account', authorization: `Bearer ${r.body.session}` }, store, opts);
  assert.equal(got.status, 200);
  assert.equal(got.body.email, 'tom@example.com');
});

test('sign in, add profiles, and a second device sees them', async () => {
  const store = memStore();
  const r = await call(store, { method: 'POST', path: '/api/auth/google', body: { credential: await googleToken({ name: 'Tom' }) } });
  assert.equal(r.status, 200);
  assert.equal(r.body.account.email, 'tom@example.com');
  const bearer = `Bearer ${r.body.session}`;

  const add = await call(store, { method: 'POST', path: '/api/account/profiles', authorization: bearer, body: { add: [{ token: 'tokA', name: 'Living room' }, { token: 'tokB', name: 'Kids' }] } });
  assert.equal(add.status, 200);
  assert.equal(add.body.profiles.length, 2);

  // Second device signs in with the same Google account and gets the same list
  const r2 = await call(store, { method: 'POST', path: '/api/auth/google', body: { credential: await googleToken({}) } });
  assert.deepEqual(r2.body.account.profiles.map((p) => p.token), ['tokA', 'tokB']);
  const got = await call(store, { method: 'GET', path: '/api/account', authorization: `Bearer ${r2.body.session}` });
  assert.deepEqual(got.body.profiles, [{ token: 'tokA', name: 'Living room' }, { token: 'tokB', name: 'Kids' }]);

  const rm = await call(store, { method: 'POST', path: '/api/account/profiles', authorization: bearer, body: { remove: ['tokA'] } });
  assert.deepEqual(rm.body.profiles.map((p) => p.token), ['tokB']);
  assert.equal(rm.body.removed, undefined);
  // A device that still has the deleted profile can't put it back
  const back = await call(store, { method: 'POST', path: '/api/account/profiles', authorization: bearer, body: { add: [{ token: 'tokA', name: 'Living room' }] } });
  assert.deepEqual(back.body.profiles.map((p) => p.token), ['tokB']);

  // Stored encrypted: no token in the clear
  for (const v of store.m.values()) assert.ok(!String(v).includes('tokB'));
});

test('rejects bad tokens, other apps, and emails not on the list', async () => {
  const store = memStore();
  const post = async (credential, extra) => (await call(store, { method: 'POST', path: '/api/auth/google', body: { credential } }, extra)).status;
  assert.equal(await post(await googleToken({ aud: 'someone-else' })), 401);
  assert.equal(await post(await googleToken({ exp: Math.floor(Date.now() / 1000) - 3600 })), 401);
  assert.equal(await post(await googleToken({ iss: 'evil.example' })), 401);
  const other = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign']);
  assert.equal(await post(await googleToken({}, { key: other.privateKey })), 401);
  assert.equal(await post('garbage'), 401);
  assert.equal(await post(await googleToken({}), { auth: { ...auth, allowedEmails: 'mom@example.com, dad@example.com' } }), 403);
  assert.equal(await post(await googleToken({}), { auth: { ...auth, allowedEmails: 'Tom@Example.com' } }), 200);
});

test('account calls need a valid session', async () => {
  const store = memStore();
  assert.equal((await call(store, { method: 'GET', path: '/api/account' })).status, 401);
  assert.equal((await call(store, { method: 'GET', path: '/api/account', authorization: 'Bearer nope.nope' })).status, 401);
  const forged = await signSession('a'.repeat(64), 'another-secret');
  assert.equal((await call(store, { method: 'GET', path: '/api/account', authorization: `Bearer ${forged}` })).status, 401);
  // A valid session for an account that doesn't exist yet
  const s = await signSession('b'.repeat(64), auth.secret);
  assert.equal((await call(store, { method: 'POST', path: '/api/account/profiles', authorization: `Bearer ${s}`, body: { add: [{ token: 't' }] } })).status, 401);
});

test('sessions expire', async () => {
  const s = await signSession('c'.repeat(64), 'k', Date.now() - 500 * 86400000);
  assert.equal(await verifySession(s, 'k'), null);
  assert.equal(await verifySession(await signSession('c'.repeat(64), 'k'), 'k'), 'c'.repeat(64));
});

test('a signed-in phone linking a TV hands the TV its own account session', async () => {
  const store = memStore();
  const signIn = await call(store, { method: 'POST', path: '/api/auth/google', body: { credential: await googleToken({}) } });
  await call(store, { method: 'POST', path: '/api/account/profiles', authorization: `Bearer ${signIn.body.session}`, body: { add: [{ token: 'tokA', name: 'Home' }] } });

  const tv = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, false, ['encrypt', 'decrypt']);
  const pub = b64u(await crypto.subtle.exportKey('spki', tv.publicKey));
  const { body: { code } } = await call(store, { method: 'POST', path: '/api/tv', body: { pub } });

  // Not signed in (or no account flag): just the profile blob, as before
  const plain = await call(store, { method: 'POST', path: `/api/tv/${code}`, body: { blob: 'x', account: true } });
  assert.equal(plain.status, 204);
  assert.equal((await call(store, { method: 'GET', path: `/api/tv/${code}` })).body.sessionBlob, undefined);

  const { body: { code: code2 } } = await call(store, { method: 'POST', path: '/api/tv', body: { pub } });
  await call(store, { method: 'POST', path: `/api/tv/${code2}`, authorization: `Bearer ${signIn.body.session}`, body: { blob: 'x', account: true } });
  const got = await call(store, { method: 'GET', path: `/api/tv/${code2}` });
  assert.equal(got.body.blob, 'x');
  const session = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, tv.privateKey, Buffer.from(got.body.sessionBlob, 'base64url')));
  const acct = await call(store, { method: 'GET', path: '/api/account', authorization: `Bearer ${session}` });
  assert.deepEqual(acct.body.profiles, [{ token: 'tokA', name: 'Home' }]);
});

test('retries JWKS refresh once when signing key rotates (unknown kid)', async () => {
  const { verifyGoogleIdToken } = await import('../proxy/accounts.js');
  const calls = [];
  const token = await googleToken({}, { kid: 'k-rotated' });
  const dynamicJwks = async (force = false) => {
    calls.push(force);
    return force ? [{ ...jwk, kid: 'k-rotated' }] : [jwk];
  };
  const claims = await verifyGoogleIdToken(token, CLIENT, dynamicJwks);
  assert.equal(claims.email, 'tom@example.com');
  assert.deepEqual(calls, [false, true]);
});

test('returns 503 instead of falling back to stale KV when profile Durable Object fails', async () => {
  const store = memStore();
  const id = 'a'.repeat(64);
  await store.put(`profile:${id}`, JSON.stringify({ version: 1, data: 'stale' }));
  const r = await handleProfileApi(
    { method: 'GET', path: `/api/profile/${id}`, ip: '1.2.3.4' },
    store,
    { profileHandler: async () => { throw new Error('DO timeout'); } },
  );
  assert.equal(r.status, 503);
});
