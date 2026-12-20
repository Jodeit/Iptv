import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bellwethers, probeStream, probeChannel } from '../js/health.js';

const ch = (name, group = 'US', extra = {}) => ({ name, group, url: `http://x/live/u/p/${name.replace(/\W/g, '')}.ts`, ...extra });

test('bellwethers: ESPN first (the US copy), then the most watched network', () => {
  const list = [ch('LAT - ESPN', 'LATAM'), ch('Reelz'), ch('US: ESPN HD', 'USA | SPORTS'), ch('ESPN 2'), ch('Fox News Channel'), ch('Movie', 'VOD', { kind: 'movie' })];
  assert.deepEqual(bellwethers(list).map((c) => c.name), ['US: ESPN HD', 'Fox News Channel']);
});

test('bellwethers: no ESPN, unknown channels → the first live one', () => {
  assert.deepEqual(bellwethers([ch('CNN'), ch('HGTV')]).map((c) => c.name), ['HGTV', 'CNN']);
  assert.deepEqual(bellwethers([ch('Local 1'), ch('Local 2')]).map((c) => c.name), ['Local 1']);
  assert.deepEqual(bellwethers([]), []);
});

const res = (status, body, type = '') => new Response(body, { status, headers: { 'content-type': type } });
function fakeFetch(map) {
  return async (url, { signal } = {}) => {
    const h = map[url];
    if (!h) throw new TypeError('Failed to fetch');
    if (h === 'hang') return new Promise((_, rej) => signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))));
    return res(...h);
  };
}

test('probeStream: TS bytes play, 401 is a refusal, HTML is not video, slow is a timeout', async () => {
  const ts = new Uint8Array(188 * 4).fill(0x47);
  const f = fakeFetch({ 'http://a/1.ts': [200, ts], 'http://a/2.ts': [401, 'no'], 'http://a/3.ts': [200, '<html>blocked</html>'], 'http://a/4.ts': 'hang' });
  assert.equal((await probeStream('http://a/1.ts', { fetch: f })).ok, true);
  const r = await probeStream('http://a/2.ts', { fetch: f });
  assert.equal(r.ok, false); assert.equal(r.status, 401);
  assert.equal((await probeStream('http://a/3.ts', { fetch: f })).why, 'a web page, not video');
  assert.equal((await probeStream('http://a/4.ts', { fetch: f, timeout: 50 })).why, 'timeout');
});

test('probeStream: HLS follows master → variant → newest segment', async () => {
  const f = fakeFetch({
    'http://h/live.m3u8': [200, '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nv/index.m3u8\n', 'application/vnd.apple.mpegurl'],
    'http://h/v/index.m3u8': [200, '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\ns1.ts\n#EXTINF:6,\ns2.ts\n'],
    'http://h/v/s2.ts': [200, new Uint8Array(4096).fill(0x47)],
  });
  assert.equal((await probeStream('http://h/live.m3u8', { fetch: f })).ok, true);
  const g = fakeFetch({ 'http://h/live.m3u8': [200, '#EXTM3U\n#EXTINF:6,\ns.ts\n'], 'http://h/s.ts': [403, ''] });
  assert.equal((await probeStream('http://h/live.m3u8', { fetch: g })).status, 403);
});

test('probeChannel: stops at the first that plays, keeps the provider refusal over a browser block', async () => {
  const f = fakeFetch({ 'http://p/a.ts': [401, ''], 'http://p/b.ts': [200, new Uint8Array(100).fill(0x47)] });
  const ok = await probeChannel([{ src: 'http://blocked/a.ts' }, { src: 'http://p/a.ts', label: 'proxy' }, { src: 'http://p/b.ts', label: 'proxy' }], { fetch: f });
  assert.equal(ok.ok, true); assert.equal(ok.via, 'proxy');
  const bad = await probeChannel([{ src: 'http://p/a.ts', label: 'proxy' }, { src: 'http://blocked/a.ts' }], { fetch: f });
  assert.equal(bad.status, 401);
});

test('probeChannel: a timeout outranks a missing .m3u8 copy', async () => {
  const f = fakeFetch({ 'http://s/a.m3u8': [404, ''], 'http://s/a.ts': 'hang' });
  const r = await probeChannel([{ src: 'http://s/a.m3u8' }, { src: 'http://s/a.ts' }], { fetch: f, timeout: 50 });
  assert.equal(r.why, 'timeout');
});
