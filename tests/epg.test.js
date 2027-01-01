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

test('loadBulk skips per-channel crawling when xmltv.php succeeds', async () => {
  const urls = [];
  const xml = '<tv><programme channel="espn" start="20270101000000 +0000" stop="20270102000000 +0000"><title>Live Game</title></programme></tv>';
  const guide = new Guide({
    fetcher: async (url) => {
      urls.push(url);
      if (url.includes('xmltv.php')) {
        return { ok: true, body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(xml)); c.close(); } }) };
      }
      return { ok: true, json: async () => ({ epg_listings: [] }) };
    },
  });
  guide.setSource({ xtream: { server: 'https://a.example', username: 'u', password: 'p' } });
  const channels = [
    { id: 'c1', kind: 'live', tvgId: 'espn', url: 'https://a.example/u/p/1' },
    { id: 'c2', kind: 'live', tvgId: 'missing', url: 'https://a.example/u/p/2' },
  ];
  guide.setChannels(channels);
  guide.loadBulk(channels);
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(guide.bulkState, 'ready');
  assert.equal(guide.bgQueue.length, 0);
  assert.equal(guide.bgTotal, 0);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /xmltv\.php/);
});

test('loadBulk caps fallback crawl at 200 and pauses/resumes background fetches at concurrency 1', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const fetched = [];
  const guide = new Guide({
    fetcher: async (url) => {
      if (url.includes('xmltv.php')) return { ok: false, status: 404, body: null };
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      fetched.push(url);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      return { ok: true, json: async () => ({ epg_listings: [] }) };
    },
  });
  guide.setSource({ xtream: { server: 'https://a.example', username: 'u', password: 'p' } });
  guide.setBackgroundPaused(true);
  const channels = Array.from({ length: 250 }, (_, i) => ({
    id: `c${i}`, kind: 'live', url: `https://a.example/u/p/${i + 1}`,
  }));
  guide.loadBulk(channels);
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(guide.bulkState, 'failed');
  assert.equal(guide.bgTotal, 200);
  assert.equal(fetched.length, 0);
  assert.equal(guide.progress().state, 'ready');

  guide.setBackgroundPaused(false);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(fetched.length >= 1);
  assert.equal(maxInFlight, 1);
  guide.setBackgroundPaused(true);
});
