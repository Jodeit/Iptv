import test from 'node:test';
import assert from 'node:assert/strict';
import { Similar, combineRecommendations, indexCatalog, matchTrending } from '../js/similar.js';

test('combines recommendations from multiple seeds and excludes watched titles', () => {
  const catalog = indexCatalog([
    { id: 'one', name: 'North Star (2020)', kind: 'movie' },
    { id: 'two', name: 'Quiet River (2021)', kind: 'movie' },
    { id: 'three', name: 'Blue Valley (2019)', kind: 'movie' },
    { id: 'watched', name: 'Old Harbor (2018)', kind: 'movie' },
  ]);
  const picks = combineRecommendations([
    { weight: 1, recs: [{ id: '1', title: 'North Star', year: 2020 }, { id: '2', title: 'Quiet River', year: 2021 }, { id: '4', title: 'Old Harbor', year: 2018 }] },
    { weight: 1, recs: [{ id: '2', title: 'Quiet River', year: 2021 }, { id: '3', title: 'Blue Valley', year: 2019 }] },
  ], catalog, new Set(['one', 'watched']));

  assert.deepEqual(picks.map((item) => item.id), ['two', 'three']);
});

test('trending titles keep TMDB order and only what the provider has', () => {
  const catalog = indexCatalog([
    { id: 'a', name: 'EN - Quiet River (2024) [4K]', kind: 'movie' },
    { id: 'b', name: 'North Star', kind: 'movie', tmdb: '77' },
    { id: 'c', name: 'Blue Valley (2010)', kind: 'movie' },
    { id: 'a2', name: 'Quiet River (2024)', kind: 'movie' },
  ]);
  const hits = matchTrending([
    { id: '1', title: 'Not Here', year: 2025 },
    { id: '77', title: 'Renamed Upstream', year: 2025 }, // matched by TMDB id
    { id: '2', title: 'Quiet River', year: 2025 }, // a year off is fine
    { id: '3', title: 'Blue Valley', year: 2024 }, // a remake, not the 2010 film
    { id: '4', title: 'Quiet River', year: 2024 }, // the same provider title is not repeated
  ], catalog);
  assert.deepEqual(hits.map((h) => [h.item.id, h.t.id]), [['b', '77'], ['a', '2']]);
});

test('cast: a film uses credits, a show its aggregate credits with the first part played', async () => {
  const calls = [];
  const fetcher = async (url) => {
    calls.push(url);
    const tv = url.includes('/tv/');
    const cast = tv
      ? [{ name: 'Ana Lee', profile_path: '/a.jpg', roles: [{ character: '' }, { character: 'Mara' }] }]
      : [{ name: 'Ben Ford', profile_path: null, character: 'Captain' }, { name: '' }];
    return { ok: true, status: 200, headers: new Map(), json: async () => ({ cast }) };
  };
  const s = new Similar({ fetcher, getKey: () => '0123456789abcdef0123456789abcdef' });
  assert.deepEqual(await s.credits({ type: 'movie', id: '1' }), [{ name: 'Ben Ford', photo: '', role: 'Captain' }]);
  assert.deepEqual(await s.credits({ type: 'tv', id: '2' }), [{ name: 'Ana Lee', photo: '/a.jpg', role: 'Mara' }]);
  assert.match(calls[0], /\/movie\/1\/credits\?/);
  assert.match(calls[1], /\/tv\/2\/aggregate_credits\?/);
});
