import test from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
const { Account, signInSupported } = await import('../js/account.js');

function setup({ local, remote, missing = [] }) {
  mem.clear();
  mem.set('o3xr.session', JSON.stringify('s'));
  const calls = [];
  let list = [...local];
  let active = list[0] || null;
  const profiles = {
    list: () => list,
    active: () => active,
    join: async (token, name, { activate }) => {
      if (missing.includes(token)) throw new Error('gone');
      const p = { id: `id-${token}`, token, name };
      list = [...list, p];
      if (activate) active = p;
    },
  };
  let acct = { email: 'tom@example.com', profiles: [...remote] };
  const a = new Account({ apiBase: () => 'http://x/api/', profiles });
  a.api = async (path, { body } = {}) => {
    calls.push({ path, body });
    const removed = new Set(body?.remove || []);
    const byToken = new Map(acct.profiles.map((p) => [p.token, p]));
    for (const p of body?.add || []) byToken.set(p.token, p);
    for (const t of removed) byToken.delete(t);
    acct = { ...acct, profiles: [...byToken.values()] };
    return { ok: true, status: 200, data: acct };
  };
  return { a, calls, get list() { return list; }, get active() { return active; }, get acct() { return acct; } };
}

test('first sign-in uploads this device’s profiles and brings the account’s down', async () => {
  const t = setup({ local: [{ id: 'id-L', token: 'L', name: 'Laptop' }], remote: [{ token: 'R', name: 'Living room' }] });
  await t.a.reconcile({ profiles: [{ token: 'R', name: 'Living room' }] });
  assert.deepEqual(t.acct.profiles.map((p) => p.token).sort(), ['L', 'R']);
  assert.deepEqual(t.list.map((p) => p.token), ['L', 'R']);
  assert.equal(t.active.token, 'L'); // didn't switch away from the profile in use
});

test('a fresh browser switches to the first account profile', async () => {
  const t = setup({ local: [], remote: [{ token: 'R', name: 'Living room' }] });
  await t.a.reconcile({ profiles: [{ token: 'R', name: 'Living room' }] });
  assert.equal(t.active.token, 'R');
});

test('profiles removed from this device stay away, deleted ones leave the account', async () => {
  const t = setup({ local: [], remote: [{ token: 'S', name: 'Skip' }, { token: 'G', name: 'Gone' }], missing: ['G'] });
  t.a.skip('S');
  await t.a.reconcile({ profiles: [{ token: 'S', name: 'Skip' }, { token: 'G', name: 'Gone' }] });
  assert.deepEqual(t.list, []);
  assert.deepEqual(t.acct.profiles.map((p) => p.token), ['S']);
});

test('no Google sign-in inside the TV and Quest app WebViews', () => {
  assert.equal(signInSupported('Mozilla/5.0 Chrome/129 TunerTV'), false);
  assert.equal(signInSupported('Mozilla/5.0 Chrome/129 TunerQuest'), false);
  assert.equal(signInSupported('Mozilla/5.0 (Macintosh) Chrome/129 Safari/537.36'), true);
});
