import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyPlayback,
  classifyPlaylistLoad,
  classifyProblemLine,
  createAuditStore,
  playlistAuditKey,
  redactAuditText,
} from '../js/audit.js';

function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

test('classifyPlayback distinguishes provider, proxy, player, and network failures', () => {
  // Provider HTTP 404 (previously fell through to generic error)
  const missing = classifyPlayback({ probes: [{ status: 404, upstream: '404' }] });
  assert.equal(missing.fault, 'provider');
  assert.equal(missing.code, 'http-404');

  // Provider HTTP 503
  const srv = classifyPlayback({ probes: [{ status: 503, upstream: '503' }] });
  assert.equal(srv.fault, 'provider');
  assert.equal(srv.code, 'http-503');

  // Provider HTML error page on 200
  const html = classifyPlayback({ probes: [{ status: 200, content: { kind: 'HTML page (not video)', message: 'Account expired' } }] });
  assert.equal(html.fault, 'provider');
  assert.equal(html.code, 'non-video-response');

  // Provider empty 200 OK
  const empty = classifyPlayback({ probes: [{ status: 200, content: { kind: 'empty' } }] });
  assert.equal(empty.fault, 'provider');
  assert.equal(empty.code, 'empty-stream');

  // Cloudflare proxy socket limit
  const proxy = classifyPlayback({ probes: [{ status: 502, proxyKind: 'cloudflare', proxyError: 'socket-failed' }] });
  assert.equal(proxy.fault, 'proxy');
  assert.equal(proxy.code, 'proxy-socket-failed');

  // Reachable MPEG-TS stream that failed to start -> player fault
  const playerFail = classifyPlayback({
    report: ['✗ hlsjs http://x/1.m3u8: no picture after 12s'],
    probes: [{ status: 200, content: { kind: 'MPEG-TS', streams: ['H.264 video', 'AAC audio'], problems: [] } }],
  });
  assert.equal(playerFail.fault, 'player');
  assert.equal(playerFail.code, 'player-start-failed');

  // Unplayable codec flagged by probe -> player fault
  const codec = classifyPlayback({
    probes: [{ status: 200, content: { kind: 'MPEG-TS', streams: ['MPEG-2 video'], problems: ['Browsers can’t decode MPEG-2 video.'] } }],
  });
  assert.equal(codec.fault, 'player');
  assert.equal(codec.code, 'unsupported-codec');

  // Mid-stream drop with provider 401 on post-drop probe -> provider fault
  const dropAuth = classifyPlayback({ dropped: true, error: 'stream stalled', probes: [{ status: 401, upstream: '401' }] });
  assert.equal(dropAuth.fault, 'provider');
  assert.equal(dropAuth.code, 'http-401');

  // Mid-stream drop while stream still answers healthy -> network/stall
  const dropStall = classifyPlayback({
    dropped: true,
    error: 'stream stalled',
    probes: [{ status: 200, content: { kind: 'HLS playlist', codecs: [], problems: [] } }],
  });
  assert.equal(dropStall.fault, 'network');
  assert.equal(dropStall.code, 'midstream-stall');

  // Account limit overrides generic refusal
  const acctFull = classifyPlayback({ refused: true, account: { status: 'Active', active: 2, max: 2 } });
  assert.equal(acctFull.fault, 'provider');
  assert.equal(acctFull.code, 'account-limit');
});

test('classifyPlaylistLoad and classifyProblemLine categorize load & log errors', () => {
  assert.equal(classifyPlaylistLoad(Object.assign(new Error('HTTP 401'), { status: 401 })).fault, 'provider');
  assert.equal(classifyPlaylistLoad(new Error('The server sent JSON, not an M3U playlist.')).fault, 'provider');
  assert.equal(classifyPlaylistLoad(new Error('This device appears to be offline.')).fault, 'network');
  assert.equal(classifyProblemLine('✗ hlsjs (proxy) <url>: manifestLoadError (HTTP 404)').fault, 'provider');
  assert.equal(classifyProblemLine('⏸ buffering 4.2s (stall #2)').fault, 'network');
  assert.equal(classifyProblemLine('✗ unsupported format: MKV').fault, 'player');
});

test('playlistAuditKey and redactAuditText strip credentials', () => {
  const k1 = playlistAuditKey({ url: 'http://panel.example:8080/get.php?username=alice&password=supersecret&type=m3u' });
  const k2 = playlistAuditKey({ url: 'http://panel.example:8080/get.php?username=alice&password=otherpass&type=m3u_plus' });
  assert.equal(k1, k2);
  assert.ok(!k1.includes('supersecret'));
  assert.ok(!k1.includes('otherpass'));

  const redacted = redactAuditText('failed http://panel.example/live/alice/supersecret/123.m3u8?token=xyz123');
  assert.ok(!redacted.includes('supersecret'));
  assert.ok(!redacted.includes('xyz123'));
  assert.ok(redacted.includes('<panel.example .m3u8>'));
});

test('audit store tracks playlists separately, produces Player vs Provider verdicts, and refines failures', () => {
  const store = createAuditStore(memoryStorage());
  const listA = { url: 'http://a.example/get.php?username=u1&password=p1&type=m3u_plus', name: 'List A' };
  const listB = { url: 'http://b.example/list.m3u', name: 'List B' };

  store.recordLoad(listA, { ok: true, channels: 120 });
  store.recordPlay(listA, { channel: 'News 1', ok: true, durationMs: 1200, engine: 'hlsjs', via: 'proxy' });
  store.recordPlay(listA, { channel: 'Sports 1', ok: false, fault: 'provider', code: 'http-403', summary: 'HTTP 403', via: 'proxy' });
  store.refineLatestFailure(listA, 'Sports 1', { fault: 'proxy', code: 'provider-blocks-proxy', summary: 'Provider refused Cloudflare proxy' });

  const a = store.getPlaylist(listA);
  assert.equal(a.faults.provider, 0);
  assert.equal(a.faults.proxy, 1);

  store.recordLoad(listB, { ok: false, error: 'HTTP 404 Not Found', fault: 'provider', code: 'playlist-http-404' });
  store.recordPlay(listB, { channel: 'Ch 2', ok: false, fault: 'provider', code: 'http-404', summary: 'Missing stream' });
  store.recordPlay(listB, { channel: 'Ch 3', ok: false, fault: 'provider', code: 'http-503', summary: 'Server down' });

  const verdict = store.overallVerdict();
  assert.match(verdict.headline, /Mostly playlist \/ provider issues/);
  assert.equal(verdict.totals.provider, 3);
  assert.equal(verdict.totals.proxy, 1);
  assert.equal(verdict.totals.player, 0);

  const report = store.formatReport({ version: '0.37.5' });
  assert.ok(report.includes('List A'));
  assert.ok(report.includes('List B'));
  assert.ok(!report.includes('p1'));

  store.clear();
  assert.equal(store.list().length, 0);
});
