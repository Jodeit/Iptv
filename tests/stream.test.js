import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamPlayer, reorderReconnectSources } from '../js/stream.js';

function playerForRecovery(live) {
  const player = Object.create(StreamPlayer.prototype);
  player.video = { duration: 3600, currentTime: 1200 };
  player.live = live;
  player.resumeAt = 0;
  player.token = 1;
  player.reconnects = 0;
  player.sources = [];
  player.report = [];
  player.onStatus = () => {};
  player.log = () => {};
  player.load = (_sources, options) => { player.reconnectOptions = options; };
  return player;
}

test('live recovery rejoins the live edge instead of restoring an old position', () => {
  const player = playerForRecovery(true);
  player.recover(1, 'stream stalled');
  assert.equal(player.resumeAt, 0);
  assert.deepEqual(player.reconnectOptions, { reconnect: true });
});

test('VOD recovery preserves its playback position', () => {
  const player = playerForRecovery(false);
  player.recover(1, 'stream stalled');
  assert.equal(player.resumeAt, 1200);
});

test('exhausted recovery produces a structured dropped diagnosis', () => {
  const player = playerForRecovery(true);
  player.reconnects = 3;
  player.destroy = () => {};
  let errArgs = null;
  player.onError = (summary, report, meta) => { errArgs = { summary, report, meta }; };
  player.recover(1, 'stream stalled');
  assert.ok(errArgs);
  assert.equal(errArgs.meta.dropped, true);
  assert.equal(errArgs.meta.diagnosis.fault, 'network');
  assert.equal(errArgs.meta.diagnosis.code, 'midstream-drop');
});

test('repeated live MPEG-TS stalls switch reconnect priority to HLS', () => {
  const ts = { src: 'http://example.com/live/u/p/1.ts', hint: 'http://example.com/live/u/p/1.ts', label: 'proxy' };
  const hls = { src: 'http://example.com/live/u/p/1.m3u8', hint: 'http://example.com/live/u/p/1.m3u8', label: 'proxy' };

  const first = reorderReconnectSources([ts, hls], { live: true, lastEngine: 'mpegts', reconnects: 1, winnerSource: ts });
  assert.equal(first.switchedToHls, false);
  assert.equal(first.list[0], ts);

  const second = reorderReconnectSources([ts, hls], { live: true, lastEngine: 'mpegts', reconnects: 2, winnerSource: ts });
  assert.equal(second.switchedToHls, true);
  assert.equal(second.list[0], hls);

  const noHls = reorderReconnectSources([ts], { live: true, lastEngine: 'mpegts', reconnects: 2, winnerSource: ts });
  assert.equal(noHls.switchedToHls, false);
  assert.equal(noHls.list[0], ts);
});

test('goLive returns null for non-live VOD playback', () => {
  const player = playerForRecovery(false);
  assert.equal(player.goLive(), null);
});

test('goLive seeks HLS streams to liveSyncPosition, restarts load, and resumes', () => {
  const player = playerForRecovery(true);
  let played = false;
  let loadedFrom = null;
  player.video = {
    currentTime: 40,
    paused: true,
    play: () => { played = true; return Promise.resolve(); },
  };
  player.hls = {
    liveSyncPosition: 120,
    startLoad: (pos) => { loadedFrom = pos; },
  };
  assert.equal(player.goLive(), 'seek');
  assert.equal(player.video.currentTime, 120);
  assert.equal(loadedFrom, -1);
  assert.equal(played, true);
});

test('goLive seeks non-HLS streams near seekable end when behind live', () => {
  const player = playerForRecovery(true);
  let played = false;
  player.video = {
    currentTime: 10,
    paused: true,
    ended: false,
    seekable: { length: 1, start: () => 0, end: () => 45 },
    play: () => { played = true; return Promise.resolve(); },
  };
  assert.equal(player.goLive(), 'seek');
  assert.equal(player.video.currentTime, 44.5);
  assert.equal(played, true);
});

test('goLive reloads live sources when no live seekable range is ahead', () => {
  const player = playerForRecovery(true);
  player.sources = [{ src: 'http://example.com/live/u/p/1.ts', hint: 'http://example.com/live/u/p/1.ts' }];
  player.video = {
    currentTime: 10,
    paused: true,
    ended: false,
    seekable: { length: 0 },
  };
  assert.equal(player.goLive(), 'reload');
  assert.deepEqual(player.reconnectOptions, { live: true });
});
