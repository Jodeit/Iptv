import test from 'node:test';
import assert from 'node:assert/strict';
import { Guide } from '../js/epg.js';

test('skips and reports Xtream guide entries without a channel URL', () => {
  const problems = [];
  const guide = new Guide({ fetcher: async () => {}, onProblem: (message) => problems.push(message) });
  guide.setSource({ xtream: { server: 'https://provider.example', username: 'user', password: 'pass' } });

  assert.doesNotThrow(() => guide.request({ id: 'missing-url', kind: 'live' }));
  guide.crawl([{ id: 'missing-url', kind: 'live' }]);

  assert.equal(guide.queue.length, 0);
  assert.equal(guide.bgQueue.length, 0);
  assert.equal(problems.length, 2);
});

test('reset ignores stale in-flight EPG completions and keeps active >= 0', async () => {
  let resolveFetch;
  const guide = new Guide({
    fetcher: () => new Promise((resolve) => { resolveFetch = resolve; }),
  });
  guide.setSource({ xtream: { server: 'https://a.example', username: 'u', password: 'p' } });
  guide.request({ id: 'ch1', kind: 'live', url: 'https://a.example/u/p/101' });
  assert.equal(guide.active, 1);

  guide.setSource({ xtream: { server: 'https://b.example', username: 'u', password: 'p' } });
  assert.equal(guide.active, 0);

  resolveFetch({ ok: true, json: async () => ({ epg_listings: [{ start_timestamp: 1, stop_timestamp: 2, title: 'Old' }] }) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(guide.active, 0);
  assert.equal(guide.byChannel.size, 0);
});
