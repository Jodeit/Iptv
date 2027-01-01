import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamPlayer, reorderReconnectSources, computeFrameStats, tuningOverlayState } from '../js/stream.js';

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

test('computeFrameStats calculates fps and dropped frame percentages safely', () => {
  const s60 = computeFrameStats({ total: 100, dropped: 2, at: 1000 }, { total: 220, dropped: 8, at: 3000 });
  assert.equal(s60.fps, 60);
  assert.equal(s60.total, 220);
  assert.equal(s60.dropped, 8);
  assert.ok(Math.abs(s60.dropPct - (8 / 220) * 100) < 1e-9);
  assert.equal(s60.recentTotal, 120);
  assert.equal(s60.recentDropped, 6);
  assert.equal(s60.recentDropPct, 5);

  const s30 = computeFrameStats({ total: 0, dropped: 0, at: 0 }, { total: 90, dropped: 0, at: 3000 });
  assert.equal(s30.fps, 30);
  assert.equal(s30.dropPct, 0);
  assert.equal(s30.recentDropPct, 0);

  const reset = computeFrameStats({ total: 500, dropped: 10, at: 5000 }, { total: 30, dropped: 1, at: 7000 });
  assert.equal(reset.fps, null);
  assert.equal(reset.recentTotal, 0);
  assert.equal(reset.total, 30);
  assert.equal(reset.dropped, 1);

  const shortWin = computeFrameStats({ total: 100, dropped: 0, at: 1000 }, { total: 112, dropped: 0, at: 1200 });
  assert.equal(shortWin.fps, null);
  assert.equal(shortWin.recentTotal, 12);
});

test('tuningOverlayState resets per stall and points to provider or network instead of another channel', () => {
  const base = { channelId: 'ch1', channelName: 'TNT HD', canShow: true };

  // Initial tune: shows immediately, no detail under 8s, slow note at >= 8s without channel-switch hint
  let r = tuningOverlayState(null, { ...base, hasPicture: false, now: 1000 });
  assert.equal(r.show, true);
  assert.equal(r.title, 'Tuning to TNT HD…');
  assert.equal(r.detail, '');

  r = tuningOverlayState(r.state, { ...base, hasPicture: false, now: 9000 });
  assert.equal(r.show, true);
  assert.equal(r.detail, 'Still connecting · 8 s · provider or network may be slow');
  assert.equal(/pick another channel/i.test(r.detail), false);

  // Picture arrives: timer clears and hadPicture latches
  r = tuningOverlayState(r.state, { ...base, hasPicture: true, now: 10000 });
  assert.equal(r.show, false);
  assert.equal(r.state.hadPicture, true);
  assert.equal(r.state.waitStartedAt, 0);

  // Stall 115s later: fresh per-stall timer, hidden <1s, Buffering at 1-4s, detail at >=5s
  r = tuningOverlayState(r.state, { ...base, hasPicture: false, now: 116000 });
  assert.equal(r.show, false);

  r = tuningOverlayState(r.state, { ...base, hasPicture: false, now: 117500 });
  assert.equal(r.show, true);
  assert.equal(r.title, 'Buffering TNT HD…');
  assert.equal(r.detail, '');

  r = tuningOverlayState(r.state, { ...base, hasPicture: false, now: 121000 });
  assert.equal(r.show, true);
  assert.equal(r.title, 'Buffering TNT HD…');
  assert.equal(r.detail, 'Waiting on provider or network · 5 s');

  // Resume and stall again: timer resets back to 0s (not cumulative)
  r = tuningOverlayState(r.state, { ...base, hasPicture: true, now: 122000 });
  assert.equal(r.show, false);
  r = tuningOverlayState(r.state, { ...base, hasPicture: false, now: 130000 });
  assert.equal(r.show, false);
  r = tuningOverlayState(r.state, { ...base, hasPicture: false, now: 135000 });
  assert.equal(r.detail, 'Waiting on provider or network · 5 s');

  // Switching channels resets hadPicture
  r = tuningOverlayState(r.state, { channelId: 'ch2', channelName: 'TBS HD', hasPicture: false, canShow: true, now: 140000 });
  assert.equal(r.state.hadPicture, false);
  assert.equal(r.show, true);
  assert.equal(r.title, 'Tuning to TBS HD…');
});

test('holdLiveBuffer pauses until cushion refills and cancelRebuffer aborts cleanly', async () => {
  const player = playerForRecovery(true);
  let paused = false;
  let played = 0;
  let ahead = 0.2;
  player.video = {
    pause: () => { paused = true; },
    play: () => { paused = false; played++; return Promise.resolve(); },
  };
  player.bufferedAhead = () => ahead;

  player.holdLiveBuffer(1);
  assert.equal(paused, true);
  assert.equal(player._rebuffering, true);

  // Buffer refills to target (3.5s) -> resumes playback and clears _rebuffering
  ahead = 3.6;
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(player._rebuffering, false);
  assert.equal(paused, false);
  assert.equal(played, 1);

  // cancelRebuffer clears an active hold without calling play()
  ahead = 0.1;
  player.holdLiveBuffer(1);
  assert.equal(player._rebuffering, true);
  player.cancelRebuffer();
  assert.equal(player._rebuffering, false);
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(played, 1);
});
