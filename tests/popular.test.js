import { test } from 'node:test';
import assert from 'node:assert/strict';
import { networkKey, viewers, byPopularity } from '../js/popular.js';

test('networkKey tidies provider names', () => {
  assert.equal(networkKey('Bravo East HD'), 'BRAVO');
  assert.equal(networkKey('A&E'), 'A AND E');
  assert.equal(networkKey('E!'), 'E');
  assert.equal(networkKey('US Fox News Channel'), 'FOX NEWS CHANNEL');
});

test('viewers knows cable networks and broadcast stations, not look-alikes', () => {
  assert.equal(viewers({ clean: 'Fox News Channel' }), 2280);
  assert.equal(viewers({ clean: 'Bravo West' }), 322);
  assert.equal(viewers({ clean: 'USA Network' }), 571);
  assert.equal(viewers({ clean: 'ESPN 2' }), 136);
  assert.equal(viewers({ clean: 'ESPN' }), 667);
  assert.equal(viewers({ clean: 'ABC KVUE AUSTIN', net: 'ABC' }), 3897);
  assert.equal(viewers({ clean: 'CBS News Detroit' }), 0);
  assert.equal(viewers({ clean: 'Fox Business Network' }), 110);
  assert.equal(viewers({ clean: 'Some Random 24/7' }), 0);
});

test('byPopularity puts big networks first and keeps the rest in order', () => {
  const list = ['Grit', 'Reelz', 'Local Weather', 'HGTV', 'Zebra', 'Fox News'].map((clean) => ({ clean, net: clean === 'Grit' ? 'GRIT' : '' }));
  assert.deepEqual(byPopularity(list).map((c) => c.clean), ['Fox News', 'HGTV', 'Grit', 'Reelz', 'Local Weather', 'Zebra']);
});
