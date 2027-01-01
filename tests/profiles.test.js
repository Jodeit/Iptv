import test from 'node:test';
import assert from 'node:assert/strict';
import { Profiles, metaPopularityFresh, metaRecordFresh } from '../js/profiles.js';

function fingerprint(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16);
}

function profileForSync(api) {
  const blob = 'encrypted-profile';
  const profile = { version: 3, rev: fingerprint(blob) };
  const instance = Object.create(Profiles.prototype);
  Object.assign(instance, {
    status: { state: 'local', message: '' },
    _dirty: false,
    pushing: null,
    pulling: null,
    lastPullAt: 0,
    doc: {},
    onStatus: () => {},
    onLog: () => {},
    active: () => profile,
    keysFor: async () => ({ id: 'profile-id', key: {} }),
    api: async () => api({ version: profile.version, data: blob }),
  });
  return instance;
}

test('coalesces overlapping profile pulls and throttles redundant checks', async () => {
  let requests = 0, release;
  const response = new Promise((resolve) => { release = resolve; });
  const instance = profileForSync(async (data) => {
    requests++;
    await response;
    return { status: 200, ok: true, data };
  });

  const first = instance.pull();
  const overlapping = instance.pull();
  assert.strictEqual(overlapping, first);
  await Promise.resolve();
  assert.equal(requests, 1);
  release();
  await first;

  assert.equal(instance.pull(), undefined);
  await instance.pull({ force: true });
  assert.equal(requests, 2);
});

test('keeps known age ratings while retrying titles with no rating weekly', () => {
  const now = Date.now();
  const oldKnown = ['PG-13', 7.5, now - 365 * 86400000];
  const oldUnknown = ['', 0, now - 8 * 86400000];
  const recentUnknown = ['', 0, now - 6 * 86400000];

  assert.equal(metaRecordFresh(oldKnown, now), true);
  assert.equal(metaPopularityFresh(oldKnown, now), false);
  assert.equal(metaRecordFresh(oldUnknown, now), false);
  assert.equal(metaRecordFresh(recentUnknown, now), true);
});

test('push snapshots profile and document before awaiting keysFor so switching cannot overwrite old profile', async () => {
  const uploaded = [];
  const oldProfile = { id: 'old-id', token: 'old-tok', version: 1, name: 'Old', rev: '' };
  const newProfile = { id: 'new-id', token: 'new-tok', version: 1, name: 'New', rev: '' };
  let active = oldProfile;
  let releaseKeys;
  const oldKeyPromise = new Promise((r) => { releaseKeys = r; });

  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const instance = Object.create(Profiles.prototype);
  Object.assign(instance, {
    status: { state: 'local', message: '' },
    _dirty: true,
    dirtySeq: 1,
    pushing: null,
    timer: 0,
    doc: { name: 'Old', playlists: [{ url: 'https://old.example' }], playlistsRemoved: {}, favs: {}, favsRemoved: {}, progress: {}, tmdbMeta: {}, updatedAt: 1 },
    onStatus: () => {},
    onLog: () => {},
    active: () => active,
    saveMeta: () => {},
    keysFor: async (p) => {
      if (p.id === 'old-id') await oldKeyPromise;
      return { id: p.id, key };
    },
    api: async (path, opts) => {
      uploaded.push({ path, data: opts.body.data });
      return { status: 200, ok: true, data: { version: 2 } };
    },
  });

  const p = instance.push(oldProfile, instance.doc);
  // Simulate immediate switch to new profile before old push finishes keysFor
  active = newProfile;
  instance.doc = { name: 'New', playlists: [{ url: 'https://new.example' }], playlistsRemoved: {}, favs: {}, favsRemoved: {}, progress: {}, tmdbMeta: {}, updatedAt: 2 };
  releaseKeys();
  await p;

  assert.equal(uploaded.length, 1);
  assert.equal(uploaded[0].path, 'profile/old-id');
  // Decrypt uploaded payload to verify it contains Old, NOT New
  const [ivB64, ctB64] = uploaded[0].data.split('.');
  const dec = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const plain = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: dec(ivB64) }, key, dec(ctB64))));
  assert.equal(plain.name, 'Old');
  assert.equal(plain.playlists[0].url, 'https://old.example');
});
