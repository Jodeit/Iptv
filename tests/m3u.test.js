import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchPlaylist, parseXtream } from '../js/m3u.js';
import { XtreamLibrary } from '../js/xtream.js';

async function withResponse(response, check) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => response;
  try {
    await check();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('reports an empty playlist response distinctly', async () => {
  await withResponse(new Response(''), () => assert.rejects(
    fetchPlaylist('https://provider.example/list.m3u'),
    /empty response/,
  ));
});

test('identifies web pages returned instead of playlists', async () => {
  await withResponse(new Response('<!doctype html><title>Login</title>', {
    headers: { 'content-type': 'text/html' },
  }), () => assert.rejects(
    fetchPlaylist('https://provider.example/list.m3u'),
    /web page instead of an M3U playlist/,
  ));
});

test('identifies authentication errors in JSON responses', async () => {
  await withResponse(new Response('{"user_info":{"auth":0}}', {
    headers: { 'content-type': 'application/json' },
  }), () => assert.rejects(
    fetchPlaylist('https://provider.example/get.php'),
    /authentication error/,
  ));
});

test('identifies plain-text provider errors without treating them as channels', async () => {
  await withResponse(new Response('Invalid username or password'), () => assert.rejects(
    fetchPlaylist('https://provider.example/list.m3u'),
    /authentication error/,
  ));
});

test('still accepts a playlist made of bare stream URLs', async () => {
  await withResponse(new Response('https://streams.example/channel/1\n'), async () => {
    const channels = await fetchPlaylist('https://provider.example/list.m3u');
    assert.equal(channels.length, 1);
    assert.equal(channels[0].url, 'https://streams.example/channel/1');
  });
});

test('distinguishes an empty M3U header from an unknown response', async () => {
  await withResponse(new Response('#EXTM3U\n'), () => assert.rejects(
    fetchPlaylist('https://provider.example/list.m3u'),
    /no channel entries/,
  ));
});

test('explains common HTTP playlist failures', async () => {
  await withResponse(new Response('Not found', { status: 404 }), () => assert.rejects(
    fetchPlaylist('https://provider.example/list.m3u'),
    /not found \(HTTP 404\)/,
  ));
});

test('parseXtream strips extra slashes before get.php and player_api.php', () => {
  const xt = parseXtream('http://provider.example//get.php?username=u&password=p&type=m3u_plus');
  assert.equal(xt.server, 'http://provider.example');
  assert.equal(xt.username, 'u');
  assert.equal(xt.password, 'p');
});

test('XtreamLibrary.init surfaces non-active account status instead of fetching empty categories', async () => {
  const calls = [];
  const lib = new XtreamLibrary({ server: 'http://provider.example', username: 'u', password: 'p' }, async (url) => {
    calls.push(url);
    return { user_info: { auth: 1, status: 'Expired', exp_date: '1798537426' } };
  });
  await assert.rejects(() => lib.init(), (err) => {
    assert.equal(err.accountStatus, 'Expired');
    assert.match(err.message, /This Xtream account is Expired \(expired /);
    return true;
  });
  assert.equal(calls.length, 1);
});
