import { preferFlat, device } from './device.js';
import { FlatStage } from './flat-stage.js';
import { StreamPlayer, setHlsPreference, setBufferLevel, setAirPlay, setMpegtsWorker } from './stream.js';
import { probe, describeProbe } from './diagnose.js';
import { audit, classifyPlayback, classifyPlaylistLoad, classifyProblemLine, FAULT_LABELS } from './audit.js';
import { logEvent, trace } from './telemetry.js';
import { Cast } from './cast.js';
import { parseM3U, fetchPlaylist, xtreamUrl, parseXtream, maskUrl, playlistKey, xtreamAccount, xtreamAlternates, readBody } from './m3u.js';
import { XtreamLibrary } from './xtream.js';
import { cacheGet, cachePut, cacheDelete } from './cache.js';
import { bellwethers, probeChannel } from './health.js';
import { FILTER_DEFAULTS, makeFilter, kindOf } from './filter.js';
import { annotate, localFilter, dedupe, DEFAULT_MARKET, cleanName } from './normalize.js';
import { VERSION } from './version.js';
import { Account } from './account.js';
import { Profiles, emptyDoc, canSync, capMeta, mergeProgress, metaRecordFresh, metaPopularityFresh } from './profiles.js';
import { Guide } from './epg.js';
import { Ratings, parseTitle } from './ratings.js';
import { GalleryView } from './gallery.js';
import { Similar, indexCatalog, matchCatalog, matchTrending, combineRecommendations, TMDB_IMG } from './similar.js';
import { installBackToMenu } from './back-nav.js';

const $ = (id) => document.getElementById(id);

// ---------- Persistence ----------
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(`o3xr.${key}`); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(`o3xr.${key}`, JSON.stringify(value)); } catch { /* storage full or blocked */ }
  },
};

const DEFAULTS = {
  mode: 'xr3d', relief: 0.18, parallax: 0.8, convergence: 0.5, contrast: 1.4, smooth: 0.006,
  invert: false, showDepth: false, swap: false, view: 'mono',
  size: 6, distance: 5, height: 1.8, curve: 0.15, bright: 1, env: 'cinema', ambient: true, fitWindow: true,
  volume: 1, muted: false, proxy: 'auto', proxyUrl: '', vodPlayer: 'builtin', display: 'auto', hlsEngine: 'auto',
};
const settings = { ...DEFAULTS, ...store.get('settings', {}) };
settings.contentFilter = { ...FILTER_DEFAULTS, ...settings.contentFilter };
const saveSettings = () => store.set('settings', settings);

const DEMO_M3U = `#EXTM3U
#EXTINF:-1 tvg-logo="" group-title="Demo",Big Buck Bunny (HLS)
https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8
#EXTINF:-1 group-title="Demo",Tears of Steel (HLS)
https://demo.unified-streaming.com/k8s/features/stable/video/tears-of-steel/tears-of-steel.ism/.m3u8
#EXTINF:-1 group-title="Demo",Sintel (HLS)
https://bitdash-a.akamaihd.net/content/sintel/hls/playlist.m3u8
#EXTINF:-1 group-title="Demo",Apple fMP4 Bipbop (HLS)
https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8
#EXTINF:-1 group-title="Demo",Elephants Dream (MP4)
https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ElephantsDream.mp4
`;

const PRESETS = [
  { name: 'Demo streams', builtin: true },
  { name: 'iptv-org · News', url: 'https://iptv-org.github.io/iptv/categories/news.m3u' },
  { name: 'iptv-org · Movies', url: 'https://iptv-org.github.io/iptv/categories/movies.m3u' },
  { name: 'iptv-org · Music', url: 'https://iptv-org.github.io/iptv/categories/music.m3u' },
  { name: 'iptv-org · Sports', url: 'https://iptv-org.github.io/iptv/categories/sports.m3u' },
  { name: 'iptv-org · Documentary', url: 'https://iptv-org.github.io/iptv/categories/documentary.m3u' },
  { name: 'iptv-org · Everything', url: 'https://iptv-org.github.io/iptv/index.m3u' },
];

// ---------- State ----------
const isTV = /TunerTV/.test(navigator.userAgent); // the Android TV app (see js/tv.js)
const TV_MAX_COPY_AGE = 6 * 3600 * 1000; // the TV has no ↻ button, so it doesn't trust an older saved copy
const state = {
  channels: [],
  library: [], // channels after the content filter
  filtered: [],
  kind: '',
  current: null,
  group: '',
  query: '',
  favOnly: false,
  favs: new Set(),
  status: 'Pick a channel to start',
  activeMode: settings.mode,
};
let libraryRevision = 0;

let vrPanel = null;
let logTimer = 0;
setHlsPreference(settings.hlsEngine);
// Quest Browser reaches most providers only through the proxy (an https page can't fetch http:// streams), so every
// segment takes the long way round. A deeper cushion by default; the native Quest app connects directly.
const defaultBuffer = device.headsetBrowser ? 'large' : 'normal';
setBufferLevel(settings.buffer || defaultBuffer);

// ---------- Guide (EPG) ----------
// Guide requests go direct when the server allows it, otherwise through the proxy.
function timedSignal(extSignal, ms = 30000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  const onAbort = () => ac.abort();
  extSignal?.addEventListener?.('abort', onAbort, { once: true });
  if (extSignal?.aborted) ac.abort();
  return { signal: ac.signal, done: () => { clearTimeout(timer); extSignal?.removeEventListener?.('abort', onAbort); } };
}

async function smartFetch(url, { signal = null, timeoutMs = 30000 } = {}) {
  const plan = proxyPlan(url);
  if (plan !== 'proxy-first') {
    const t = timedSignal(signal, timeoutMs);
    try { return await fetch(url, { signal: t.signal }); } catch (err) {
      if (signal?.aborted) throw err;
      if (plan === 'direct') throw new Error('blocked');
      markBlocked(url);
    } finally { t.done(); }
  }
  const t = timedSignal(signal, timeoutMs);
  try { return await fetch(proxied(url), { signal: t.signal }); } finally { t.done(); }
}

async function fetchJsonSmart(url, onProgress) {
  const res = await smartFetch(url, { timeoutMs: 45000 });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  const parts = [];
  await readBody(res, (t) => parts.push(t), onProgress);
  return JSON.parse(parts.join(''));
}

const guide = new Guide({
  fetcher: smartFetch,
  onProblem: (message) => logEvent('epg', message, { playlist: state.source?.name || null }),
  onUpdate: (ids) => {
    for (const id of ids || visibleRows) if (visibleRows.has(id)) updateRowEpg(id);
    if (!ids || ids.includes(state.current?.id)) updateNowPlayingEpg();
  },
});

function updateNowPlayingEpg() {
  const ch = state.current;
  const nn = ch && guide.nowNext(ch);
  $('npName').textContent = ch ? (nn?.now ? `${ch.name} · ${nn.now.title}` : ch.name) : 'No channel';
  $('npName').title = nn?.now ? `${fmtTime(nn.now.start)}–${fmtTime(nn.now.stop)} ${nn.now.title}${nn.now.desc ? `\n${nn.now.desc}` : ''}` : '';
  syncMediaSession(ch, nn?.now);
}

// ---------- Remote control (Media Session) ----------
// What the system shows for this page's video (Control Center, lock screen, the Apple TV's
// info panel during AirPlay) and what its remotes do. On live channels the skip buttons and
// the Siri Remote's left/right change channel, since there's nothing to skip through.
function syncMediaSession(ch, now) {
  const ms = navigator.mediaSession;
  if (!ms || !ch || typeof MediaMetadata === 'undefined') return;
  ms.metadata = new MediaMetadata({
    title: now?.title || ch.title || ch.name,
    artist: now?.title ? ch.name : (ch.seriesName || ch.group || ''),
    album: 'Tuner',
    artwork: ch.logo ? [{ src: ch.logo, sizes: '512x512' }] : [],
  });
}

(() => {
  const ms = navigator.mediaSession;
  if (!ms) return;
  const live = () => !state.current || kindOf(state.current) === 'live';
  const set = (action, fn) => { try { ms.setActionHandler(action, fn); } catch { /* not supported here */ } };
  set('play', () => video.play().catch(() => {}));
  set('pause', () => video.pause());
  set('nexttrack', () => step(1));
  set('previoustrack', () => step(-1));
  set('seekforward', (d) => (live() ? step(1) : (video.currentTime += d.seekOffset || 10)));
  set('seekbackward', (d) => (live() ? step(-1) : (video.currentTime -= d.seekOffset || 10)));
  set('seekto', (d) => { if (!live() && Number.isFinite(d.seekTime)) video.currentTime = d.seekTime; });
})();

// Keep progress bars and "now" titles current as programmes change.
setInterval(() => {
  for (const id of visibleRows) updateRowEpg(id);
  updateNowPlayingEpg();
}, 60000);

// ---------- Profiles ----------
// Playlists, favorites, the content filter and the last playlist live in the active profile's
// document (synced across devices); everything else in settings stays on this device.
const apiBase = () => {
  const u = (settings.proxyUrl || '').trim();
  return u ? new URL('/api/', new URL(u, location.href)).href : new URL('api/', location.href).href;
};

// First run with profiles: move this device's existing data into its local document.
function legacyDoc() {
  const now = Date.now();
  const seen = new Set();
  const playlists = store.get('playlists', []).map((p, i) => ({ key: playlistKey(p.url), name: p.name, url: p.url, at: now - i }))
    .filter((p) => !seen.has(p.key) && seen.add(p.key));
  return {
    ...emptyDoc(),
    playlists,
    favs: Object.fromEntries(store.get('favs', []).map((id) => [id, now])),
    contentFilter: { ...settings.contentFilter },
    last: store.get('last', null),
    updatedAt: now,
  };
}

// Resume points; declared before profiles so a profile update can merge into it at any time.
const progress = store.get('progress', {});
let account = null; // sign-in (js/account.js), set up below
const profiles = new Profiles({
  apiBase,
  migrate: legacyDoc,
  onList: () => account?.localChanged(),
  onDoc: (doc, reason) => applyDoc(doc, reason),
  onStatus: () => renderProfiles(),
  onLog: (kind, message, extra, options) => logEvent(kind, message, extra, options),
});
state.favs = new Set(Object.keys(profiles.doc.favs));
if (profiles.doc.contentFilter) settings.contentFilter = { ...FILTER_DEFAULTS, ...profiles.doc.contentFilter };

const setLast = (last) => {
  if (JSON.stringify(profiles.doc.last) !== JSON.stringify(last)) profiles.update((d) => { d.last = last; });
};

// Another device changed the profile, or the user switched profiles.
function applyDoc(doc, reason) {
  Object.assign(progress, mergeProgress(progress, doc.progress));
  store.set('progress', progress);
  state.favs = new Set(Object.keys(doc.favs));
  $('omdbKey').value = doc.omdbKey || '';
  $('tmdbKey').value = doc.tmdbKey || '';
  settings.contentFilter = { ...FILTER_DEFAULTS, ...(doc.contentFilter || {}) };
  saveSettings();
  syncFilterForm();
  renderSaved();
  const want = doc.last;
  const showing = state.source?.url ? playlistKey(state.source.url) : null;
  if (want?.url && playlistKey(want.url) !== showing && (reason === 'switch' || !state.channels.length)) {
    loadPlaylistUrl(want.url, want.name, { fresh: false });
  } else if (reason === 'switch' && !want?.url) {
    setChannels([], 'Profile', null);
    setStatus('Add a playlist in Settings → Playlists');
  } else {
    rebuildLibrary();
  }
}
// ---------- Resume points (films and episodes) ----------
// Kept on this device and synced through the profile (at most once a minute, and on pause).
// Episodes also update their show's entry ('xtream-series:<id>'), which says where to continue.
Object.assign(progress, mergeProgress(progress, profiles.doc.progress));
// Keyed by what's being watched, not where it's listed, so progress survives switching
// provider, server address or duplicate listing: title|year for films and shows, plus
// season and episode for episodes. Anything else (live, direct links) keeps its own id.
function progressKey(item) {
  const show = (name) => { const { title, year } = parseTitle(name || ''); return title ? `${title.toLowerCase()}|${year || ''}` : ''; };
  const kind = item.kind || kindOf(item);
  if (kind === 'episode' && item.seriesName && item.season != null) {
    const s = show(item.seriesName);
    if (s) return `s:${s}:S${item.season}E${item.episode}`;
  }
  if (kind === 'series') { const s = show(item.name); if (s) return `s:${s}`; }
  if (kind === 'movie') { const s = show(item.name); if (s) return `m:${s}`; }
  return item.id;
}
// (Falls back to the old per-listing entry for resume points saved before this change.)
const getProgress = (item) => { const p = progress[progressKey(item)] || progress[item.id]; return p?.gone ? null : p; }; // gone: taken off Continue watching
let progressSavedAt = 0;
let progressSyncedAt = 0;

function saveProgress(force = false) {
  const ch = state.current;
  const kind = ch && kindOf(ch);
  if (!ch || (kind !== 'movie' && kind !== 'episode' && kind !== 'series')) return;
  const d = video.duration;
  if (!Number.isFinite(d) || d < 120 || video.currentTime < 5) return;
  if (!force && performance.now() - progressSavedAt < 10000) return;
  progressSavedAt = performance.now();
  const at = Date.now();
  const key = progressKey(ch);
  progress[key] = { t: Math.floor(video.currentTime), d: Math.floor(d), at };
  // Movies keep enough to play again from Continue watching.
  // (src: the playlist it came from, so another playlist's Continue watching can tell it needs matching by title)
  const src = state.source?.url || '';
  if (kind === 'movie') progress[key].item = { id: ch.id, url: ch.url, name: ch.name, logo: ch.logo || '', kind: 'movie', year: ch.year || 0, tmdb: ch.tmdb || '', src };
  // The show's own entry: which episode to continue from, and the show to open.
  if (kind === 'episode' && ch.seriesName) {
    const show = { id: `xtream-series:${ch.seriesId}`, seriesId: ch.seriesId, name: ch.seriesName, logo: ch.seriesLogo || ch.logo || '', kind: 'series', src };
    progress[progressKey(show)] = { t: progress[key].t, d: progress[key].d, at, season: ch.season, episode: ch.episode, item: show };
  }
  if (force || at - progressSyncedAt > 60000) {
    progressSyncedAt = at;
    const snapshot = { ...progress };
    profiles.update((doc) => { doc.progress = mergeProgress(doc.progress, snapshot); });
  }
  const ids = Object.keys(progress);
  if (ids.length > 300) {
    ids.sort((a, b) => progress[a].at - progress[b].at);
    for (const id of ids.slice(0, ids.length - 300)) delete progress[id];
  }
  store.set('progress', progress);
}

// Takes a title off Continue watching (on every device: a newer "gone" entry wins the merge). Returns an undo.
function forgetProgress(item) {
  const keys = [progressKey(item), item.id].filter((k, i, a) => k && progress[k] && a.indexOf(k) === i);
  const before = Object.fromEntries(keys.map((k) => [k, progress[k]]));
  const at = Date.now();
  for (const k of keys) progress[k] = { ...progress[k], t: progress[k].d || 0, at, gone: true };
  const sync = () => {
    store.set('progress', progress);
    const snapshot = { ...progress };
    profiles.update((doc) => { doc.progress = mergeProgress(doc.progress, snapshot); });
  };
  sync();
  return () => { const now = Date.now(); for (const k of keys) progress[k] = { ...before[k], at: now }; sync(); };
}

// Where to pick a film up again: mid-way through only (not the first half minute or the credits).
function resumePoint(ch) {
  const p = getProgress(ch);
  return p && p.t > 30 && p.t < p.d - 60 ? p.t : 0;
}

// Shows one caption track: 'off', 'h<i>' (hls.js subtitle track) or 'n<i>' (a text track on the video, e.g. CEA-608)
function applyText(key) {
  const hls = player.hls;

  [...video.textTracks].forEach((t) => { if (t.kind === 'captions' || t.kind === 'subtitles') t.mode = 'disabled'; });
  if (key === 'off') { if (hls?.subtitleTracks?.length) hls.subtitleTrack = -1; return; }
  const i = +key.slice(1);
  if (key[0] === 'h' && hls) { hls.subtitleDisplay = true; hls.subtitleTrack = i; }
  else if (video.textTracks[i]) video.textTracks[i].mode = 'showing';
}

// Captions on: when a stream's caption tracks turn up (live CEA-608 arrives a few seconds in), switch one on by itself
const trackListeners = new Set();
let captionsTimer = 0;
function tracksChanged() {
  clearTimeout(captionsTimer);
  captionsTimer = setTimeout(() => {
    const pref = store.get('captions', { on: false });
    if (pref.on) {
      const hls = player.hls, h = hls?.subtitleTracks || [];
      const anyOn = (hls && hls.subtitleTrack >= 0) || [...video.textTracks].some((t) => (t.kind === 'captions' || t.kind === 'subtitles') && t.mode === 'showing');
      if (!anyOn) {
        const want = (l) => !pref.lang || !l || String(l).toLowerCase().startsWith(String(pref.lang).toLowerCase().slice(0, 2));
        let k = h.findIndex((t) => want(t.lang)), key = '';
        if (k >= 0) key = `h${k}`;
        else if (h.length) key = 'h0';
        else {
          const nat = [...video.textTracks];
          k = nat.findIndex((t) => t.kind === 'captions' && want(t.language));
          if (k < 0) k = nat.findIndex((t) => t.kind === 'captions' || t.kind === 'subtitles');
          if (k >= 0) key = `n${k}`;
        }
        if (key) applyText(key);
      }
    }
    for (const f of trackListeners) { try { f(); } catch { /* a listener's problem */ } }
  }, 250);
}

// ---------- Gallery (movies & series) ----------
const ratingListeners = new Set(); // the TV's poster tiles ask to hear about new ratings too
const ratings = new Ratings({
  fetcher: (u) => smartFetch(u),
  getKey: () => profiles.doc.omdbKey || '',
  onUpdate: (item) => { gallery.updated(item); for (const f of ratingListeners) f(item); },
});

// "More like this": TMDB's recommendations, kept to titles this provider has. TMDB allows
// browsers to call it directly, so no proxy is involved.
const similar = new Similar({ fetcher: (u, init) => fetch(u, init), getKey: () => profiles.doc.tmdbKey || '' });

// Age ratings and popularity come from the profile or device cache when available; only missing
// age ratings or stale popularity trigger another TMDB request.
const metaKey = (item) => {
  const { title, year } = parseTitle(item.name);
  return `${item.kind === 'series' ? 't' : 'm'}:${item.tmdb || `${title.toLowerCase()}|${year || ''}`}`;
};
let metaBatch = {}, metaTimer = 0;
// A second copy lives on this device only (browser storage, no size cap, one read per session): the profile keeps just
// the newest 6,000 titles, and thousands of per-title cache reads are slow. A rating that was found stays for 30 days;
// a title with none is asked again after a week.
let localMeta = {};
const localMetaReady = cacheGet('tmdb-meta-local').then((v) => { localMeta = v?.map || {}; }).catch(() => {});
let localMetaTimer = 0;
// Saved at most every few seconds while lookups run (not only once they stop: a TV app can be closed at any moment), and
// again whenever the page is hidden or closed
const flushLocalMeta = () => { clearTimeout(localMetaTimer); localMetaTimer = 0; cachePut('tmdb-meta-local', { map: localMeta }).catch(() => {}); };
const saveLocalMeta = () => { if (!localMetaTimer) localMetaTimer = setTimeout(flushLocalMeta, 3000); };
addEventListener('pagehide', () => { if (localMetaTimer) flushLocalMeta(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && localMetaTimer) flushLocalMeta(); });
const metaRecord = (item) => {
  const k = metaKey(item);
  return [profiles.doc.tmdbMeta?.[k], metaBatch[k], localMeta[k]]
    .filter((rec) => metaRecordFresh(rec))
    .sort((a, b) => b[2] - a[2])[0];
};
async function tmdbMeta(item, { refreshPopularity = false } = {}) {
  await localMetaReady;
  const key = metaKey(item);
  const have = metaRecord(item);
  if (have && (!refreshPopularity || metaPopularityFresh(have))) {
    if (!localMeta[key] || localMeta[key][2] < have[2]) { localMeta[key] = have; saveLocalMeta(); }
    return { cert: have[0], pop: have[1] };
  }
  const ref = await similar.tmdbId(item);
  const meta = ref ? await similar.meta(ref) : { cert: '', pop: 0 };
  const rec = [meta.cert, Math.round(meta.pop * 10) / 10, Date.now()];
  metaBatch[key] = rec;
  localMeta[key] = rec;
  saveLocalMeta();
  if (!metaTimer) metaTimer = setTimeout(() => { // not reset by each new result, so a long run still saves as it goes
    metaTimer = 0;
    const batch = metaBatch;
    metaBatch = {};
    profiles.update((d) => { d.tmdbMeta = capMeta({ ...d.tmdbMeta, ...batch }); });
  }, 8000);
  return meta;
}

// Title index of the provider's movies or series, to check recommendations against. With the
// Xtream API that means every category the content filter keeps, fetched once a day.
const catalogs = new Map(); // kind → { key, promise }
function catalogIndex(kind, onProgress) {
  const lib = state.xlib;
  const cats = lib ? vodCategories(kind).map((c) => c.id) : [];
  const key = lib ? `catalog:${playlistKey(state.source?.url || '')}:${kind}:${cats.join(',')}` : `m3u:${playlistKey(state.source?.url || '')}:${state.library.length}`;
  const have = catalogs.get(kind);
  if (have?.key === key) return have.promise;
  const promise = (async () => {
    if (!lib) return indexCatalog(state.library.filter((c) => kindOf(c) === kind));
    const cached = await cacheGet(key);
    if (cached && Date.now() - cached.at < 86400000) return indexCatalog(cached.items);
    const items = await lib.catalog(kind, cats, onProgress);
    cachePut(key, { at: Date.now(), items });
    return indexCatalog(items);
  })();
  promise.catch(() => catalogs.delete(kind));
  catalogs.set(kind, { key, promise });
  return promise;
}

// Without TMDB (no key, or none of its picks are here): titles from the same genre, else the same folder, best rated
// first, so a title page still has somewhere to go next.
function localLike(item, index, limit = 18) {
  const words = (g) => String(g || '').toLowerCase().split(/[,/&|]+/).map((w) => w.trim()).filter(Boolean);
  const mine = new Set(words(item.genre));
  const base = parseTitle(item.name).title.toLowerCase();
  const scored = [];
  for (const it of index.items) {
    if (it.id === item.id || parseTitle(it.name).title.toLowerCase() === base) continue;
    const shared = words(it.genre).filter((w) => mine.has(w)).length;
    const score = shared * 2 + (item.group && it.group === item.group ? 1 : 0);
    if (score) scored.push({ it, score });
  }
  return scored.sort((a, b) => b.score - a.score || (+b.it.rating || 0) - (+a.it.rating || 0) || (b.it.year || 0) - (a.it.year || 0))
    .slice(0, limit).map((x) => x.it);
}

async function moreLike(item, details, onProgress, { local = false } = {}) {
  if (local && !similar.enabled()) {
    const kind = kindOf(item) === 'series' ? 'series' : 'movie';
    const items = localLike({ ...item, genre: details.genre || item.genre }, await catalogIndex(kind, onProgress));
    return { items, note: items.length ? '' : 'Nothing similar found in your library yet.', local: true };
  }
  if (!similar.enabled()) return { items: [], note: 'Add a free TMDB key in Settings → Account & sync to see recommendations.' };
  const kind = kindOf(item) === 'series' ? 'series' : 'movie';
  const ref = await similar.tmdbId(item, { tmdb: details.tmdb || item.tmdb, imdbID: ratings.peek(item)?.imdbID });
  if (!ref) return { items: [], note: 'TMDB doesn’t know this title, so there are no recommendations.' };
  const [recs, index] = await Promise.all([similar.recommendations(ref), catalogIndex(kind, onProgress)]);
  const items = matchCatalog(recs, index, item.id);
  if (!items.length && local) {
    const near = localLike({ ...item, genre: details.genre || item.genre }, index);
    if (near.length) return { items: near, note: '', local: true };
  }
  return {
    items,
    note: items.length ? '' : recs.length ? `None of TMDB’s ${recs.length} recommendations are on your provider${state.xlib && settings.contentFilter.on ? ' (in the categories your content filter keeps)' : ''}.` : 'TMDB has no recommendations for this title yet.',
  };
}

async function forYou(kind, onProgress) {
  if (!similar.enabled()) return { items: [], note: 'Add a free TMDB key in Settings → Account & sync to get personalized picks.' };
  const index = await catalogIndex(kind, onProgress);
  const seeds = index.items.map((item) => {
    const watched = getProgress(item);
    const favorite = state.favs.has(item.id);
    return { item, watched, favorite };
  }).filter((seed) => seed.favorite || seed.watched)
    .sort((a, b) => Number(b.favorite) - Number(a.favorite) || (b.watched?.at || 0) - (a.watched?.at || 0))
    .slice(0, 3);
  if (!seeds.length) return { items: [], note: 'Favorite or watch a few titles to build recommendations for you.' };

  const lookups = await Promise.allSettled(seeds.map(async ({ item, favorite, watched }) => {
    const ref = await similar.tmdbId(item, { tmdb: item.tmdb, imdbID: ratings.peek(item)?.imdbID });
    if (!ref) return null;
    const recs = await similar.recommendations(ref);
    return { recs, weight: 1 + Number(favorite) + (watched ? 0.5 : 0) };
  }));
  const batches = lookups.filter((r) => r.status === 'fulfilled' && r.value).map((r) => r.value);
  const failures = lookups.filter((r) => r.status === 'rejected');
  if (!batches.length && failures.length) throw new Error(failures[0].reason?.message || 'TMDB requests failed');
  if (!batches.length) return { items: [], note: 'TMDB could not match your watched or favorite titles.' };

  const excluded = new Set(index.items.filter((item) => state.favs.has(item.id) || getProgress(item)).map((item) => item.id));
  const items = combineRecommendations(batches, index, excluded);
  const note = items.length
    ? failures.length ? 'Some recommendations could not be loaded; showing the available matches.' : ''
    : 'No new recommendations from your watched and favorite titles are in this provider’s catalog.';
  return { items, note };
}

// The hero banner on the TV's Movies and Shows tabs: this week's trending titles on TMDB that are among `items`
// (the titles the tab lists), at most ten, each with a backdrop and, where TMDB has one, the title's logo artwork.
// → [{ item, title, overview, year, vote, genres, backdrop, logo, rank }], or null without a TMDB key.
let trendIndex = { items: null, n: 0, index: null };
async function trendingFor(kind, items) {
  if (!similar.enabled()) return null;
  const type = kind === 'series' ? 'tv' : 'movie';
  const list = await similar.trending(type);
  if (trendIndex.items !== items || trendIndex.n !== items.length) trendIndex = { items, n: items.length, index: indexCatalog(items) };
  const hits = matchTrending(list.filter((t) => t.backdrop), trendIndex.index, 10);
  return Promise.all(hits.map(async ({ item, t }) => {
    const logo = await similar.logo({ type, id: t.id }).catch(() => '');
    return {
      item, title: t.title, overview: t.overview, year: t.year, vote: t.vote, genres: t.genres,
      rank: list.indexOf(t) + 1,
      backdrop: `${TMDB_IMG}w1280${t.backdrop}`,
      logo: logo ? `${TMDB_IMG}w500${logo}` : '',
    };
  }));
}

// Movies and Shows' "Trending" order: id → place in this week's TMDB trending list (60 titles), for the titles of
// `items` that are on it. Empty without a TMDB key.
async function trendingRanks(kind, items) {
  if (!similar.enabled()) return new Map();
  const list = await similar.trending(kind === 'series' ? 'tv' : 'movie');
  if (trendIndex.items !== items || trendIndex.n !== items.length) trendIndex = { items, n: items.length, index: indexCatalog(items) };
  return new Map(matchTrending(list, trendIndex.index, list.length).map(({ item }, i) => [item.id, i]));
}

// Playlists without the Xtream API: categories are the groups of that kind.
const galleryGroups = (kind) => [...new Set(state.library.filter((c) => kindOf(c) === kind).map((c) => c.group))]
  .sort((a, b) => a.localeCompare(b)).map((g) => ({ id: g, name: g }));

// The full movie/show list is kept in IndexedDB per playlist, so search has it at once after a restart.
// Older than 6 h, the saved copy still answers and a fresh one downloads quietly for next time.
const FULL_LIST_TTL = 6 * 3600 * 1000;
const fullListKey = (lib, kind) => state.source?.url && `vod-all:${kind}:${playlistKey(state.source.url)}`;
async function savedFullList(lib, kind) {
  const key = fullListKey(lib, kind);
  const saved = key && await cacheGet(key);
  if (!Array.isArray(saved?.items) || state.xlib !== lib) return null;
  lib.everything ??= {};
  lib.everything[kind] = saved.items;
  if (Date.now() - (saved.at || 0) > FULL_LIST_TTL) {
    const quiet = Object.create(Object.getPrototypeOf(lib), Object.getOwnPropertyDescriptors(lib)); // same login, own session copy
    quiet.everything = {};
    quiet.all(kind).then((fresh) => cachePut(key, { at: Date.now(), items: fresh })).catch(() => {});
  }
  return saved.items;
}
function saveFullList(lib, kind, items) {
  const key = fullListKey(lib, kind);
  if (key && items?.length) cachePut(key, { at: Date.now(), items });
}

// Every movie/series of a kind, for searching across categories. Honours the content filter.
async function allOfKind(kind, onProgress) {
  if (!state.xlib) return state.library.filter((c) => kindOf(c) === kind);
  const lib = state.xlib;
  const before = state.status;
  const started = performance.now();
  let items;
  let itemCount = 0;
  let failed = false;
  try {
    items = lib.everything?.[kind] || await savedFullList(lib, kind);
    if (!items) {
      if (!onProgress) showLoading('Loading the full list to search it…');
      items = await lib.all(kind, onProgress || ((p) => showLoading(`Loading the full list · ${mb(p.received)}`)));
      saveFullList(lib, kind, items);
    }
    const allowed = new Set(vodCategories(kind).map((c) => c.id));
    const filtered = items.filter((i) => allowed.has(i.catId));
    itemCount = filtered.length;
    return filtered;
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    if (!onProgress) { hideLoading(); setStatus(before); }
    logEvent('perf', 'VOD full-catalog load', {
      kind,
      durationMs: Math.round(performance.now() - started),
      itemCount,
      failed,
    }, { dedupe: false });
  }
}

const gallery = new GalleryView($('gallery'), {
  categories: (kind) => (state.xlib ? vodCategories(kind) : galleryGroups(kind)),
  loadCategory: async (kind, catId) => {
    const started = performance.now();
    let result = 'failed', cached = false, itemCount = 0;
    try {
      if (!state.xlib) {
        const items = state.library.filter((c) => kindOf(c) === kind && c.group === catId);
        result = 'loaded';
        itemCount = items.length;
        return items;
      }
      const lib = state.xlib;
      const have = lib.items[kind].get(catId);
      if (have) {
        result = 'cached';
        itemCount = have.length;
        cached = true;
        return have;
      }
      const before = state.status;
      try {
        showLoading(`Loading ${lib.catName(kind, catId)}…`);
        const items = await lib.category(kind, catId, (p) => showLoading(`Loading ${lib.catName(kind, catId)} · ${mb(p.received)}`));
        result = 'loaded';
        itemCount = items.length;
        return items;
      } finally { hideLoading(); setStatus(before); }
    } finally {
      logEvent('perf', 'VOD category load', {
        kind, result, cached, itemCount, durationMs: Math.round(performance.now() - started),
      }, { dedupe: false });
    }
  },
  searchAll: (kind, onProgress) => allOfKind(kind, onProgress),
  episodes: (series) => state.xlib.seriesEpisodes(series),
  // Seasons and episode count for a series card, cached a day. One API call each (not a
  // stream, so it doesn't use a connection), made only for cards that stay on screen.
  seriesCounts: async (series) => {
    if (!state.xlib) return null;
    const key = `series-counts:${playlistKey(state.source?.url || '')}:${series.seriesId}`;
    const cached = await cacheGet(key);
    if (cached && Date.now() - cached.at < 86400000) return cached.counts;
    const eps = await state.xlib.seriesEpisodes(series);
    const seasons = new Set(eps.map((e) => e.season)).size;
    const counts = { seasons, episodes: eps.length, described: eps.filter((e) => e.plot).length };
    cachePut(key, { at: Date.now(), counts });
    return counts;
  },
  movieInfo: (item) => (state.xlib ? state.xlib.movieInfo(item) : {}),
  moreLike,
  forYou,
  ratings,
  parseTitle,
  play: (item, startAt) => play(item, { startAt }),
  progress: getProgress,
  // Part-way films (or shows, for the Shows tab), newest first.
  continueList: (kind) => Object.values(progress)
    .filter((p) => p.item?.kind === kind && p.d && !p.gone && (kind === 'series' || p.t < p.d - 60))
    .sort((a, b) => b.at - a.at)
    .slice(0, 20)
    .map((p) => ({ item: p.item, p })),
  isFav: (id) => state.favs.has(id),
  toggleFav: (item) => toggleFav(item),
  external: (item) => offerExternal(item),
  get tmdbMeta() { return similar.enabled() ? tmdbMeta : null; },
  imageUrl: (url) => (proxy.available && /^https?:/.test(url) && !url.includes('/proxy?') ? proxied(url) : ''),
});

const galleryKind = () => (state.kind === 'movie' || state.kind === 'series') && (state.xlib || state.library.some((c) => kindOf(c) === state.kind));

const video = $('video');
// Phones and tablets without WebXR get the plain video player; the 3D theater (three.js,
// WebGL) isn't even downloaded there.
const flat = await preferFlat(settings.display);
document.body.classList.toggle('flat', flat);
document.body.classList.toggle('ios', device.ios);
// The now-playing bar wraps to two rows on phones; everything else sizes itself around it.
new ResizeObserver(([e]) => {
  document.documentElement.style.setProperty('--bar-h', `${Math.round(e.borderBoxSize?.[0]?.blockSize ?? e.target.offsetHeight)}px`);
}).observe($('bar'));
const TheaterModule = flat ? null : await import('./theater.js');
// nativeControls: no control bar of the flat player's own. iOS uses Apple's; Quest Browser's Tuner view draws its own
// (js/tv.js), and a second bar there would catch the click meant for the picture.
const theater = flat ? new FlatStage(video, { nativeControls: device.ios || device.headsetBrowser }) : new TheaterModule.Theater($('stage'), video);
const LAYOUT = { mono: 0, sbs: 1, tab: 2 }; // must match xr3d.js
const playWarnings = []; // what the player said about the stream being played (e.g. "the audio can't play in a browser")
const player = new StreamPlayer(video, {
  onStatus: (s, { loading = false, frac = null } = {}) => (loading ? showLoading(s, frac) : (hideLoading(), setStatus(s))),
  onWarn: (m) => { playWarnings.push(m); toast(m, true); },
  onProblem: (line) => {
    const c = classifyProblemLine(line);
    logEvent('player', line, { playlist: state.source?.name || null, channel: state.current?.name || null, engine: player.lastEngine || '', fault: c.fault, code: c.code });
  },
  onStall: (seconds) => {
    if (state.source) audit.recordStall(state.source, { channel: state.current?.name || '', seconds, engine: player.lastEngine || '' });
  },
  onNote: (m) => toast(m),
  onSlow: () => {
    const ch = state.current;
    if (ch && settings.vodPlayer === 'slow' && kindOf(ch) !== 'live') offerExternal(ch, 'This is downloading slower than it plays.');
  },
  // The log updates while playing (stalls, buffer, speed), not only after a failure.
  onLog: (report) => {
    clearTimeout(logTimer);
    logTimer = setTimeout(() => renderPlaybackLog(report), 300);
  },
  onError: (e, report, { refused = false, refusal = null, diagnosis = null, dropped = false } = {}) => {
    hideLoading();
    setStatus(e);
    toast(e, true);
    theater.setVideoActive(false);
    theater.setPlaceholder('Stream unavailable', state.current?.name || '');
    if (report) renderPlaybackLog(report, diagnosis);
    if (dropped && state.current) {
      const d = diagnosis || { fault: 'network', code: 'midstream-drop', summary: e };
      if (state.source) {
        audit.recordPlay(state.source, {
          channel: state.current.name, ok: false, dropped: true,
          engine: player.lastEngine || '', via: player.lastVia || '',
          fault: d.fault, code: d.code, summary: d.summary || e,
        });
      }
      logEvent('play', `✗ dropped ${state.current.name}`, {
        playlist: state.source?.name || null, engine: player.lastEngine || null,
        via: player.lastVia || null, fault: d.fault, code: d.code,
      }, { dedupe: false });
    }
    if (refused) explainRefusal(report, refusal);
    else if (state.current) offerExternal(state.current, e);
  },
});
// Caption tracks turning up (see tracksChanged)
video.textTracks.addEventListener?.('addtrack', tracksChanged);
video.addEventListener('loadedmetadata', tracksChanged);
setInterval(() => { if (player.hls?.subtitleTracks?.length && !player.hls._tunerSeen) { player.hls._tunerSeen = true; tracksChanged(); } }, 2000);

// ---------- Helpers ----------
let toastTimer;
function toast(msg, error = false) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.toggle('error', error);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3500);
}

// Progress bar + elapsed time for anything slow (playlist downloads, tuning a channel).
const loading = { active: false, start: 0, text: '', timer: 0 };

function showLoading(text, frac = null) {
  if (!loading.active) {
    loading.active = true;
    loading.start = performance.now();
    loading.timer = setInterval(renderLoading, 1000);
    $('progress').classList.remove('hidden');
  }
  loading.text = text;
  const bar = $('progress');
  bar.classList.toggle('indeterminate', frac == null);
  bar.firstElementChild.style.width = frac == null ? '' : `${Math.round(Math.min(1, frac) * 100)}%`;
  renderLoading();
}

function renderLoading() {
  const s = Math.floor((performance.now() - loading.start) / 1000);
  setStatus(s >= 2 ? `${loading.text} · ${s}s` : loading.text);
}

function hideLoading() {
  if (!loading.active) return;
  loading.active = false;
  clearInterval(loading.timer);
  $('progress').classList.add('hidden');
}

const mb = (n) => (n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`);

// The VR panel is a canvas texture: every redraw re-uploads ~3 MB to the GPU and causes a
// visible hitch in the headset. So it shows the status without the ticking parts (elapsed
// seconds, buffer level) and only redraws when that text actually changes.
const panelText = (s) => s.replace(/ · \d+s buffered/, '').replace(/ · \d+s$/, '');

function setStatus(s) {
  state.status = s;
  $('npStatus').textContent = s;
  const p = panelText(s);
  if (p !== state.panelStatus) {
    state.panelStatus = p;
    vrPanel?.draw();
  }
}

// ---------- Play in another app ----------
// Player apps fetch the stream themselves, from this device's own connection, so they need
// neither the proxy nor a browser-friendly format (MKV, DTS audio…).
function externalPlayers(url) {
  const e = encodeURIComponent(url);
  if (device.ios) {
    return [
      ['VLC', `vlc-x-callback://x-callback-url/stream?url=${e}`],
      ['Infuse', `infuse://x-callback-url/play?url=${e}`],
    ];
  }
  if (device.android) {
    return [
      ['Open with…', `intent:${url}#Intent;action=android.intent.action.VIEW;type=video/*;end`],
      ['VLC', `vlc://${url}`],
    ];
  }
  // Desktop: these apps register URL schemes when installed.
  return [
    ['IINA', `iina://weblink?url=${e}`],
    ['VLC', `vlc://${url}`],
    ['Infuse', `infuse://x-callback-url/play?url=${e}`],
  ];
}

function offerExternal(ch, why = '') {
  const kind = kindOf(ch);
  $('extWhy').textContent = `${why ? `${why} ` : ''}${kind === 'live' ? '' : 'Player apps handle every movie format.'}`.trim();
  const box = $('extButtons');
  box.innerHTML = '';
  for (const [label, href] of externalPlayers(ch.url)) {
    const a = document.createElement('a');
    a.className = 'btn';
    a.textContent = `Open in ${label}`.replace('Open in Open with…', 'Open with…');
    a.href = href;
    box.append(a);
  }
  const copy = document.createElement('button');
  copy.className = 'btn ghost';
  copy.textContent = 'Copy link';
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(ch.url); toast('Link copied. Paste it into your player app (it includes your login).'); }
    catch { prompt('Copy this link:', ch.url); }
  };
  box.append(copy);
  $('extSheet').classList.remove('hidden');
}
$('extClose').onclick = () => $('extSheet').classList.add('hidden');

// ---------- Playback log ----------
// Every failed attempt and stream probe, with Xtream passwords masked so it's safe to share.
const secrets = new Set();

function mask(text) {
  let out = text;
  for (const s of secrets) if (s.length >= 3) out = out.split(s).join('••••').split(encodeURIComponent(s)).join('••••');
  return out;
}

function renderPlaybackLog(report, diagnosis = player.lastDiagnosis) {
  const lines = [
    `Playlist: ${state.source?.name || '?'}`,
    `Channel: ${state.current?.name || '?'}`,
    ...(diagnosis ? [`Fault: ${FAULT_LABELS[diagnosis.fault] || diagnosis.fault} (${diagnosis.code})`] : []),
    `App: v${VERSION} · ${location.origin} · proxy ${proxy.available ? proxy.base : 'none'} (${settings.proxy})`,
    `Browser: ${navigator.userAgent}`,
    `Player: ${flat ? 'flat' : '3D theater'} · HLS engine ${settings.hlsEngine || 'auto'}`,
    '',
    ...report,
  ];
  $('playbackLog').textContent = mask(lines.join('\n'));
  $('playbackLogBox').classList.remove('hidden');
}

function auditContext() {
  return {
    version: VERSION,
    origin: location.origin,
    proxy: `${proxy.available ? proxy.base : 'none'} (${settings.proxy})`,
    engine: `${flat ? 'flat' : '3D theater'} · HLS ${settings.hlsEngine || 'auto'}`,
    ua: navigator.userAgent,
  };
}

function renderAuditLog() {
  const pre = $('auditLog');
  const box = $('auditLogBox');
  if (!pre || !box) return;
  const hasAny = audit.list().length > 0;
  box.classList.toggle('hidden', !hasAny);
  if (hasAny) pre.textContent = mask(audit.formatReport(auditContext()));
}
audit.onChange(renderAuditLog);

// After a refused stream: say only what the evidence supports. The provider's own words if it sent any, the
// account's state if it is an Xtream panel, and whether other streams were working (a status code alone does not
// tell a connection limit from a stream that is simply not in the plan).
async function explainRefusal(report, info) {
  const channel = state.current;
  const code = info?.status ? `HTTP ${info.status}` : 'a refusal';
  const said = info?.message ? ` It said: “${info.message.slice(0, 140)}”.` : '';
  const others = info?.othersWorked
    ? 'Other streams were playing a moment ago, so it is most likely this stream in particular: not in your plan, taken offline, or needing a different format.'
    : 'Nothing has played yet in this session, so the login, an IP lock, or a block on the proxy’s network are all possible.';
  let msg = `The provider refused this stream (${code}).${said} ${others}`;
  const xt = state.source?.url && parseXtream(state.source.url);
  if (xt) {
    try {
      const acct = await xtreamAccount(xt, proxyPlan(xt.server) === 'direct' ? undefined : proxied);
      if (state.current !== channel) return;
      const exp = acct.expires ? acct.expires.toLocaleDateString() : 'unknown';
      report.push(`ℹ account: status ${acct.status}, connections ${acct.active ?? '?'} of ${acct.max ?? '?'}, expires ${exp}`);
      if (!/^active$/i.test(acct.status)) {
        msg = `The provider says this account is “${acct.status}” (expires ${exp}), which is why streams are refused.`;
        audit.refineLatestFailure(state.source, channel?.name || '', { fault: 'provider', code: 'account-inactive', summary: msg });
      } else if (acct.max != null && acct.active >= acct.max) {
        msg = `Your account is using ${acct.active} of ${acct.max} allowed connection${acct.max === 1 ? '' : 's'}, so the provider refused this stream (${code}).${said} `
          + 'Close other players or wait a minute for the last stream to be released, then retry.';
        audit.refineLatestFailure(state.source, channel?.name || '', { fault: 'provider', code: 'account-limit', summary: `Connection limit reached (${acct.active} of ${acct.max} in use).` });
      } else {
        msg = `The provider refused this stream (${code}) although the account is active (${acct.active ?? '?'} of ${acct.max ?? '?'} connections in use).${said} ${others}`;
        // Through the hosted proxy the provider sees Cloudflare's servers, not your home. Many providers answer account
        // checks from anywhere but only stream to home connections (or lock an account to one internet provider).
        if (!info?.othersWorked && report.some((l) => /\(proxy\)/.test(l)) && !settings.proxyUrl && location.protocol === 'https:' && (!proxy.kind || proxy.kind === 'cloudflare')) {
          msg = `The provider refused this stream (${code}) even though the account has a free connection (${acct.active ?? '?'} of ${acct.max ?? '?'} in use).${said} `
            + 'It most likely won’t stream to Cloudflare’s servers, which this page has to go through. '
            + (device.headset ? 'Watch in the Tuner app on the Quest (it connects from your home), or ' : '')
            + 'run the home proxy on a computer at home (README: “Home proxy”) and enter it under Settings → Playback → Advanced.';
          audit.refineLatestFailure(state.source, channel?.name || '', { fault: 'proxy', code: 'provider-blocks-proxy', summary: `Provider refused hosted proxy (${code}) despite free connection.` });
        }
      }
    } catch (err) {
      report.push(`ℹ account check failed: ${err.message}`);
    }
  }
  if (state.current !== channel) return;
  renderPlaybackLog(report);
  setStatus(msg);
  toast(msg, true);
}

// ---------- Playlist health ----------
let healthQueue = Promise.resolve();
async function testPlaylist(url, onStep = () => {}) {
  const xt = parseXtream(url);
  const out = { results: [] };
  const plMeta = profiles.doc.playlists.find((p) => playlistKey(p.url) === playlistKey(url)) || { url, name: hostOf(xt?.server || url) };
  const recordSkip = (skipped, fault = 'provider', code = 'test-skipped') => {
    audit.recordLoad(plMeta, { ok: false, error: skipped, fault, code });
    return { ...out, skipped };
  };
  if (xt) {
    secrets.add(xt.password);
    try {
      const a = out.account = await xtreamAccount(xt, proxyPlan(xt.server) === 'direct' ? undefined : proxied);
      if (!/^active$/i.test(a.status)) return recordSkip(`account ${a.status}`, 'provider', 'account-inactive');
      if (a.expires && a.expires < Date.now()) return recordSkip('account expired', 'provider', 'account-expired');
    } catch (err) {
      if (/HTTP 40[13]/.test(err.message)) return recordSkip(`login refused (${err.message})`, 'provider', 'playlist-auth');
    }
  }
  // What is playing from this playlist right now is the best test there is, and testing beside it would use a second stream.
  const showing = state.source?.url && playlistKey(state.source.url) === playlistKey(url);
  if (showing && state.current && kindOf(state.current) === 'live' && !video.paused && video.readyState >= 2) {
    return { ...out, results: [{ channel: state.current.name, ok: true, playing: true, ms: 0 }] };
  }
  if (xt && out.account?.max != null && out.account.active >= out.account.max) return recordSkip('every stream in use', 'provider', 'account-limit');
  let channels = showing && state.channels.length ? state.channels : (await cacheGet(playlistKey(url)).catch(() => null))?.channels;
  if (!channels?.length) {
    onStep('Downloading its channel list…');
    try { channels = await downloadForTest(url, xt); } catch (err) {
      const diag = classifyPlaylistLoad(err);
      return recordSkip(`couldn’t download the channel list (${err.message})`, diag.fault, diag.code);
    }
    if (!channels?.length) return recordSkip('the playlist has no channels', 'provider', 'playlist-empty');
  }
  onStep('Testing a channel…');
  const picks = bellwethers(channels, 2);
  for (const ch of picks) {
    const r = await probeChannel(streamCandidates(ch, url, { dupes: false }), { timeout: 7000 });
    const chName = cleanName(ch.name, ch.group);
    out.results.push({ channel: chName, ...r });
    if (r.ok) {
      audit.recordPlay(plMeta, { channel: chName, ok: true, durationMs: r.ms, via: r.via || '' });
      break;
    }
    const diag = classifyPlayback({
      probes: [{
        status: r.status || 0,
        upstream: r.status ? String(r.status) : '',
        proxyError: r.proxyError || '',
        error: r.why === 'timeout' ? 'no data within 7s' : r.blocked ? 'request blocked or failed' : '',
        content: r.why === 'no video' ? { kind: 'empty' }
          : r.why === 'a web page, not video' ? { kind: 'HTML page (not video)', message: '' }
            : r.why === 'not a stream' || r.why === 'empty stream list' ? { kind: 'text (not video)', message: r.why }
              : null,
      }],
    });
    audit.recordPlay(plMeta, { channel: chName, ok: false, via: r.via || '', fault: diag.fault, code: diag.code, summary: `Test: ${r.why}` });
    if (r.why === 'timeout') break; // a stalled provider would only stall again
  }
  logEvent('health', `${out.results.some((r) => r.ok) ? '✓' : '✗'} ${hostOf(xt?.server || url)}`, {
    playlist: plMeta.name,
    tried: out.results.map((r) => `${r.channel}: ${r.ok ? 'plays' : r.why} (${r.via}, ${r.ms} ms)`),
    connections: out.account ? `${out.account.active ?? '?'} of ${out.account.max ?? '?'}` : null,
  }, { dedupe: false });
  return out;
}

// A playlist that was never opened: its live channels, downloaded in the background without touching what is showing,
// and saved like an ordinary load so opening it later is instant.
async function downloadForTest(url, xt) {
  const key = playlistKey(url);
  const name = profiles.doc.playlists.find((p) => playlistKey(p.url) === key)?.name || hostOf(xt?.server || url);
  if (xt) {
    const lib = new XtreamLibrary(xt, fetchJsonSmart);
    let ok = false;
    try { await lib.init({ prefetchLive: true }); ok = true; } catch (err) { if (err.status === 401 || /refused the login/.test(err.message)) throw err; }
    if (ok) {
      const channels = await lib.live(null);
      annotate(channels);
      cachePut(key, { url, name, savedAt: Date.now(), channels, xtream: { cats: lib.cats, streamBase: lib.streamBase, liveLoaded: 'all' } });
      return channels;
    }
    // No usable player_api: the classic get.php playlist, as loading does
  }
  const plan = proxyPlan(url);
  let channels;
  if (plan === 'proxy-first') channels = await fetchPlaylist(url, { proxify: proxied });
  else {
    try { channels = await fetchPlaylist(url); } catch (err) {
      if (!err.blocked || plan !== 'proxy-fallback') throw err;
      channels = await fetchPlaylist(url, { proxify: proxied });
      markBlocked(url);
    }
  }
  annotate(channels);
  cachePut(key, { url, name, savedAt: Date.now(), channels, tvgUrl: channels.tvgUrl });
  return channels;
}

// ---------- CORS proxy ----------
// server.js (same origin) or a remote proxy (server.js elsewhere, proxy/worker.js on
// Cloudflare) exposes <base>?url=…. When one is reachable, sources the
// browser can't reach directly (no CORS headers, or http:// on an https:// page) go through it.
const proxy = { available: false, kind: '', base: 'proxy', blockedHosts: new Set(store.get('blockedHosts', [])) };

// A configured proxy URL wins; otherwise use the Android TV app's built-in proxy if present,
// or look for server.js / Worker on this origin.
function localTvProxyBase() {
  const fromBridge = (window.TunerLocalProxy?.baseUrl?.() || '').trim().replace(/\/+$/, '');
  if (fromBridge) return fromBridge;
  const port = navigator.userAgent.match(/\bTunerProxy\/(\d+)\b/)?.[1];
  return port ? `http://127.0.0.1:${port}` : '';
}

function proxyBase() {
  const u = (settings.proxyUrl || '').trim().replace(/\/+$/, '');
  if (u) return /\/proxy$/.test(u) ? u : `${u}/proxy`;
  const local = localTvProxyBase();
  if (local) return `${local}/proxy`;
  return 'proxy';
}

async function detectProxy() {
  proxy.base = proxyBase();
  const probeHealth = async (base) => {
    const r = await fetch(`${base}/health`, { cache: 'no-store' });
    const ok = r.ok && (await r.text()) === 'ok';
    return { ok, kind: ok ? (r.headers.get('x-proxy-kind') || '') : '' };
  };
  try {
    const res = await probeHealth(proxy.base);
    proxy.available = res.ok;
    proxy.kind = res.kind;
  } catch { proxy.available = false; proxy.kind = ''; }
  // If loopback 127.0.0.1 was blocked (e.g. Chrome Local Network Access), fall back to same-origin
  // /proxy where Android TV WebViewClient.shouldInterceptRequest handles it on the home IP.
  if (!proxy.available && !settings.proxyUrl && proxy.base !== 'proxy') {
    try {
      const res = await probeHealth('proxy');
      if (res.ok) {
        proxy.base = 'proxy';
        proxy.available = true;
        proxy.kind = res.kind;
      }
    } catch { /* stay unavailable */ }
  }
  setMpegtsWorker(proxy.kind !== 'android-tv-intercept');
  logEvent('proxy', proxy.available ? `${proxy.kind || 'unknown'} (${proxy.base})` : `unavailable (${proxy.base})`);
  renderProxyStatus();
}

const hostOf = (u) => { try { return new URL(u, location.href).host; } catch { return ''; } };
const isCrossOrigin = (u) => { try { return new URL(u, location.href).origin !== location.origin; } catch { return false; } };
const isMixed = (u) => location.protocol === 'https:' && /^http:/i.test(u);
const isHls = (u) => /\.m3u8(\?|$)/i.test(u);
// Absolute, because mpegts.js fetches from a Web Worker where relative URLs don't resolve.
const proxied = (u) => new URL(`${proxy.base}?url=${encodeURIComponent(u)}`, location.href).href;

// 'direct' | 'proxy-first' | 'proxy-fallback'
function proxyPlan(url) {
  if (!proxy.available || settings.proxy === 'off' || !isCrossOrigin(url)) return 'direct';
  if (settings.proxy === 'always' || isMixed(url) || proxy.blockedHosts.has(hostOf(url))) return 'proxy-first';
  return 'proxy-fallback';
}

function markBlocked(url) {
  proxy.blockedHosts.add(hostOf(url));
  store.set('blockedHosts', [...proxy.blockedHosts].slice(-50));
}

// Every way to reach a channel, in the order worth trying.
// MKV plays through the in-app remuxer wherever Media Source Extensions exist, so there's no
// need to guess at an HLS version of the film first.
const canRemux = (url) => /\.mkv(\?|$)/i.test(url) && !!(window.ManagedMediaSource || window.MediaSource);

function streamCandidates(ch, sourceUrl = state.source?.url, { dupes = true } = {}) {
  // Xtream live channels also have .m3u8 and .ts addresses; which goes first is decided below.
  const xt = sourceUrl && parseXtream(sourceUrl);
  const kind = kindOf(ch);
  // Movies/episodes: some panels also serve an HLS version, which every browser can play.
  const own = ch.alts || (xt && kind === 'live' ? xtreamAlternates(ch.url, xt)
    : xt && (kind === 'movie' || kind === 'episode') && !canRemux(ch.url) ? [ch.url.replace(/\.\w+$/, '.m3u8')].filter((u) => u !== ch.url) : []);
  // Copies of the same station that were merged into this one (other folders, other qualities): last resorts.
  const dupeUrls = dupes ? (ch.dupes || []).map((d) => d.url).filter((u) => u !== ch.url) : [];
  // Live: the plain stream first wherever mpegts.js can play it (Chrome, the TV, Quest Browser). It shows a picture as
  // soon as the first bytes arrive, where HLS waits for a whole segment, and some panels' .m3u8 never answers through
  // the proxy: the playback log had first pictures taking 42 s on the TV (15 s waiting on the .m3u8 with hls.js, 15 s
  // more with the built-in player) against 1 to 3 s for the plain stream. HLS stays first where mpegts.js can't run
  // (iPhone, iPad). Whatever works is remembered per provider (js/stream.js), so this only decides the first try.
  const tsFirst = kind === 'live' && settings.hlsEngine !== 'hlsjs' && !!window.mpegts?.getFeatureList?.().mseLivePlayback;
  const urls = [...[ch.url, ...own].sort((a, b) => (tsFirst ? isHls(a) - isHls(b) : isHls(b) - isHls(a))), ...dupeUrls];
  const direct = urls.filter((u) => !isMixed(u)).map((u) => ({ src: u, hint: u }));
  const via = urls.map((u) => ({ src: proxied(u), hint: u, label: 'proxy' }));
  switch (proxyPlan(ch.url)) {
    case 'proxy-first': return via;
    case 'proxy-fallback': return [...direct, ...via];
    default: return direct;
  }
}

function renderProxyStatus() {
  const el = $('proxyStatus');
  if (!el) return;
  const remote = !!settings.proxyUrl;
  const oldTvApk = proxy.available && proxy.kind === 'cloudflare' && /TunerTV/.test(navigator.userAgent) && !/\bTunerProxy\/\d+\b/.test(navigator.userAgent);
  el.textContent = proxy.available
    ? !remote && proxy.kind.startsWith('android-tv')
      ? 'Proxy online (built into this TV app): streams connect directly from your home network.'
      : `Proxy online${remote ? ` at ${new URL(proxy.base, location.href).host}` : ''}: sources that block browsers get routed through it.${oldTvApk ? ' Using Cloudflare fallback — install the latest TV APK from iptv.jodeit.workers.dev/tuner-tv.apk for the built-in local proxy.' : ''}`
    : remote
      ? 'Can’t reach that proxy. Check the URL, and that it uses https:// if this page does.'
      : 'No proxy. Run “node server.js”, or enter the URL of your own proxy above, to play IPTV servers that block browsers (most Xtream panels).';
  el.classList.toggle('ok', proxy.available);
  for (const b of $('proxySeg').children) {
    b.classList.toggle('active', b.dataset.proxy === settings.proxy);
    b.disabled = !proxy.available;
  }
}

// ---------- Playlists ----------
// Expiry, status and device limit from the Xtream panel; hidden for other sources.
let accountSeq = 0;
const accountCache = new Map(); // playlist url → { at, p } for the Tuner view's playlist list
async function showAccount(source = state.source, { quiet = false } = {}) {
  const el = $('accountInfo');
  const xt = source?.url && parseXtream(source.url);
  if (!xt) { el.classList.add('hidden'); return; }
  if (!quiet) el.classList.add('hidden');
  const seq = ++accountSeq;
  $('accountRefresh').classList.add('spin');
  try {
    const a = await xtreamAccount(xt, proxyPlan(xt.server) === 'direct' ? undefined : proxied);
    if (seq !== accountSeq || state.source !== source) return;
    const days = a.expires ? Math.ceil((a.expires - Date.now()) / 864e5) : null;
    const over = a.active != null && a.max != null && a.active > a.max;
    const conns = a.max != null
      ? `${a.active ?? '?'} of ${a.max} connection${a.max === 1 ? '' : 's'} open${over ? ' (over the limit)' : ''}`
      : `${a.active ?? '?'} connection${a.active === 1 ? '' : 's'} open`;
    $('accountText').textContent = `Account ${a.status} · expires ${a.expires ? `${a.expires.toLocaleDateString()} (${days} d)` : 'never'} · ${conns}`
      + ` · checked ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    el.classList.toggle('warn', !/^active$/i.test(a.status) || (days != null && days <= 7) || over);
    el.classList.remove('hidden');
  } catch { if (seq === accountSeq && !quiet) el.classList.add('hidden'); /* no account API on this panel */ } finally {
    if (seq === accountSeq) $('accountRefresh').classList.remove('spin');
  }
}
$('accountRefresh').onclick = () => showAccount(state.source, { quiet: true });
// The provider's count follows playback, so re-read it shortly after a stream starts (it can
// take a few seconds to register) and when you come back to the tab.
let accountTimer = 0;
video.addEventListener('playing', () => { clearTimeout(accountTimer); accountTimer = setTimeout(() => showAccount(state.source, { quiet: true }), 6000); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) showAccount(state.source, { quiet: true }); });

// keepView: a background refresh of the same playlist, so the open group stays (rebuildGroups drops it if it's gone)
function setChannels(channels, label, source = null, tid = 0, { keepView = false } = {}) {
  const t0 = performance.now();
  libraryRevision++;
  annotate(channels); // once per playlist; the result is saved with the cached copy
  state.source = source;
  guide.setSource({ xtream: source?.url ? parseXtream(source.url) : null, tvgUrl: source?.tvgUrl || channels.tvgUrl || null });
  guide.setChannels(channels);
  // With a guide, Live is the guide; the channel list stays in the drawer only for playlists without one.
  $('channelsTab').classList.toggle('hidden', guide.available());
  $('refreshList').classList.toggle('hidden', !source?.url);
  state.channels = channels;
  if (!keepView) state.group = '';
  rebuildLibrary();
  // Started before the list came in (a resume at start-up): adopt the list's copy of the channel, so the guide, the
  // channel list and the favourites recognise what's playing
  if (state.current && kindOf(state.current) === 'live') { const same = channels.find((c) => c.id === state.current.id); if (same && same !== state.current) { state.current = same; markPlaying(); } }
  showAccount(source);
  resumeAfterReload();
  if (tid) trace.step(tid, 'list built', { channels: channels.length, shown: state.library.length, buildMs: Math.round(performance.now() - t0), vod: !!state.xlib });
  dispatchEvent(new CustomEvent('tuner-playlist-loaded', { detail: { name: label, url: source?.url || '' } })); // the Tuner view's Settings follows it
}

// ---------- Back where you left off ----------
// What is playing is kept in sessionStorage (this tab) and localStorage (this browser or TV). When the page is
// reloaded, or the app or site is opened again, the first playlist that loads starts it again, like a cable box: a film
// or an episode from where it got to, a channel live. Settings can turn the reopening off (tuner.resumeLast = '0');
// a reload always resumes.
const NOW_PLAYING = 'tuner.nowPlaying';
const resumeOnOpen = () => { try { return localStorage.getItem('tuner.resumeLast') !== '0'; } catch { return true; } };
let reloadResume = (() => {
  try {
    if (performance.getEntriesByType('navigation')[0]?.type === 'reload') return JSON.parse(sessionStorage.getItem(NOW_PLAYING) || 'null');
    return resumeOnOpen() ? JSON.parse(localStorage.getItem(NOW_PLAYING) || 'null') : null;
  } catch { return null; }
})();
function rememberNowPlaying(ch) {
  const v = JSON.stringify({ source: state.source?.url || null, ch });
  try { sessionStorage.setItem(NOW_PLAYING, v); } catch { /* full or blocked */ }
  try { localStorage.setItem(NOW_PLAYING, v); } catch { /* full or blocked */ }
}
function resumeAfterReload() {
  if (!state.channels.length || state.current) return;
  const saved = reloadResume;
  if (!saved?.ch) return;
  reloadResume = null; // once, with the first playlist that loads
  if ((state.source?.url || null) !== saved.source) return; // another playlist: that channel isn't in it
  // The playlist's own copy when it has the channel (so the list and the guide mark it as playing), else the saved one:
  // films, episodes and Xtream channels in categories not loaded yet aren't in the list
  const ch = state.channels.find((c) => c.id === saved.ch.id) || saved.ch;
  setTimeout(() => { if (!state.current) play(ch); }, 0); // after the playlist's own start-up messages
}

const ago = (t) => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

// fresh=false opens the saved copy when there is one (app start, saved-list clicks);
// fresh=true always downloads (Load button, ↻ refresh).
// If the page reloads mid-load (iPad Safari does that when a tab runs out of memory), the
// marker survives and the next start doesn't retry automatically: no reload loop.
// A second request for a playlist that is already loading joins that load instead of starting another (two at once
// doubled the wait, and the second could fail half-way when the first replaced the Xtream library under it).
const loadsInFlight = new Map(); // playlist key → promise
function loadPlaylistUrl(url, name, opts = {}) {
  const k = playlistKey(url);
  if (loadsInFlight.has(k)) return loadsInFlight.get(k);
  const p = loadPlaylistTimed(url, name, opts).finally(() => loadsInFlight.delete(k));
  loadsInFlight.set(k, p);
  return p;
}

// After a saved copy is on screen, download the playlist again without the loading screen and swap the new list in
// if the same playlist is still showing. A failure is only logged: the saved copy stays.
const SAVED_COPY_REFRESH = 6 * 3600 * 1000;
const refreshing = new Set();
function refreshInBackground(url, name) {
  const k = playlistKey(url);
  if (refreshing.has(k)) return;
  refreshing.add(k);
  const tid = trace.start(`${name || hostOf(url) || 'playlist'} (background)`, { fresh: true, xtream: !!parseXtream(url) });
  loadPlaylistInner(url, name, { fresh: true, quiet: true, tid })
    .then(() => trace.end(tid, 'done', { channels: state.library.length }), (err) => trace.end(tid, 'threw', { error: err?.message }))
    .finally(() => refreshing.delete(k));
}
const savedCopyNote = (savedAt, updating) => (updating ? `Saved copy from ${ago(savedAt)} · updating…` : `Saved copy from ${ago(savedAt)} · ↻ to update`);

async function loadPlaylistTimed(url, name, opts = {}) {
  const started = performance.now();
  store.set('loadingSince', { url, name, at: Date.now() });
  const tid = trace.start(name || hostOf(url) || 'playlist', { fresh: opts.fresh !== false, xtream: !!parseXtream(url), showing: state.source?.name || null, channelsNow: state.library.length });
  try { await loadPlaylistInner(url, name, { ...opts, tid }); trace.end(tid, 'done', { showing: state.source?.name || null, channels: state.library.length, status: state.status }); }
  catch (err) { trace.end(tid, 'threw', { error: err?.message }); throw err; }
  finally {
    store.set('loadingSince', null);
    logEvent('perf', 'Playlist load attempt', {
      durationMs: Math.round(performance.now() - started),
      fresh: opts.fresh !== false,
      channelsCurrentlyLoaded: state.library.length,
    }, { dedupe: false });
  }
}

// quiet: a background refresh (no loading screen, no error toast; applied only while this playlist is still showing).
// revalidate: show the saved copy straight away, whatever its age, and refresh it in the background.
let playlistLoadSeq = 0;
async function loadPlaylistInner(url, name, { fresh = true, quiet = false, revalidate = false, tid } = {}) {
  const seq = quiet ? playlistLoadSeq : ++playlistLoadSeq;
  const stale = () => !quiet && seq !== playlistLoadSeq;
  const xt = parseXtream(url);
  if (xt) {
    secrets.add(xt.password);
    name = name || `Xtream · ${xt.username}@${hostOf(xt.server)}`;
    $('xtServer').value = xt.server;
    $('xtUser').value = xt.username;
    $('xtPass').value = xt.password;
  }
  name = name || hostOf(url) || 'Playlist';
  const key = playlistKey(url);
  if (xt && await loadXtream(url, name, xt, key, { fresh, quiet, revalidate, seq }, tid)) return;
  if (stale()) return;
  if (xt) trace.step(tid, 'xtream API unusable: using get.php');
  if (!quiet) state.xlib = null;
  if (!fresh) {
    const cached = await cacheGet(key);
    if (stale()) return;
    if (cached?.channels?.length) {
      // An old copy (or one picked in Settings) shows at once and is brought up to date in the background, instead of
      // making you wait for the whole download.
      const update = revalidate || Date.now() - cached.savedAt > (isTV ? TV_MAX_COPY_AGE : SAVED_COPY_REFRESH);
      trace.step(tid, 'saved copy', { channels: cached.channels.length, ageMin: Math.round((Date.now() - cached.savedAt) / 60000), update });
      setChannels(cached.channels, name, { url, name, savedAt: cached.savedAt, tvgUrl: cached.tvgUrl });
      setLast({ url, name });
      rememberPlaylist(name, url, revalidate);
      setStatus(savedCopyNote(cached.savedAt, update));
      if (update) refreshInBackground(url, name);
      return;
    }
  }
  const ui = quietUi(quiet);
  const statusBefore = loading.active ? '' : state.status;
  ui.showLoading(`Connecting to ${name}…`);
  const plan = proxyPlan(url);
  const onProgress = ({ received = 0, total = 0, rate = 0, channels: channelsSoFar = 0 }) => {
    const size = total ? `${mb(received)} of ${mb(total)}` : mb(received);
    ui.showLoading(`Downloading playlist · ${size}${rate ? ` · ${mb(rate)}/s` : ''}${channelsSoFar ? ` · ${channelsSoFar.toLocaleString()} channels` : ''}`, total ? received / total : null);
  };
  const viaProxy = { proxify: proxied, onProgress };
  trace.step(tid, 'download', { plan });
  try {
    const fetchUrl = xt ? url.replace(/([^:]\/)\/+(?=(?:get|player_api)\.php)/i, '$1') : url;
    let channels;
    if (plan === 'proxy-first') {
      channels = await fetchPlaylist(fetchUrl, viaProxy);
    } else {
      try {
        channels = await fetchPlaylist(fetchUrl, { onProgress });
      } catch (err) {
        if (!err.blocked || plan !== 'proxy-fallback') throw err;
        ui.showLoading('Direct access blocked, retrying through the proxy…');
        channels = await fetchPlaylist(fetchUrl, viaProxy);
        markBlocked(fetchUrl);
      }
    }
    // Streams almost always live on the same blocked host as their playlist.
    if (plan !== 'direct' && proxy.blockedHosts.has(hostOf(url))) {
      for (const h of new Set(channels.map((c) => hostOf(c.url)))) proxy.blockedHosts.add(h);
      store.set('blockedHosts', [...proxy.blockedHosts].slice(-50));
    }
    trace.step(tid, 'downloaded', { channels: channels.length, viaProxy: proxy.blockedHosts.has(hostOf(url)) });
    const savedAt = Date.now();
    audit.recordLoad({ url, name }, { ok: true, channels: channels.length });
    cachePut(key, { url, name, savedAt, channels, tvgUrl: channels.tvgUrl });
    if (stale()) return;
    if (quiet) { applyRefreshed(channels, name, { url, name, savedAt, tvgUrl: channels.tvgUrl }, tid); return; }
    setChannels(channels, name, { url, name, savedAt, tvgUrl: channels.tvgUrl }, tid);
    setLast({ url, name });
    rememberPlaylist(name, url, fresh);
    hideLoading();
    setStatus(state.current && statusBefore && !/^Couldn’t|^Error/i.test(statusBefore) ? statusBefore : `${channels.length.toLocaleString()} channels loaded`);
  } catch (err) {
    if (stale()) return;
    ui.hideLoading();
    const diag = classifyPlaylistLoad(err);
    audit.recordLoad({ url, name }, { ok: false, error: err.message, fault: diag.fault, code: diag.code });
    logEvent('playlist', `✗ load failed ${name}`, { playlist: name, fault: diag.fault, code: diag.code, status: err.status || null, error: err.message }, { dedupe: false });
    trace.step(tid, 'failed', { error: err.message, status: err.status, fault: diag.fault, code: diag.code });
    if (quiet) { if (state.source?.url === url && /updating…$/.test(state.status)) setStatus(savedCopyNote(state.source.savedAt, false)); return; }
    const msg = `Couldn’t load playlist (${FAULT_LABELS[diag.fault]}): ${err.message}`;
    setStatus(msg);
    toast(msg, true);
  }
}

const quietUi = (quiet) => (quiet ? { showLoading() {}, hideLoading() {} } : { showLoading, hideLoading });

// A background refresh finished: swap the new list in if the same playlist is still showing and something changed.
// The open group, the playing channel and the place in the list stay where they are.
function applyRefreshed(channels, name, source, tid) {
  if (state.source?.url !== source.url) { trace.step(tid, 'moved on: not applied'); return false; }
  const same = state.channels.length === channels.length && state.channels.every((c, i) => c.id === channels[i].id && c.name === channels[i].name);
  if (same) {
    state.source = { ...state.source, savedAt: source.savedAt };
    trace.step(tid, 'no change');
  } else {
    setChannels(channels, name, source, tid, { keepView: true });
  }
  if (/updating…$/.test(state.status)) setStatus(`Up to date · ${channels.length.toLocaleString()} channels`);
  return true;
}

// ---------- Xtream API ----------
// Returns true when handled (loaded, or failed with a message); false to fall back to get.php.
async function loadXtream(url, name, xt, key, { fresh, quiet, revalidate, seq }, tid) {
  const stale = () => !quiet && seq !== playlistLoadSeq;
  const lib = new XtreamLibrary(xt, fetchJsonSmart);
  if (!fresh) {
    const cached = await cacheGet(key);
    if (stale()) return true;
    if (cached?.xtream && cached.channels) {
      const update = revalidate || Date.now() - cached.savedAt > (isTV ? TV_MAX_COPY_AGE : SAVED_COPY_REFRESH);
      Object.assign(lib, {
        cats: cached.xtream.cats,
        streamBase: cached.xtream.streamBase,
        liveLoaded: cached.xtream.liveLoaded === 'all' ? 'all' : new Set(cached.xtream.liveLoaded || []),
      });
      state.xlib = lib;
      trace.step(tid, 'saved copy', { channels: cached.channels.length, ageMin: Math.round((Date.now() - cached.savedAt) / 60000), update });
      setChannels(cached.channels, name, { url, name, savedAt: cached.savedAt }, tid);
      setLast({ url, name });
      rememberPlaylist(name, url, revalidate);
      setStatus(savedCopyNote(cached.savedAt, update));
      if (update) refreshInBackground(url, name);
      else ensureLiveCoverage();
      return true;
    }
  }
  const ui = quietUi(quiet);
  const statusBefore = loading.active ? '' : state.status;
  ui.showLoading(`Connecting to ${name}…`);
  trace.step(tid, 'xtream login');
  // With no content filter every live channel is wanted, so that download (the slow part) starts alongside the
  // categories instead of after them.
  try {
    await lib.init({ prefetchLive: !settings.contentFilter.on });
    if (stale()) return true;
    trace.step(tid, 'xtream categories', { live: lib.cats.live.length, movie: lib.cats.movie.length, series: lib.cats.series.length });
  } catch (err) {
    if (stale()) return true;
    trace.step(tid, 'xtream login failed', { error: err.message, status: err.status });
    if (quiet) { ui.hideLoading(); return true; } // keep the saved copy
    if (err.accountStatus || /refused the login/.test(err.message) || err.status === 401) {
      hideLoading();
      const diag = classifyPlaylistLoad(err);
      const detail = err.status === 401 ? 'The Xtream server refused the login. Check the username and password.' : err.message;
      const msg = `Couldn’t load playlist (${FAULT_LABELS[diag.fault]}): ${detail}`;
      audit.recordLoad({ url, name }, { ok: false, error: err.status === 401 ? 'Xtream server refused login (HTTP 401)' : err.message, fault: diag.fault, code: diag.code });
      logEvent('playlist', `✗ ${err.accountStatus ? `account ${err.accountStatus}` : 'login refused'} ${name}`, { playlist: name, fault: diag.fault, code: diag.code, status: err.status || (err.accountStatus ? 200 : 401) }, { dedupe: false });
      setStatus(msg);
      toast(msg, true);
      return true;
    }
    return false; // no usable player_api: use the classic playlist
  }
  // An API that answers but lists nothing is broken or locked down; the playlist may still work.
  if (!lib.cats.live.length && !lib.cats.movie.length && !lib.cats.series.length) return false;
  try {
    if (!quiet) state.xlib = lib;
    const cats = liveCategoriesWanted(lib);
    ui.showLoading(cats ? `Loading live channels · 0 of ${cats.length} categories` : 'Downloading live channels…', cats ? 0 : null);
    const channels = await lib.live(cats, (p) => (p.phase === 'categories'
      ? ui.showLoading(`Loading live channels · ${p.done} of ${p.total} categories`, p.done / p.total)
      : ui.showLoading(`Downloading live channels · ${mb(p.received)}`, null)));
    if (stale()) return true;
    trace.step(tid, 'xtream live channels', { channels: channels.length, categories: cats ? cats.length : 'all' });
    const savedAt = Date.now();
    audit.recordLoad({ url, name }, { ok: true, channels: channels.length });
    if (quiet) {
      if (state.source?.url !== url) { trace.step(tid, 'moved on: not applied'); return true; }
      // Keep the films and series already opened from the old library; take the new live list and categories.
      if (state.xlib) Object.assign(state.xlib, { cats: lib.cats, streamBase: lib.streamBase, liveLoaded: lib.liveLoaded, account: lib.account });
      else state.xlib = lib;
      applyRefreshed(channels, name, { url, name, savedAt }, tid);
      saveXtreamCache(key, url, name, savedAt);
      return true;
    }
    setChannels(channels, name, { url, name, savedAt }, tid);
    saveXtreamCache(key, url, name, savedAt);
    setLast({ url, name });
    rememberPlaylist(name, url, fresh);
    hideLoading();
    setStatus(state.current && statusBefore && !/^Couldn’t|^Error/i.test(statusBefore) ? statusBefore : `${channels.length.toLocaleString()} channels loaded`);
  } catch (err) {
    if (stale()) return true;
    ui.hideLoading();
    const diag = classifyPlaylistLoad(err);
    audit.recordLoad({ url, name }, { ok: false, error: err.message, fault: diag.fault, code: diag.code });
    logEvent('playlist', `✗ live channels failed ${name}`, { playlist: name, fault: diag.fault, code: diag.code, status: err.status || null, error: err.message }, { dedupe: false });
    trace.step(tid, 'xtream live failed', { error: err.message, fault: diag.fault, code: diag.code });
    if (quiet) { if (state.source?.url === url && /updating…$/.test(state.status)) setStatus(savedCopyNote(state.source.savedAt, false)); return true; }
    const msg = `Couldn’t load live channels (${FAULT_LABELS[diag.fault]}): ${err.message}`;
    setStatus(msg);
    toast(msg, true);
  }
  return true;
}

function saveXtreamCache(key, url, name, savedAt = Date.now()) {
  const lib = state.xlib;
  cachePut(key, {
    url, name, savedAt, channels: state.channels,
    xtream: { cats: lib.cats, streamBase: lib.streamBase, liveLoaded: lib.liveLoaded === 'all' ? 'all' : [...(lib.liveLoaded || [])] },
  });
}

// Live categories the content filter keeps (null = everything, in one request).
function liveCategoriesWanted(lib) {
  const cf = settings.contentFilter;
  if (!cf.on) return null;
  const keep = makeFilter(cf);
  const ids = lib.cats.live.filter((c) => keep({ group: c.name, kind: 'live', url: '' })).map((c) => c.id);
  return ids.length ? ids : null;
}

// After the filter changes, fetch live categories that are now wanted but weren't loaded.
async function ensureLiveCoverage() {
  const lib = state.xlib;
  if (!lib || lib.liveLoaded === 'all') return;
  const wanted = liveCategoriesWanted(lib);
  const missing = wanted ? wanted.filter((id) => !lib.liveLoaded.has(id)) : null;
  if (missing && !missing.length) return;
  try {
    showLoading(missing ? `Loading ${missing.length} more categories…` : 'Downloading all live channels…');
    const more = await lib.live(missing, (p) => p.phase === 'categories' && showLoading(`Loading live channels · ${p.done} of ${p.total} categories`, p.done / p.total));
    const have = new Set(state.channels.map((c) => c.id));
    const merged = missing ? [...state.channels, ...more.filter((c) => !have.has(c.id))] : more;
    state.channels = merged;
    hideLoading();
    rebuildLibrary();
    if (state.source?.url) saveXtreamCache(playlistKey(state.source.url), state.source.url, state.source.name, state.source.savedAt);
  } catch (err) {
    hideLoading();
    toast(`Couldn’t load more channels: ${err.message}`, true);
  }
}

// Movies and series: categories first, a category's items when opened, a series' episodes
// when opened.
const isVodKind = () => state.xlib && (state.kind === 'movie' || state.kind === 'series');

function vodCategories(kind) {
  const cf = settings.contentFilter;
  const cats = state.xlib.cats[kind];
  if (!cf.on) return cats;
  const keep = makeFilter(cf);
  const kept = cats.filter((c) => keep({ group: c.name, kind: 'movie', url: '' }));
  return kept.length ? kept : cats;
}

async function showVod() {
  const lib = state.xlib;
  const kind = state.kind;
  const q = state.query.toLowerCase();
  state.listMode = 'items';
  if (state.seriesOpen) {
    state.filtered = state.seriesOpen.episodes.filter((e) => !q || e.name.toLowerCase().includes(q));
  } else if (!state.group) {
    if (q.length >= 2) {
      // Searching with no category open: look through every category.
      state.listMode = 'loading';
      state.filtered = [];
      renderList();
      let all = [];
      try { all = await allOfKind(kind); } catch (err) { toast(`Couldn’t search everything: ${err.message}`, true); }
      if (state.query.toLowerCase() !== q || state.kind !== kind || state.group || state.seriesOpen) return;
      state.listMode = 'items';
      state.filtered = all.filter((c) => (!state.favOnly || state.favs.has(c.id)) && c.name.toLowerCase().includes(q));
    } else {
      state.listMode = 'categories';
      state.vodCats = vodCategories(kind).filter((c) => !q || c.name.toLowerCase().includes(q));
      state.filtered = [];
    }
  } else {
    const catId = state.group;
    let items = lib.items[kind].get(catId);
    if (!items) {
      state.filtered = [];
      state.listMode = 'loading';
      renderList();
      try {
        showLoading(`Loading ${lib.catName(kind, catId)}…`);
        items = await lib.category(kind, catId, (p) => showLoading(`Loading ${lib.catName(kind, catId)} · ${mb(p.received)}`));
      } catch (err) {
        toast(`Couldn’t load category: ${err.message}`, true);
        items = [];
      } finally { hideLoading(); }
      if (state.group !== catId || state.kind !== kind) return; // moved on meanwhile
      state.listMode = 'items';
    }
    state.filtered = items.filter((c) => (!state.favOnly || state.favs.has(c.id)) && (!q || c.name.toLowerCase().includes(q)));
  }
  renderList();
  vrPanel?.draw();
}

async function openSeries(series) {
  try {
    showLoading(`Loading episodes of ${series.name}…`);
    const episodes = await state.xlib.seriesEpisodes(series);
    hideLoading();
    state.seriesOpen = { series, episodes };
    showVod();
  } catch (err) {
    hideLoading();
    toast(`Couldn’t load episodes: ${err.message}`, true);
  }
}

function loadBuiltinDemo() {
  state.xlib = null;
  setChannels(parseM3U(DEMO_M3U), 'Demo streams');
  setLast({ builtin: true });
}

// Saved playlists are unique per playlistKey, so re-adding an account replaces its entry.
const savedPlaylists = () => profiles.doc.playlists;

// `touch` is true when someone asked for this playlist (Load, a fresh download). Reopening what a profile
// already points at (startup, a sync, the TV's saved list) must not bump it or bring back one that was
// forgotten on another device: a newer timestamp would beat that device's deletion everywhere.
function rememberPlaylist(name, url, touch = true) {
  const key = playlistKey(url);
  if (!touch) return;
  const top = profiles.doc.playlists[0];
  if (top?.key === key && top.name === name && top.url === url) return; // nothing new to sync
  profiles.update((d) => {
    d.playlists = [{ key, name, url, at: Date.now() }, ...d.playlists.filter((p) => p.key !== key)].slice(0, 30);
    delete d.playlistsRemoved[key];
  });
  renderSaved();
}

// Off this profile (and every device it syncs to), with its cached copy.
function forgetPlaylist(url) {
  const key = playlistKey(url);
  profiles.update((d) => {
    d.playlists = d.playlists.filter((x) => x.key !== key);
    d.playlistsRemoved[key] = Date.now();
    if (d.last?.url && playlistKey(d.last.url) === key) d.last = null;
  });
  cacheDelete(key);
  cacheDelete(`vod-all:${key}:movie`);
  cacheDelete(`vod-all:${key}:series`);
  cacheDelete(`catalog:${key}:movie`);
  cacheDelete(`catalog:${key}:series`);
  cacheDelete(`series-counts:${key}`);
  renderSaved();
}

function renderSaved() {
  const ul = $('savedList');
  ul.innerHTML = '';
  const saved = savedPlaylists();
  if (!saved.length) { ul.innerHTML = '<li class="muted small">None yet</li>'; return; }
  for (const p of saved) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = p.name;
    span.title = maskUrl(p.url);
    span.onclick = () => loadPlaylistUrl(p.url, p.name, { fresh: false });
    const del = document.createElement('button');
    del.className = 'icon-btn';
    del.textContent = '✕';
    del.title = 'Forget';
    del.onclick = () => forgetPlaylist(p.url);
    li.append(span, del);
    ul.append(li);
  }
}

// ---------- Channel list ----------
const LIST_PAGE = 200; // rows added each time the end of the list scrolls into view
let listMore = null;

// Applies the content filter (region/language) and rebuilds groups and type tabs.
function rebuildLibrary() {
  const cf = settings.contentFilter;
  const all = state.channels;
  state.filterNote = '';
  let lib = all;
  if (cf.on && all.length) {
    const kept = all.filter(makeFilter(cf));
    if (kept.length) {
      lib = kept;
      if (kept.length < all.length) state.filterNote = ` · filter: ${kept.length.toLocaleString()} of ${all.length.toLocaleString()}`;
    } else {
      state.filterNote = ' · filter matched nothing, showing all';
    }
  }
  // Local stations: with a home market set, other cities' ABC / CBS / NBC / FOX / PBS / CW… stations are hidden
  if (cf.localOnly !== false) {
    const kept = localFilter(lib, cf.market?.trim() || DEFAULT_MARKET);
    if (kept.length < lib.length) {
      state.filterNote += ` · ${(lib.length - kept.length).toLocaleString()} other-city stations hidden`;
      lib = kept;
    }
  }
  if (cf.dedupe !== false) {
    const merged = dedupe(lib, (id) => state.favs.has(id));
    if (merged.length < lib.length) {
      state.filterNote += ` · ${(lib.length - merged.length).toLocaleString()} duplicates merged`;
      lib = merged;
    }
  }
  state.library = lib;
  $('cfToggle').classList.toggle('on', cf.on || (cf.localOnly !== false));

  const xl = state.xlib;
  const hasVod = xl ? !!(xl.cats.movie.length || xl.cats.series.length) : lib.some((c) => kindOf(c) !== 'live');
  if (!hasVod) state.kind = '';
  if (xl && !state.kind) state.kind = 'live';
  rebuildGroups();
}

function rebuildGroups() {
  state.seriesOpen = null;
  $('browseBtn').classList.toggle('hidden', !galleryKind());
  if (isVodKind()) {
    const cats = vodCategories(state.kind);
    state.groups = cats.map((c) => c.name);
    if (!cats.some((c) => c.id === state.group)) state.group = '';
    const sel = $('groupFilter');
    sel.innerHTML = `<option value="">All ${state.kind === 'movie' ? 'movie' : 'series'} categories</option>`;
    for (const c of cats) sel.add(new Option(c.name, c.id));
    sel.value = state.group;
    applyFilter();
    return;
  }
  const inKind = state.kind ? state.library.filter((c) => kindOf(c) === state.kind) : state.library;
  const groups = [...new Set(inKind.map((c) => c.group))].sort((a, b) => a.localeCompare(b));
  state.groups = groups;
  if (!groups.includes(state.group)) state.group = '';
  const sel = $('groupFilter');
  sel.innerHTML = '<option value="">All groups</option>';
  for (const g of groups) sel.add(new Option(g, g));
  sel.value = state.group;
  applyFilter();
}

function applyFilter() {
  if (isVodKind()) return showVod();
  state.listMode = 'items';
  const q = state.query.toLowerCase();
  state.filtered = state.library.filter((c) =>
    (!state.kind || kindOf(c) === state.kind) &&
    (!state.group || c.group === state.group) &&
    (!state.favOnly || state.favs.has(c.id)) &&
    (!q || c.name.toLowerCase().includes(q) || c.group.toLowerCase().includes(q)));
  renderList();
  vrPanel?.draw();
}

// Rows on screen ask the guide for their programmes; others don't cost a request.
const rowEls = new Map(); // channel id → { li, ch }
const visibleRows = new Set();
const rowObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    const id = e.target.dataset.id;
    if (e.isIntersecting) { visibleRows.add(id); updateRowEpg(id); } else visibleRows.delete(id);
  }
}, { root: null, rootMargin: '200px' });

function updateRowEpg(id) {
  const row = rowEls.get(id);
  if (!row) return;
  const nn = guide.nowNext(row.ch);
  const line = row.li.querySelector('.ch-group');
  const bar = row.li.querySelector('.ch-prog');
  if (nn?.now) {
    const { now: p } = nn;
    line.textContent = `${p.title}${nn.next ? `  ·  next ${fmtTime(nn.next.start)} ${nn.next.title}` : ''}`;
    line.title = p.desc || '';
    bar.classList.add('on');
    bar.firstElementChild.style.width = `${Math.round(((Date.now() - p.start) / (p.stop - p.start)) * 100)}%`;
  } else {
    line.textContent = row.ch.group + (row.ch.layout ? ` · 3D ${row.ch.layout.toUpperCase()}` : '');
    bar.classList.remove('on');
  }
}

const CLOCK = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' }); // made once (cheaper than toLocaleTimeString)
const fmtTime = (t) => CLOCK.format(t);

function renderList() {
  const ul = $('channelList');
  rowObserver.disconnect();
  rowEls.clear();
  visibleRows.clear();
  ul.innerHTML = '';
  const frag = document.createDocumentFragment();
  const special = (text, sub, onClick, cls = '') => {
    const li = document.createElement('li');
    li.className = `special ${cls}`;
    li.innerHTML = '<div class="ch-text"><div class="ch-name"></div><div class="ch-group"></div></div><span class="chev">›</span>';
    li.querySelector('.ch-name').textContent = text;
    li.querySelector('.ch-group').textContent = sub;
    if (onClick) li.onclick = onClick; else li.querySelector('.chev').remove();
    frag.append(li);
  };
  if (state.listMode === 'categories') {
    for (const c of state.vodCats) {
      special(c.name, state.kind === 'movie' ? 'Movies' : 'Series', () => { state.group = c.id; $('groupFilter').value = c.id; applyFilter(); });
    }
    ul.append(frag);
    $('listInfo').textContent = `${state.vodCats.length} ${state.kind === 'movie' ? 'movie' : 'series'} categories${state.filterNote || ''}`;
    return;
  }
  if (state.listMode === 'loading') {
    special('Loading…', 'Fetching this category from your provider');
    ul.append(frag);
    $('listInfo').textContent = '';
    return;
  }
  if (state.seriesOpen) {
    special(`‹ ${state.seriesOpen.series.name}`, `${state.seriesOpen.episodes.length} episodes · back to series`, () => { state.seriesOpen = null; showVod(); }, 'back');
  }
  const makeRow = (ch) => {
    const li = document.createElement('li');
    li.dataset.id = ch.id;
    if (ch === state.current) li.classList.add('playing');
    const num = document.createElement('span');
    num.className = 'ch-num';
    num.textContent = ch.num;
    const img = document.createElement('img');
    img.className = 'ch-logo';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.alt = '';
    if (ch.logo) img.src = ch.logo; else img.style.visibility = 'hidden';
    img.onerror = () => { img.style.visibility = 'hidden'; };
    const text = document.createElement('div');
    text.className = 'ch-text';
    text.innerHTML = '<div class="ch-name"></div><div class="ch-group"></div><div class="ch-prog"><i></i></div>';
    text.firstChild.textContent = ch.name;
    text.children[1].textContent = ch.group + (ch.layout ? ` · 3D ${ch.layout.toUpperCase()}` : '');
    rowEls.set(ch.id, { li, ch });
    rowObserver.observe(li);
    const fav = document.createElement('button');
    fav.className = 'fav' + (state.favs.has(ch.id) ? ' on' : '');
    fav.textContent = '★';
    fav.title = 'Favorite';
    fav.onclick = (e) => { e.stopPropagation(); toggleFav(ch, fav); };
    li.append(num, img, text, fav);
    li.onclick = () => (kindOf(ch) === 'series' ? openSeries(ch) : play(ch));
    return li;
  };
  // Rows come a page at a time: a sentinel at the end asks for the next one.
  listMore?.disconnect();
  let shown = 0;
  const sentinel = document.createElement('li');
  sentinel.className = 'list-sentinel';
  const addPage = () => {
    const page = document.createDocumentFragment();
    for (const ch of state.filtered.slice(shown, shown + LIST_PAGE)) page.append(makeRow(ch));
    shown = Math.min(state.filtered.length, shown + LIST_PAGE);
    sentinel.before(page);
    if (shown >= state.filtered.length) listMore.disconnect();
  };
  listMore = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) addPage(); }, { rootMargin: '600px' });
  frag.append(sentinel);
  ul.append(frag);
  addPage();
  if (shown < state.filtered.length) listMore.observe(sentinel);
  const n = state.filtered.length;
  const updated = state.source?.savedAt ? ` · updated ${ago(state.source.savedAt)}` : '';
  const noun = state.seriesOpen ? ['episode', 'episodes']
    : isVodKind() ? (state.kind === 'movie' ? ['movie', 'movies'] : ['series', 'series']) : ['channel', 'channels'];
  $('listInfo').textContent = `${n.toLocaleString()} ${noun[n === 1 ? 0 : 1]}` + (isVodKind() ? '' : updated + (state.filterNote || ''));
}

function toggleFav(ch, btn) {
  const on = !state.favs.has(ch.id);
  if (on) state.favs.add(ch.id); else state.favs.delete(ch.id);
  profiles.update((d) => {
    const now = Date.now();
    if (on) { d.favs[ch.id] = now; delete d.favsRemoved[ch.id]; } else { delete d.favs[ch.id]; d.favsRemoved[ch.id] = now; }
  });
  btn?.classList.toggle('on', state.favs.has(ch.id));
  if (state.favOnly) applyFilter();
}

function markPlaying() {
  for (const li of $('channelList').children) li.classList.toggle('playing', li.dataset.id === state.current?.id);
}

// ---------- Playback ----------
async function play(ch, { startAt = resumePoint(ch) } = {}) {
  // Every play, by channel name (never its address), and how it ended: "my attempt at CNN" can be found in /logs.
  const playStart = performance.now();
  const playFacts = { kind: kindOf(ch), group: ch.group || '', playlist: state.source?.name || null, inShownList: state.library.includes(ch) || state.channels.includes(ch) };
  logEvent('play', `▶ ${ch.name}`, playFacts, { dedupe: false });
  // Right after a playlist switch: which list is this channel from, and is a load still running?
  if (trace.recent()) trace.note('play', { channel: ch.name, ...playFacts });
  playWarnings.length = 0;
  $('extSheet').classList.add('hidden');
  saveProgress(true); // where the previous film got to
  state.current = ch;
  rememberNowPlaying(ch);
  $('npName').textContent = ch.name;
  updateNowPlayingEpg();
  const logo = $('npLogo');
  logo.referrerPolicy = 'no-referrer';
  if (ch.logo) logo.src = ch.logo; else logo.removeAttribute('src');
  markPlaying();
  syncEpisodes(ch);
  theater.setVideoActive(false);
  theater.setPlaceholder(ch.name, 'Tuning…');
  // Channels tagged as native 3D switch the screen to that layout automatically.
  applyMode(ch.layout || settings.mode, false);
  vrPanel?.draw();
  const sources = streamCandidates(ch);
  if (!sources.length) {
    const msg = 'This http:// stream can’t play on an https:// page without a proxy. Set one under Settings → Playback → Advanced.';
    const diagnosis = { fault: 'proxy', code: 'mixed-content-no-proxy', summary: msg };
    player.lastDiagnosis = diagnosis;
    player.report = [`✗ ${msg}`];
    renderPlaybackLog(player.report, diagnosis);
    if (state.source) audit.recordPlay(state.source, { channel: ch.name, ok: false, fault: diagnosis.fault, code: diagnosis.code, summary: msg, via: 'direct' });
    logEvent('play', `✗ blocked ${ch.name}`, { playlist: state.source?.name || null, fault: diagnosis.fault, code: diagnosis.code }, { dedupe: false });
    setStatus(msg); toast(msg, true);
    theater.setPlaceholder('Stream blocked', ch.name);
    return;
  }
  // Movies and episodes go straight to a player app when that's the chosen setting.
  if (settings.vodPlayer === 'external' && kindOf(ch) !== 'live') {
    setStatus('Playing in another app');
    theater.setPlaceholder(ch.name, 'Opened in a player app');
    offerExternal(ch);
    return;
  }
  if (castCtl.connected) return castCurrent(ch, startAt);
  if (video.webkitCurrentPlaybackTargetIsWireless) { airplaySwitchedAt = Date.now(); setStatus('Playing on Apple TV'); }
  if (window.TunerQuest) return playQuest(ch, startAt); // the Quest app plays it natively
  if (startAt) toast(`Resuming at ${fmtDuration(startAt)}`);
  // A device that has shown it cannot decode some audio formats (a TV, or a browser such as Quest Browser or Chrome)
  // goes straight to the MKV engine (which converts them) for a Matroska file that has one, rather than playing
  // silent for a few seconds first and converting every time.
  let hint = {};
  if (kindOf(ch) !== 'live' && /\.mkv(\?|$)/i.test(ch.url) && localStorage.getItem('tuner.convertAudio') === '1') {
    const p = await probe(sources[0].src).catch(() => null);
    const streams = (p?.content?.streams?.length ? p.content.streams : p?.content?.codecs || []).join(' ');
    if (state.current !== ch) return;
    if (/E-AC-3|AC-3|DTS|TrueHD/i.test(streams)) {
      hint = { engine: 'mkv', forceTranscode: true };
      import('./audio-transcode.js').then((t) => t.warmUp((l) => player.log(l))).catch(() => {}); // the decoder starts loading while the file opens
    }
  }
  const live = kindOf(ch) === 'live';
  let ok = await player.load(sources, { startAt, live, ...hint });
  if (!ok && hint.engine && state.current === ch) ok = await player.load(sources, { startAt, live, keepReport: true }); // the MKV engine could not take it: the usual way
  const diag = ok ? null : player.lastDiagnosis;
  const elapsedMs = Math.round(performance.now() - playStart);
  logEvent('play', `${state.current !== ch ? '↷ left' : ok ? '✓ playing' : '✗ failed'} ${ch.name}`, {
    playlist: state.source?.name || null, ms: elapsedMs, engine: player.lastEngine || null,
    via: player.lastVia || null, fault: diag?.fault || null, code: diag?.code || null,
    tried: player.report.filter((l) => l.includes('✗')).slice(-4),
  }, { dedupe: false });
  if (state.current === ch && state.source) {
    audit.recordPlay(state.source, {
      channel: ch.name, ok, durationMs: elapsedMs,
      engine: player.lastEngine || '', via: player.lastVia || '',
      fault: diag?.fault || '', code: diag?.code || '', summary: diag?.summary || '',
    });
  }
  if (!ok && state.current === ch) logRefusedAccount(ch);
  if (ok && state.current === ch) {
    theater.setVideoActive(true);
    updateAspect();
    syncPlayButton();
  }
}

// A refused stream on an Xtream account: what the panel says about the account, and where the stream points compared
// with the login server (host, port and file type only: the login and password are never logged). Once per account
// and kind of channel per page load.
const accountLogged = new Set();
async function logRefusedAccount(ch) {
  const xt = state.source?.url && parseXtream(state.source.url);
  if (!xt || !/\b(401|403|406|451|456|458)\b/.test(player.report.slice(-12).join(' '))) return;
  const key = `${xt.server}|${xt.username}|${kindOf(ch)}`;
  if (accountLogged.has(key)) return;
  accountLogged.add(key);
  // Written without "http://", so the log's address filter keeps it
  const shape = (u) => { try { const x = new URL(u); return `${x.protocol.replace(':', '')} ${x.host} · ${x.pathname.split('/').length - 1} path parts · ${(x.pathname.match(/\.\w{2,5}$/) || ['no extension'])[0]}`; } catch { return '?'; } };
  const facts = { kind: kindOf(ch), loginServer: (() => { try { return new URL(xt.server).host; } catch { return '?'; } })(), stream: shape(ch.url),
    alternates: streamCandidates(ch).map((c) => shape(c.hint)).filter((v, i, a) => a.indexOf(v) === i), pageIs: location.protocol };
  try {
    const a = await xtreamAccount(xt, proxyPlan(xt.server) === 'direct' ? undefined : proxied);
    Object.assign(facts, { status: a.status, connections: `${a.active ?? '?'} of ${a.max ?? '?'}`, formats: a.formats, trial: a.trial, expires: a.expires?.toISOString().slice(0, 10) || null });
  } catch (err) { facts.accountCheck = err.message; }
  logEvent('play', `account after refusal (${state.source?.name || 'playlist'})`, facts, { dedupe: false });
}

// ---------- Episode picker ----------
// Loads the episode list for the series that's playing (cached by XtreamLibrary) and shows
// the Episodes button; the menu lists one season at a time.
async function syncEpisodes(ch) {
  const isEp = ch?.kind === 'episode' && ch.seriesId && state.xlib;
  $('episodesBtn').classList.toggle('hidden', !isEp);
  $('prevCh').title = isEp ? 'Previous episode (PgUp)' : 'Previous channel (PgUp)';
  $('nextCh').title = isEp ? 'Next episode (PgDn)' : 'Next channel (PgDn)';
  if (!isEp) { state.episodes = null; $('epMenu').classList.add('hidden'); return; }
  if (state.episodes?.[0]?.seriesId === ch.seriesId) return renderEpMenu();
  try {
    state.episodes = await state.xlib.seriesEpisodes({ seriesId: ch.seriesId, name: ch.seriesName });
  } catch { state.episodes = null; }
  renderEpMenu();
}

function renderEpMenu(season = state.current?.season) {
  const eps = state.episodes || [];
  const cur = state.current;
  $('epTitle').textContent = cur?.seriesName || 'Episodes';
  const seasons = [...new Set(eps.map((e) => e.season))].sort((a, b) => a - b);
  if (!seasons.includes(season)) season = seasons[0];
  state.epSeason = season;
  $('epSeasons').innerHTML = '';
  for (const s of seasons) {
    const b = document.createElement('button');
    b.className = `chip${s === season ? ' on' : ''}`;
    b.textContent = `Season ${s}`;
    b.onclick = () => renderEpMenu(s);
    $('epSeasons').append(b);
  }
  const list = $('epList');
  list.innerHTML = '';
  for (const e of eps.filter((x) => x.season === season)) {
    const li = document.createElement('li');
    li.className = e.id === cur?.id ? 'playing' : '';
    const p = getProgress(e);
    li.innerHTML = `<span class="ep-num"></span><span class="ep-name"></span><span class="ep-meta muted small"></span>`;
    li.children[0].textContent = e.episode || '';
    li.children[1].textContent = e.title || e.name;
    li.children[2].textContent = [e.runtime, p?.d && p.t / p.d > 0.9 ? 'watched' : ''].filter(Boolean).join(' · ');
    li.onclick = () => { $('epMenu').classList.add('hidden'); play(e); };
    list.append(li);
  }
  list.querySelector('.playing')?.scrollIntoView({ block: 'nearest' });
}

$('episodesBtn').onclick = () => {
  const menu = $('epMenu');
  menu.classList.toggle('hidden');
  if (!menu.classList.contains('hidden')) renderEpMenu();
};
$('epClose').onclick = () => $('epMenu').classList.add('hidden');

// ---------- Chromecast ----------
// The proxy that Chromecasts fetch through: this site's own when it's https, else the hosted
// Worker (a Chromecast can't reach localhost, and its player refuses plain http).
const HOSTED = 'https://iptv.jodeit.workers.dev';
const castProxied = (u) => (location.protocol === 'https:' && proxy.available ? proxied(u) : `${HOSTED}/proxy?url=${encodeURIComponent(u)}`);

const castCtl = new Cast({ onChange: (s) => syncCast(s) });
let castWas = 'unavailable';
const castListeners = new Set();
// The cast icon (classic top bar, and the Tuner view's tab bar through o3xr.tv.cast): shown whenever a Chromecast
// is on the network, so you can connect before picking anything; what plays next goes to the TV.
function paintCastIcon(b, s) {
  b.classList.toggle('hidden', s === 'unavailable');
  b.classList.toggle('casting', s === 'connected');
  b.classList.toggle('busy', s === 'connecting');
  const t = s === 'connected' ? `Casting to ${castCtl.deviceName}. Tap to stop` : s === 'connecting' ? 'Connecting…' : 'Cast to a Chromecast';
  b.title = t; b.setAttribute('aria-label', t);
}
function syncCast(s) {
  for (const f of castListeners) f(s);
  if (s === 'connected' && castWas !== 'connected' && state.current) castCurrent(state.current, kindOf(state.current) === 'live' ? 0 : Math.floor(video.currentTime));
  // Back from the TV: carry on here from where it got to.
  if (castWas === 'connected' && s !== 'connected' && state.current) {
    const at = kindOf(state.current) === 'live' ? 0 : Math.floor(castCtl.lastPosition || 0);
    play(state.current, { startAt: at });
  }
  // Keep the TV's position, to resume here if the session ends from Chrome's own Cast menu.
  clearInterval(castTimer);
  if (s === 'connected') castTimer = setInterval(() => { castCtl.lastPosition = castCtl.position() || castCtl.lastPosition; }, 5000);
  castWas = s;
}
let castTimer = 0;

// In the native Quest app (android-quest/) the headset's own player (ExoPlayer) plays on a screen in the room, so the
// page only picks what to play. Several URLs are passed so the app can fall back if the first fails.
function playQuest(ch, startAt = 0) {
  player.destroy?.();
  video.pause();
  const live = kindOf(ch) === 'live';
  const urls = [...new Set(streamCandidates(ch).map((s) => s.hint || s.src))];
  const hls = live && urls.find((u) => /\.m3u8(\?|$)/i.test(u));
  if (hls) urls.unshift(urls.splice(urls.indexOf(hls), 1)[0]);
  theater.setPlaceholder(ch.name, 'Playing in the headset');
  setStatus('Playing in the headset');
  window.TunerQuest.play(JSON.stringify({ urls, title: ch.name, live, startAt, mode: state.activeMode }));
}

async function castCurrent(ch, startAt = 0) {
  player.destroy?.();
  video.pause();
  const live = kindOf(ch) === 'live';
  // HLS for channels (the Chromecast can't play a raw MPEG-TS stream); the file itself otherwise.
  const urls = streamCandidates(ch).map((s) => s.hint || s.src);
  const pick = (live && urls.find((u) => /\.m3u8(\?|$)/i.test(u))) || ch.url;
  if (/\.(mkv|avi)(\?|$)/i.test(pick)) toast('Chromecast may not play MKV files (especially with surround audio). If it fails, try Infuse or VLC.');
  theater.setPlaceholder(ch.name, `Playing on ${castCtl.deviceName}`);
  setStatus(`Casting to ${castCtl.deviceName}`);
  try {
    await castCtl.load({ url: castProxied(pick), title: ch.name, subtitle: ch.seriesName || ch.group || '', image: ch.logo || undefined, live, startAt });
  } catch (err) {
    toast(`The Chromecast couldn’t play this: ${err.message || err}`, true);
  }
}
// The cast icon's picture; js/tv.js puts it in the Tuner view's tab bar.
const CAST_ICON = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="currentColor" d="M21 3H3c-1.1 0-2 .9-2 2v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zM1 18v3h3c0-1.66-1.34-3-3-3zm0-4v2c2.76 0 5 2.24 5 5h2c0-3.87-3.13-7-7-7zm0-4v2c4.97 0 9 4.03 9 9h2c0-6.08-4.93-11-11-11z"/><path class="cast-on" fill="currentColor" d="M5 7v1.63c3.96 1.28 7.09 4.41 8.37 8.37H19V7H5z"/></svg>';
function toggleCast() {
  if (castCtl.connected) { castCtl.lastPosition = castCtl.position(); castCtl.stop(); } else castCtl.pick().catch(() => {});
}

// ---------- AirPlay ----------
// On iPhone and iPad, Safari sends this page's <video> to an Apple TV: the Apple TV fetches the stream itself and the
// page carries on as its guide and remote (js/tv.js), like a Chromecast. It has the same surface as o3xr.tv.cast.
// There is no way to end AirPlay from a page, or to learn the Apple TV's name: the picker does both.
// When the last channel started while on the Apple TV, to tell a dropped connection from "stop". (var: play() can run
// before this part of the module has.)
var airplaySwitchedAt = 0; // eslint-disable-line no-var
const airplay = (() => {
  const can = typeof video.webkitShowPlaybackTargetPicker === 'function' && device.ios;
  const listeners = new Set(), remote = new Set();
  let available = can; // until Safari says otherwise: its availability event can come late or not at all
  let st = can ? 'idle' : 'unavailable';
  const set = () => {
    const next = !can ? 'unavailable' : video.webkitCurrentPlaybackTargetIsWireless ? 'connected' : available ? 'idle' : 'unavailable';
    if (next === st) return;
    st = next;
    for (const f of listeners) f(st);
  };
  if (can) {
    video.addEventListener('webkitplaybacktargetavailabilitychanged', (e) => { available = e.availability === 'available'; set(); });
    video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', set);
    for (const e of ['play', 'pause', 'playing']) video.addEventListener(e, () => { for (const f of remote) f(); });
  }
  return {
    can,
    state: () => st,
    device: () => 'Apple TV',
    toggle: () => { try { video.webkitShowPlaybackTargetPicker(); } catch { /* not here */ } },
    stopLabel: 'Choose where to play (pick iPhone to stop AirPlay)',
    seekBy: (s) => { video.currentTime += s; },
    paused: () => video.paused,
    playOrPause: () => (video.paused ? video.play().catch(() => {}) : video.pause()),
    volume: () => null, // the Apple TV's remote has the volume; a page can't set it
    volumeBy: () => {},
    onRemote: (f) => remote.add(f),
    onChange: (f) => listeners.add(f),
    paint(b, s) {
      b.classList.toggle('hidden', s === 'unavailable');
      b.classList.toggle('casting', s === 'connected');
      const t = s === 'connected' ? 'Playing on Apple TV. Tap to choose where to play' : 'AirPlay to an Apple TV';
      b.title = t; b.setAttribute('aria-label', t);
    },
    icon: '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M6 17H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-2"/><path fill="currentColor" d="M12 14l6 7H6z"/></svg>',
  };
})();

function step(dir) {
  // In a series, ⏮/⏭ go to the previous/next episode (across seasons), not the channel list.
  const eps = state.current?.kind === 'episode' && state.episodes;
  if (eps?.length) {
    const i = eps.findIndex((e) => e.id === state.current.id);
    const next = eps[i + dir];
    if (next) play(next); else toast(dir > 0 ? 'That was the last episode' : 'This is the first episode');
    return;
  }
  const list = state.filtered.length ? state.filtered : state.channels;
  if (!list.length) return;
  const i = list.indexOf(state.current);
  play(list[(i + dir + list.length) % list.length]);
}

function togglePlay() {
  if (!state.current) { if (state.filtered[0]) play(state.filtered[0]); return; }
  // This page is the TV's remote, unless the picture is playing here (a session Chrome joined in the background)
  if (castCtl.connected && !(video.readyState >= 2 && (video.currentSrc || video.src))) { castCtl.playOrPause(); return; }
  if (video.paused) video.play().catch(() => {}); else video.pause();
}

function syncPlayButton() {
  $('playPause').textContent = video.paused ? '▶' : '⏸';
  vrPanel?.draw();
}

function updateAspect() {
  const w = video.videoWidth, h = video.videoHeight;
  if (!w || !h) return;
  let aspect = w / h;
  const layout = theater.screen.get('uLayout');
  // Full-width SBS (e.g. 3840x1080) halves per eye; half-SBS is already squeezed to 16:9.
  if (layout === LAYOUT.sbs && aspect > 2.5) aspect /= 2;
  if (layout === LAYOUT.tab && aspect < 1.2) aspect *= 2;
  theater.setAspect(aspect);
}

video.addEventListener('play', syncPlayButton);
video.addEventListener('pause', syncPlayButton);
video.addEventListener('resize', updateAspect);
video.addEventListener('waiting', () => setStatus('Buffering…'));
// AirPlay: switch to a stream the Apple TV can fetch on its own (see setAirPlay).
video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', () => {
  const wireless = !!video.webkitCurrentPlaybackTargetIsWireless;
  setAirPlay(wireless);
  const ch = state.current;
  // Lost the Apple TV just after a channel change (iOS sometimes ends AirPlay when the stream changes): say how to get it back.
  if (!wireless && Date.now() - airplaySwitchedAt < 10000) toast('AirPlay stopped while changing channel. Tap the AirPlay icon at the top to send it back to the Apple TV.', true);
  const activeSource = player.winner?.source?.hint || player.winner?.source?.src || '';
  const airPlaySource = /\.(m3u8?|mp4|mov|m4v|webm|ogv)(\?|$)/i.test(activeSource) || activeSource.includes('m3u8');
  if (!wireless || !ch || (player.lastEngine === 'native' && airPlaySource)) return;
  if (/\.(mkv|avi)(\?|$)/i.test(ch.url)) {
    toast('Apple TV can’t play this file format over AirPlay. Open it in Infuse on the Apple TV instead.', true);
    return;
  }
  if (/^(localhost|127\.)/.test(location.hostname)) {
    toast('AirPlay needs the hosted site (iptv.jodeit.workers.dev): the Apple TV can’t reach this computer’s localhost proxy.', true);
  }
  play(ch, { startAt: kindOf(ch) === 'live' ? 0 : Math.floor(video.currentTime) });
});
video.addEventListener('timeupdate', () => saveProgress());
video.addEventListener('pause', () => saveProgress(true));
addEventListener('pagehide', () => saveProgress(true));
const fmtDuration = (s) => (s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}` : Math.floor(s / 60)) + `:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function liveStatus() {
  const q = video.videoHeight ? `${video.videoHeight}p` : '';
  const ahead = player.bufferedAhead();
  const buf = ahead >= 1 ? `${Math.round(ahead)}s buffered` : '';
  return ['Live', q, buf, video.muted ? 'muted (tap 🔊)' : ''].filter(Boolean).join(' · ');
}
video.addEventListener('playing', () => { setStatus(liveStatus()); syncMute(); });
// Keep the buffer readout fresh while playing, so you can see whether the cushion holds.
setInterval(() => {
  if (!document.hidden && !isTV && !video.paused && !loading.active && state.status.startsWith('Live')) setStatus(liveStatus());
}, 2000);

// ---------- 3D mode + settings ----------
const MODES = ['2d', 'xr3d', 'sbs', 'tab'];
const MODE_HELP = {
  '2d': 'Flat screen, no depth processing.',
  xr3d: 'Simulated 3D: estimates depth from every frame, sculpts the screen into relief and renders separate left and right eye views.',
  sbs: 'Native side-by-side 3D source: each eye sees its own half of the frame.',
  tab: 'Native top-and-bottom 3D source: top half to the left eye, bottom to the right.',
};

function applyMode(mode, persist = true) {
  const s = theater.screen;
  s.set('uLayout', mode === 'sbs' ? LAYOUT.sbs : mode === 'tab' ? LAYOUT.tab : LAYOUT.mono);
  s.set('uDepthOn', mode === 'xr3d' ? 1 : 0);
  if (persist) { settings.mode = mode; saveSettings(); }
  state.activeMode = mode;
  for (const b of $('modeSeg').children) b.classList.toggle('active', b.dataset.mode === mode);
  $('modeHelp').textContent = MODE_HELP[mode];
  $('xr3dControls').style.opacity = mode === 'xr3d' ? 1 : 0.4;
  updateAspect();
  vrPanel?.draw();
}

const SLIDERS = {
  relief: { uniform: 'uRelief', fmt: (v) => v.toFixed(2) },
  parallax: { uniform: 'uParallax', fmt: (v) => v.toFixed(2) },
  convergence: { uniform: 'uConvergence', fmt: (v) => v.toFixed(2) },
  contrast: { uniform: 'uContrast', fmt: (v) => v.toFixed(2) },
  smooth: { uniform: 'uBlur', fmt: (v) => v.toFixed(3) },
  bright: { uniform: 'uBrightness', fmt: (v) => `${Math.round(v * 100)}%` },
  size: { screen: 'width', fmt: (v) => `${v.toFixed(1)} m` },
  distance: { screen: 'distance', fmt: (v) => `${v.toFixed(1)} m` },
  height: { screen: 'height', fmt: (v) => `${v.toFixed(2)} m` },
  curve: { screen: 'curve', fmt: (v) => `${Math.round(v * 120)}°` },
};

function applySetting(key, value) {
  settings[key] = value;
  const def = SLIDERS[key];
  if (def.uniform) theater.screen.set(def.uniform, value);
  if (def.screen) theater.setScreen({ [def.screen]: value });
  $(`${key}Out`).textContent = def.fmt(value);
  $(key).value = value;
}

function adjust(key, delta) {
  const el = $(key);
  const v = Math.min(+el.max, Math.max(+el.min, settings[key] + delta));
  applySetting(key, +v.toFixed(3));
  saveSettings();
  toast(`${key === 'relief' ? 'Depth' : 'Pop'}: ${SLIDERS[key].fmt(v)}`);
}

function applyAll() {
  for (const key of Object.keys(SLIDERS)) applySetting(key, settings[key]);
  theater.screen.set('uInvert', settings.invert ? 1 : 0);
  theater.screen.set('uShowDepth', settings.showDepth ? 1 : 0);
  theater.screen.set('uSwap', settings.swap ? 1 : 0);
  $('invertDepth').checked = settings.invert;
  $('showDepth').checked = settings.showDepth;
  $('swapEyes').checked = settings.swap;
  $('ambient').checked = settings.ambient;
  theater.ambientOn = settings.ambient;
  $('fitWindow').checked = settings.fitWindow;
  theater.setFitWindow?.(settings.fitWindow);
  setView(settings.view);
  setEnv(settings.env);
  applyMode(state.current?.layout || settings.mode, false);
  for (const b of $('modeSeg').children) b.classList.toggle('active', b.dataset.mode === state.activeMode);
  video.volume = settings.volume;
  video.muted = settings.muted;
  $('volume').value = settings.volume;
  syncMute();
}

function setView(view) {
  settings.view = view;
  theater.setView(view);
  for (const b of $('viewSeg').children) b.classList.toggle('active', b.dataset.view === view);
}

function setEnv(env) {
  settings.env = env;
  theater.setEnvironment(env);
  for (const b of $('envSeg').children) b.classList.toggle('active', b.dataset.env === env);
}

function syncMute() {
  $('mute').textContent = video.muted || video.volume === 0 ? '🔇' : '🔊';
}

// ---------- UI wiring ----------
function setTab(name) {
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.tab === name);
  for (const b of document.querySelectorAll('.tab-body')) b.classList.toggle('active', b.dataset.tab === name);
}
for (const t of document.querySelectorAll('.tab')) t.onclick = () => setTab(t.dataset.tab);

function togglePanel(show = $('panel').classList.contains('collapsed')) {
  $('panel').classList.toggle('collapsed', !show);
}
$('panelToggle').onclick = () => togglePanel(false);
// It's a drawer: clicking anywhere outside it closes it.
addEventListener('pointerdown', (e) => {
  if (!$('panel').classList.contains('collapsed') && !e.target.closest('#panel, .toast')) togglePanel(false);
});
// The video can start after a channel switch already moved on, or while it's a thumbnail:
// whenever it's actually playing, nothing should cover it.
video.addEventListener('playing', () => { if (state.current) theater.setVideoActive(true); });

// Filtering tens of thousands of channels on every keystroke makes typing lag on a phone.
let searchTimer = 0;
$('search').oninput = (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.query = e.target.value; applyFilter(); }, state.library.length > 2000 ? 150 : 0);
};
$('groupFilter').onchange = (e) => { state.group = e.target.value; state.seriesOpen = null; applyFilter(); };
$('favFilter').onclick = (e) => { state.favOnly = !state.favOnly; e.target.classList.toggle('on', state.favOnly); applyFilter(); };

$('loadUrl').onclick = () => {
  let u = $('m3uUrl').value.trim();
  if (!u) return;
  if (!/^[a-z]+:\/\//i.test(u)) u = `http://${u}`;
  loadPlaylistUrl(u);
};
$('m3uUrl').onkeydown = (e) => { if (e.key === 'Enter') $('loadUrl').click(); };
$('m3uFile').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const text = await file.text();
  setChannels(parseM3U(text), file.name);
  if (text.length < 2_000_000) { store.set('localText', text); setLast({ local: file.name }); }
};
$('xtLoad').onclick = () => {
  let server = $('xtServer').value.trim();
  const user = $('xtUser').value.trim(), pass = $('xtPass').value;
  if (parseXtream(server)) return loadPlaylistUrl(server); // a full get.php link pasted into the server box
  if (!server || !user) return toast('Enter server and username', true);
  if (!/^https?:\/\//i.test(server)) server = `http://${server}`;
  loadPlaylistUrl(xtreamUrl(server, user, pass));
};
// Picture-in-picture: the browser's own floating window, which stays on top of other apps.
// It's off in the video's overflow menu (disablePictureInPicture) and offered by a corner button.
async function popOut() {
  try {
    if (document.pictureInPictureElement) return await document.exitPictureInPicture();
    video.disablePictureInPicture = false;
    await video.requestPictureInPicture();
  } catch (err) {
    video.disablePictureInPicture = true;
    toast(`Can’t pop out here: ${err.message}`, true);
  }
}
// Re-hide it from the overflow menu once the pop-out closes (doing it earlier would close it).
video.addEventListener('leavepictureinpicture', () => { video.disablePictureInPicture = true; });
video.disablePictureInPicture = true;
for (const b of document.querySelectorAll('.pip-btn')) {
  b.classList.toggle('hidden', !document.pictureInPictureEnabled);
  b.onclick = (e) => { e.stopPropagation(); popOut(); };
}
$('browseBtn').onclick = () => gallery.open(state.kind, state.group || undefined);

// OMDb key for ratings: checked with one lookup before it's saved to the profile.
$('omdbKey').value = profiles.doc.omdbKey || '';
$('omdbSave').onclick = () => busy($('omdbSave'), async () => {
  const key = $('omdbKey').value.trim();
  const status = $('omdbStatus');
  if (key) {
    status.textContent = 'Checking…';
    const problem = await ratings.test(key);
    if (problem) { status.textContent = `That key didn’t work: ${problem}`; return; }
  }
  profiles.update((d) => { d.omdbKey = key; });
  status.textContent = key ? 'Saved. Ratings appear in Browse as posters come into view.' : 'Removed.';
  if (gallery.isOpen()) gallery.render();
});
$('omdbKey').onkeydown = (e) => { if (e.key === 'Enter') $('omdbSave').click(); };

$('tmdbKey').value = profiles.doc.tmdbKey || '';
$('tmdbSave').onclick = () => busy($('tmdbSave'), async () => {
  const key = $('tmdbKey').value.trim();
  const status = $('tmdbStatus');
  if (key) {
    status.textContent = 'Checking…';
    const problem = await similar.test(key);
    if (problem) { status.textContent = `That key didn’t work: ${problem}`; return; }
  }
  profiles.update((d) => { d.tmdbKey = key; });
  status.textContent = key ? 'Saved. Preview pages now show “More like this”.' : 'Removed.';
});
$('tmdbKey').onkeydown = (e) => { if (e.key === 'Enter') $('tmdbSave').click(); };
$('cfToggle').onclick = () => { settings.contentFilter.on = !settings.contentFilter.on; saveFilter(); syncFilterForm(); rebuildLibrary(); };
const saveFilter = () => {
  saveSettings();
  profiles.update((d) => { d.contentFilter = { ...settings.contentFilter }; });
  ensureLiveCoverage();
};

function syncFilterForm() {
  const cf = settings.contentFilter;
  $('cfOn').checked = cf.on;
  $('cfLive').value = cf.live;
  $('cfVod').value = cf.vod;
  $('cfUntagged').checked = cf.vodUntagged;
  $('cfMarket').value = cf.market || '';
  $('cfLocalOnly').checked = cf.localOnly !== false;
  $('cfDedupe').checked = cf.dedupe !== false;
  $('cfVodPrimary').value = cf.vodPrimary ?? '';
}
const readFilterForm = () => {
  Object.assign(settings.contentFilter, {
    on: $('cfOn').checked, live: $('cfLive').value, vod: $('cfVod').value, vodUntagged: $('cfUntagged').checked,
    market: $('cfMarket').value.trim(), localOnly: $('cfLocalOnly').checked, dedupe: $('cfDedupe').checked, vodPrimary: $('cfVodPrimary').value.trim(),
  });
  saveFilter();
  rebuildLibrary();
};
for (const id of ['cfOn', 'cfLive', 'cfVod', 'cfUntagged', 'cfMarket', 'cfLocalOnly', 'cfDedupe', 'cfVodPrimary']) $(id).onchange = readFilterForm;
syncFilterForm();

// ---------- Profile tab ----------
// A declaration (hoisted): a profile update during start-up can draw the Profile tab before this line has run
function initial(name) { return (name || '?').trim().charAt(0).toUpperCase() || '?'; }
let pairTimer = 0;

function renderProfiles() {
  const active = profiles.active();
  const st = profiles.status;
  $('pfName').textContent = active?.name || 'This device only';
  for (const el of [$('pfAvatar')]) {
    el.textContent = active ? initial(active.name) : '·';
    el.classList.toggle('local', !active);
  }
  $('pfStatus').textContent = !active
    ? 'Not synced. Create a profile or link this device to sync.'
    : (st.state === 'synced' ? `Synced ${ago(st.at)}` : st.message || 'Synced') + ` · ${profiles.doc.playlists.length} playlist${profiles.doc.playlists.length === 1 ? '' : 's'} · #${active.id.slice(0, 4)} v${active.version}`;
  $('pfActions').classList.toggle('hidden', !active);
  $('pfDanger').classList.toggle('hidden', !active);
  if (active && document.activeElement !== $('pfRename')) $('pfRename').value = active.name;

  const ul = $('pfList');
  ul.innerHTML = '';
  for (const p of [null, ...profiles.list()]) {
    const li = document.createElement('li');
    const isActive = (p?.id ?? null) === (active?.id ?? null);
    li.classList.toggle('active', isActive);
    const av = document.createElement('span');
    av.className = `avatar${p ? '' : ' local'}`;
    av.textContent = p ? initial(p.name) : '·';
    const label = document.createElement('span');
    label.className = 'grow';
    label.textContent = p ? p.name : 'This device only (not synced)';
    li.append(av, label);
    li.onclick = () => {
      if (isActive) return;
      profiles.switchTo(p?.id ?? null);
      toast(`Switched to ${p ? p.name : 'this device only'}`);
    };
    ul.append(li);
  }
}

// ---------- Account (sign in with Google) ----------
account = new Account({
  apiBase,
  profiles,
  onChange: () => renderAccount(),
  onError: (msg) => toast(msg, true),
  onLog: (kind, message, extra) => logEvent(kind, message, extra, { dedupe: false }),
});

function renderAccount() {
  $('acctBox').classList.toggle('hidden', !account.available && !account.signedIn);
  $('acctOut').classList.toggle('hidden', account.signedIn);
  $('acctIn').classList.toggle('hidden', !account.signedIn);
  const info = account.info;
  $('acctWho').textContent = account.signedIn ? `Signed in as ${info?.email || info?.name || 'your Google account'}` : '';
  if (!account.signedIn && !$('acctGoogle').childElementCount) account.renderButton($('acctGoogle'));
}
$('acctSignOut').onclick = () => {
  account.signOut();
  $('acctGoogle').innerHTML = '';
  renderAccount();
  toast('Signed out. Your profiles stay on this device.');
};

async function checkSyncAvailable() {
  const why = await profiles.available();
  $('pfUnavailable').textContent = why;
  $('pfUnavailable').classList.toggle('hidden', !why);
  for (const id of ['pfCreate', 'pfClaim', 'pfLink', 'pfSync']) $(id).disabled = !!why;
  return !why;
}

const busy = async (btn, fn) => {
  btn.disabled = true;
  try { await fn(); } catch (err) { toast(err.message, true); } finally { btn.disabled = false; }
};

$('pfCreate').onclick = () => busy($('pfCreate'), async () => {
  const name = $('pfNewName').value.trim();
  if (!name) return toast('Give the profile a name', true);
  await profiles.create(name, { copyCurrent: $('pfCopy').checked });
  $('pfNewName').value = '';
  toast(`Profile “${name}” created. Use Sync → “Link a device” to add it to your other devices.`);
});
$('pfNewName').onkeydown = (e) => { if (e.key === 'Enter') $('pfCreate').click(); };
// One box for every code: a TV's (this device sends it a profile) or another device's "Link a device" code (this
// device joins that profile). A TV's code is checked first, since it's the one people usually have in front of them.
$('pfClaim').onclick = () => busy($('pfClaim'), async () => {
  const code = $('pfClaimCode').value.trim();
  if (!code) return toast('Enter the code shown on the TV or your other device', true);
  if (await profiles.tvWaiting(code)) {
    await linkTv(code);
    $('pfClaimCode').value = '';
    return;
  }
  let name;
  try { name = await profiles.claim(code); } catch (e) {
    if (/wasn’t found/.test(e.message)) throw new Error('No TV or device is showing that code. Check it, or get a fresh one: codes last 10 minutes.');
    throw e;
  }
  $('pfClaimCode').value = '';
  toast(`This device is now linked to “${name}”`);
});
$('pfClaimCode').onkeydown = (e) => { if (e.key === 'Enter') $('pfClaim').click(); };
$('pfSync').onclick = () => busy($('pfSync'), () => profiles.sync());
$('pfLink').onclick = () => busy($('pfLink'), async () => {
  const { code, expiresIn } = await profiles.pairingCode();
  $('pfCode').textContent = `${code.slice(0, 4)} ${code.slice(4)}`;
  $('pfCodeBox').classList.remove('hidden');
  const until = Date.now() + expiresIn * 1000;
  clearInterval(pairTimer);
  const tick = () => {
    const left = Math.max(0, Math.round((until - Date.now()) / 1000));
    $('pfCodeTimer').textContent = left ? `Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} · works once` : 'Expired';
    if (!left) { clearInterval(pairTimer); $('pfCodeBox').classList.add('hidden'); }
  };
  tick();
  pairTimer = setInterval(tick, 1000);
});
$('pfRenameBtn').onclick = () => { profiles.rename($('pfRename').value); toast('Renamed'); };
$('pfSignOut').onclick = () => {
  const p = profiles.active();
  if (p && confirm(`Remove “${p.name}” from this device? It stays on your other devices.`)) { account.skip(p.token); profiles.signOut(p.id); }
};
$('pfDelete').onclick = () => busy($('pfDelete'), async () => {
  const p = profiles.active();
  if (!p || !confirm(`Delete “${p.name}” everywhere? Its playlists and favorites will be removed from all linked devices.`)) return;
  await profiles.destroy(p.id);
  await account.forget(p.token).catch(() => {});
  toast(`Deleted “${p.name}”`);
});

// ---------- Linking a TV from this device ----------
// A TV that's open on the same network (same public IP) is listed here, so linking needs no typing.
let nearbyTvs = [];
let syncOk = false;
const tvDismissed = new Set();
const fmtCode = (c) => `${c.slice(0, 4)} ${c.slice(4)}`;

async function linkTv(code) {
  if (!profiles.active()) {
    // Signed in: no questions, the TV gets the account anyway. Otherwise ask for a name.
    const name = account.signedIn ? 'Home' : prompt('The TV will share a profile with this phone, so playlists you add here show up there. Name the profile:', 'Home')?.trim();
    if (!name) return;
    await profiles.create(name, { copyCurrent: true });
  }
  const name = await profiles.tvOffer(code, { session: account.session });
  toast(account.signedIn
    ? `Sent your account to the TV. Approve it on the TV screen.`
    : `Sent “${name}” to the TV. Approve it on the TV screen.`);
  tvDismissed.add(code.toUpperCase().replace(/[^0-9A-Z]/g, ''));
  scannedTv = '';
  renderTvs();
  setTimeout(refreshTvs, 4000);
}

// Opened from the QR on a TV (/?tv=CODE): offer to link that TV straight away
let scannedTv = '';
{
  const q = new URLSearchParams(location.search).get('tv');
  if (q && /^[0-9A-Za-z]{8}$/.test(q)) {
    scannedTv = q.toUpperCase();
    history.replaceState(null, '', location.pathname); // the code is single-use; do not keep it in the address bar
  }
}

function renderTvs() {
  const ul = $('pfTvList');
  ul.innerHTML = '';
  for (const code of nearbyTvs) {
    const li = document.createElement('li');
    const av = document.createElement('span');
    av.className = 'avatar';
    av.textContent = '📺';
    const label = document.createElement('span');
    label.className = 'grow';
    label.textContent = `TV · ${fmtCode(code)}`;
    const btn = document.createElement('button');
    btn.className = 'btn';
    btn.textContent = 'Link';
    btn.onclick = () => busy(btn, () => linkTv(code));
    li.append(av, label, btn);
    ul.append(li);
  }
  $('pfTvNone').classList.toggle('hidden', !!nearbyTvs.length);
  const fresh = nearbyTvs.filter((c) => !tvDismissed.has(c));
  const code = scannedTv || fresh[0] || '';
  $('tvBanner').classList.toggle('hidden', !code);
  $('tvBanner').dataset.code = code;
  $('tvBanner').querySelector('span').textContent = scannedTv ? `📺 Link the TV showing ${fmtCode(scannedTv)}?` : '📺 A TV on your Wi-Fi is ready to link';
}

async function refreshTvs() {
  if (isTV || !syncOk) return;
  try { nearbyTvs = await profiles.tvNearby(); } catch { nearbyTvs = []; }
  renderTvs();
}
$('tvBannerLink').onclick = () => busy($('tvBannerLink'), () => linkTv($('tvBanner').dataset.code));
$('tvBannerX').onclick = () => { scannedTv = ''; for (const c of nearbyTvs) tvDismissed.add(c); renderTvs(); };
if (scannedTv) renderTvs(); // show the prompt straight away, before the nearby-TV lookup
document.querySelector('.tab[data-tab="profile"]').addEventListener('click', refreshTvs);
addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshTvs(); });


for (const b of $('displaySeg').children) {
  b.classList.toggle('active', b.dataset.display === (settings.display || 'auto'));
  b.onclick = () => {
    if (b.dataset.display === settings.display) return;
    settings.display = b.dataset.display;
    saveSettings();
    location.reload();
  };
}
for (const b of $('vodSeg').children) {
  b.classList.toggle('active', b.dataset.vod === settings.vodPlayer);
  b.onclick = () => {
    settings.vodPlayer = b.dataset.vod;
    saveSettings();
    for (const x of $('vodSeg').children) x.classList.toggle('active', x === b);
  };
}
for (const b of $('hlsSeg').children) {
  b.classList.toggle('active', b.dataset.hls === (settings.hlsEngine || 'auto'));
  b.onclick = () => {
    settings.hlsEngine = b.dataset.hls;
    saveSettings();
    setHlsPreference(settings.hlsEngine);
    for (const x of $('hlsSeg').children) x.classList.toggle('active', x === b);
    toast('Applies from the next channel you open');
  };
}
for (const b of $('bufferSeg').children) {
  b.classList.toggle('active', b.dataset.buffer === (settings.buffer || defaultBuffer));
  b.onclick = () => {
    settings.buffer = b.dataset.buffer;
    saveSettings();
    setBufferLevel(settings.buffer);
    for (const x of $('bufferSeg').children) x.classList.toggle('active', x === b);
    toast('Applies from the next channel or movie you open');
  };
}
$('displayNote').textContent = flat
  ? 'This device is using the flat player (no VR here). Choose “3D theater” for the 3D view.'
  : 'This device is using the 3D theater. “Flat player” is lighter on phones and tablets.';

$('refreshList').onclick = () => state.source && loadPlaylistUrl(state.source.url, state.source.name, { fresh: true });
$('copyLog').onclick = async () => {
  try { await navigator.clipboard.writeText($('playbackLog').textContent); toast('Playback log copied'); }
  catch { toast('Couldn’t copy. Select the text and copy it manually.', true); }
};
if ($('copyAudit')) {
  $('copyAudit').onclick = async () => {
    try { await navigator.clipboard.writeText(mask(audit.formatReport(auditContext()))); toast('Audit report copied'); }
    catch { toast('Couldn’t copy. Select the text and copy it manually.', true); }
  };
}
if ($('clearAudit')) {
  $('clearAudit').onclick = () => { audit.clear(); toast('Audit history cleared'); };
}
renderAuditLog();

for (const p of PRESETS) {
  const b = document.createElement('button');
  b.className = 'chip';
  b.textContent = p.name;
  b.onclick = () => (p.builtin ? loadBuiltinDemo() : loadPlaylistUrl(p.url, p.name));
  $('presets').append(b);
}


for (const b of $('modeSeg').children) b.onclick = () => applyMode(b.dataset.mode);
const saveProxyUrl = async () => {
  settings.proxyUrl = $('proxyUrl').value.trim();
  saveSettings();
  await detectProxy();
  toast(proxy.available ? 'Proxy connected' : 'Proxy not reachable', !proxy.available);
};
$('proxyUrl').value = settings.proxyUrl;
$('proxyUrlSave').onclick = saveProxyUrl;
$('proxyUrl').onkeydown = (e) => { if (e.key === 'Enter') saveProxyUrl(); };
for (const b of $('proxySeg').children) b.onclick = () => { settings.proxy = b.dataset.proxy; saveSettings(); renderProxyStatus(); };
for (const b of $('viewSeg').children) b.onclick = () => { setView(b.dataset.view); saveSettings(); };
for (const b of $('envSeg').children) b.onclick = () => { setEnv(b.dataset.env); saveSettings(); };
for (const key of Object.keys(SLIDERS)) $(key).oninput = (e) => { applySetting(key, +e.target.value); saveSettings(); };

const bindCheck = (id, key, fn) => { $(id).onchange = (e) => { settings[key] = e.target.checked; fn(e.target.checked); saveSettings(); }; };
bindCheck('invertDepth', 'invert', (v) => theater.screen.set('uInvert', v ? 1 : 0));
bindCheck('showDepth', 'showDepth', (v) => theater.screen.set('uShowDepth', v ? 1 : 0));
bindCheck('swapEyes', 'swap', (v) => theater.screen.set('uSwap', v ? 1 : 0));
bindCheck('ambient', 'ambient', (v) => { theater.ambientOn = v; });
bindCheck('fitWindow', 'fitWindow', (v) => theater.setFitWindow?.(v));

$('resetSettings').onclick = () => {
  Object.assign(settings, DEFAULTS);
  saveSettings();
  applyAll();
  toast('Settings reset');
};

$('prevCh').onclick = () => step(-1);
$('nextCh').onclick = () => step(1);
$('playPause').onclick = togglePlay;
$('mute').onclick = () => { video.muted = !video.muted; settings.muted = video.muted; saveSettings(); syncMute(); };
$('volume').oninput = (e) => { video.volume = +e.target.value; video.muted = false; settings.volume = video.volume; settings.muted = false; saveSettings(); syncMute(); };

addEventListener('keydown', (e) => {
  if (e.target.matches('input, select, textarea')) return;
  const k = e.key;
  if (k === 'b' || k === 'B') { if (gallery.isOpen()) gallery.close(); else if (galleryKind()) gallery.open(state.kind); return; }
  if (gallery.isOpen()) return; // its own buttons take the keys
  if (k === ' ') { e.preventDefault(); togglePlay(); }
  else if (k === 'PageDown' || k === 'ArrowDown') { e.preventDefault(); step(1); }
  else if (k === 'PageUp' || k === 'ArrowUp') { e.preventDefault(); step(-1); }
  else if (k === 'm' || k === 'M') $('mute').click();
  else if ((k === 'e' || k === 'E') && !$('episodesBtn').classList.contains('hidden')) $('episodesBtn').click();
  else if (k === 'h' || k === 'H') togglePanel();
  else if (k === '3') cycleMode();
  else if (k === 'd' || k === 'D') { $('showDepth').click(); }
  else if (k === 'f' || k === 'F') { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.(); }
  else if (k === 'v' || k === 'V') { if (!$('enterVR').disabled) $('enterVR').click(); }
});

function cycleMode() {
  const i = MODES.indexOf(state.activeMode);
  applyMode(MODES[(i + 1) % MODES.length]);
  toast(`3D mode: ${state.activeMode.toUpperCase()}`);
}

// ---------- WebXR ----------
const vrBtn = $('enterVR');
const arBtn = $('enterAR');
if (!flat) TheaterModule.Theater.support().then(({ vr, ar }) => {
  if (vr) { vrBtn.disabled = false; vrBtn.textContent = 'Enter VR'; }
  else vrBtn.title = window.isSecureContext ? 'No WebXR headset detected' : 'WebXR needs HTTPS or localhost';
  if (ar) arBtn.classList.remove('hidden');
});
const startXR = async (mode, btn) => {
  try {
    await theater.enterXR(mode);
    if (theater.renderer.xr.isPresenting) btn.textContent = 'Exit';
  } catch (err) {
    toast(`Couldn’t start XR: ${err.message}`, true);
  }
};
vrBtn.onclick = () => startXR('immersive-vr', vrBtn);
arBtn.onclick = () => startXR('immersive-ar', arBtn);
theater.onXREnd = () => { vrBtn.textContent = 'Enter VR'; arBtn.textContent = 'Passthrough'; };

if (!flat) vrPanel = new (await import('./vr-panel.js')).VRPanel(theater, {
  channels: () => state.filtered,
  current: () => state.current,
  status: () => state.panelStatus ?? state.status,
  groups: () => state.groups || [],
  group: () => state.group,
  setGroup: (g) => { state.group = g; $('groupFilter').value = g; applyFilter(); },
  play,
  next: () => step(1),
  prev: () => step(-1),
  togglePlay,
  // Seeking is for films and episodes; live TV has nothing to seek.
  seek: (sec) => { if (state.current && kindOf(state.current) !== 'live' && Number.isFinite(video.duration)) video.currentTime = Math.min(video.duration, Math.max(0, video.currentTime + sec)); },
  volume: (d) => { video.volume = Math.min(1, Math.max(0, video.volume + d)); video.muted = false; settings.volume = video.volume; settings.muted = false; saveSettings(); $('volume').value = video.volume; syncMute(); },
  playing: () => !video.paused,
  mode: () => state.activeMode,
  cycleMode,
  adjust,
  exitVR: () => theater.renderer.xr.getSession()?.end(),
});

// ---------- Boot ----------
applyAll();
renderSaved();
await detectProxy();
renderProfiles();
$('appVersion').textContent = VERSION + (window.__tunerHeadset ? ` · ${window.__tunerHeadset}` : '');
checkSyncAvailable().then((ok) => { if (ok && profiles.store) $('appVersion').textContent = `${VERSION} · sync storage: ${profiles.store === 'durable' ? 'durable object' : 'KV (fallback)'}`; syncOk = ok; if (ok) { profiles.pull(); refreshTvs(); account.init(); } });
// server.js and the Cloudflare deployment include a demo Xtream panel (proxy/xtream-demo.js).
if (proxy.available && !settings.proxyUrl) {
  const b = document.createElement('button');
  b.className = 'chip';
  b.textContent = 'Xtream demo';
  b.title = 'Built-in test panel: get.php?username=demo&password=demo';
  b.onclick = () => loadPlaylistUrl(new URL('get.php?username=demo&password=demo&type=m3u_plus', location.href).href, 'Xtream demo');
  $('presets').prepend(b);
}
const last = profiles.doc.last;
const interrupted = store.get('loadingSince', null);
if (interrupted && Date.now() - interrupted.at < 10 * 60 * 1000) {
  // The last load never finished: the page was reloaded under it, most likely out of memory.
  store.set('loadingSince', null);
  setChannels([], interrupted.name || 'Playlist', { url: interrupted.url, name: interrupted.name });
  const msg = `Loading “${interrupted.name || 'the playlist'}” didn’t finish last time; the page reloaded, probably out of memory. Tap ↻ to try again.`;
  setStatus(msg);
  toast(msg, true);
} else if (last?.url) {
  // Back on the channel you were watching straight away, while the playlist (and an Xtream panel's categories) load
  // behind it, instead of waiting on the splash for the whole list first. Films and episodes still wait (their place
  // in the list and their resume point come with it).
  const saved = reloadResume;
  if (saved?.ch?.url && saved.source === last.url && kindOf(saved.ch) === 'live') { reloadResume = null; play(saved.ch); }
  loadPlaylistUrl(last.url, last.name, { fresh: false });
}
else if (last?.local && store.get('localText', null)) setChannels(parseM3U(store.get('localText', '')), last.local);
else loadBuiltinDemo();

const vodClosedListeners = new Set(); // the TV's Movies / Shows grid wants to know when a title's page is backed out of
gallery.app.onClosed = (viaBack) => { for (const f of vodClosedListeners) f(viaBack); };

let liveOf = { lib: null, live: [] }; // o3xr.tv.live()'s copy
// Debug handle for the console.
window.o3xr = {
  theater, vrPanel, state, settings, profiles, account, gallery, ratings, similar, audit, loadPlaylist: loadPlaylistUrl,
  // What js/tv.js needs to drive the app without its phone-style chrome.
  tv: {
    video,
    audit,
    auditReport: () => mask(audit.formatReport(auditContext())),
    faultLabels: FAULT_LABELS,
    nativeVideoControls: flat && device.ios,
    play: (ch) => (kindOf(ch) === 'series' ? openSeries(ch) : play(ch)),
    togglePlay,
    goLive: () => (state.current && kindOf(state.current) === 'live' ? player.goLive() : null),
    // The mini player's ✕: stop the picture altogether (and don't reopen it on the next launch)
    stop() {
      saveProgress(true);
      player.destroy();
      state.current = null;
      try { sessionStorage.removeItem(NOW_PLAYING); localStorage.removeItem(NOW_PLAYING); } catch { /* blocked */ }
      markPlaying();
    },
    toast,
    guide,
    isFav: (id) => state.favs.has(id),
    toggleFav: (ch) => toggleFav(ch),
    // The same array until the library changes: the TV asks for it many times per key press (don't change it in place)
    live: () => {
      if (liveOf.lib !== state.library) liveOf = { lib: state.library, live: state.library.filter((c) => kindOf(c) === 'live') };
      return liveOf.live;
    },
    hasKind: (k) => state.xlib ? !!state.xlib.cats[k]?.length : state.library.some((c) => kindOf(c) === k),
    searchRevision: () => libraryRevision,
    searchAll: (kind, onProgress) => allOfKind(kind, onProgress),
    openGallery(kind) { state.kind = kind; rebuildGroups(); gallery.open(kind); },
    galleryOpen: () => gallery.isOpen(),
    source: () => state.source,
    forgetPlaylist: (url) => forgetPlaylist(url),
    cast: {
      state: () => castCtl.state,
      device: () => castCtl.deviceName,
      toggle: toggleCast,
      seekBy: (s) => castCtl.seekBy(s),
      // For the remote bar the phone shows while casting (js/tv.js)
      paused: () => castCtl.paused,
      playOrPause: () => castCtl.playOrPause(),
      volume: () => castCtl.volume,
      volumeBy: (d) => castCtl.volumeBy(d),
      onRemote: (f) => castCtl.onRemote(f),
      paint: paintCastIcon,
      icon: CAST_ICON,
      onChange: (f) => castListeners.add(f),
    },
    airplay: airplay.can ? airplay : null,
    // The TV's Movies and Shows grids
    vod: {
      categories: (kind) => gallery.app.categories(kind),
      load: (kind, id) => gallery.app.loadCategory(kind, id),
      // Same, without the full-screen loading banner (the TV loads many folders in a row and shows its own progress)
      loadQuiet: async (kind, catId) => {
        if (!state.xlib) return state.library.filter((c) => kindOf(c) === kind && c.group === catId);
        return state.xlib.items[kind].get(catId) || state.xlib.category(kind, catId);
      },
      // (v0.13.0 shipped a guess for the series folders; treat a saved copy of it as unset so the real default applies)
      primary: () => { const v = settings.contentFilter.vodPrimary ?? ''; return v === 'VOD | EN*, VOD | IMDB TOP 500, SERIES | EN*' ? FILTER_DEFAULTS.vodPrimary : v; },
      continueList: (kind) => gallery.app.continueList(kind).map((x) => x.item),
      progress: (item) => getProgress(item),
      forget: (item) => forgetProgress(item),
      title: (item) => parseTitle(item.name),
      rating: (item) => ratings.get(item),
      peek: (item) => ratings.peek(item),
      open: (item) => gallery.openDirect(item),
      // US age rating ('PG-13', 'TV-MA'…) from TMDB, cached in the profile for 30 days
      // The episodes of the show that is playing (the TV's episode chooser), or null if this is not an episode
      currentEpisodes: async () => {
        const ch = state.current;
        if (!(ch?.kind === 'episode' && ch.seriesId && state.xlib)) return null;
        const list = state.episodes?.[0]?.seriesId === ch.seriesId ? state.episodes : await state.xlib.seriesEpisodes({ seriesId: ch.seriesId, name: ch.seriesName });
        return { list, series: ch.seriesName || '' };
      },
      meta: (item) => tmdbMeta(item),
      // What is already known about a title's rating, without asking anyone (undefined if not yet): the TV reads this
      // for the whole list at once, and only looks up the rest
      metaPeek: (item) => { const r = metaRecord(item); return r ? { cert: r[0] } : undefined; },
      metaReady: () => localMetaReady,
      hasMeta: () => !!profiles.doc.tmdbKey,
      trending: (kind, items) => trendingFor(kind, items),
      // A title page's cast (TMDB, with photos) → [{ name, role, photo }], or [] without a key or a match
      cast: async (item, details = {}) => {
        if (!similar.enabled()) return [];
        const ref = await similar.tmdbId(item, { tmdb: details.tmdb || item.tmdb, imdbID: ratings.peek(item)?.imdbID });
        return ref ? (await similar.credits(ref)).map((c) => ({ ...c, photo: c.photo ? `${TMDB_IMG}w185${c.photo}` : '' })) : [];
      },
      // The show an episode belongs to, as the Shows tab lists it (its cast, genre and TMDB id), or null if not loaded
      show: (seriesId) => {
        for (const list of state.xlib?.items.series.values() || []) { const hit = list.find((x) => String(x.seriesId) === String(seriesId)); if (hit) return hit; }
        return null;
      },
      // "More like this" for a title page: TMDB's picks you have, else the same genre or folder in your library
      moreLike: (item, details = {}, onProgress) => moreLike(item, details, onProgress, { local: true }),
      trendingRanks: (kind, items) => trendingRanks(kind, items),
      // A title's page: details for a film, the episode list for a show
      details: (item) => (kindOf(item) === 'series'
        ? (state.xlib ? state.xlib.seriesEpisodes(item) : Promise.resolve([]))
        : Promise.resolve(state.xlib ? state.xlib.movieInfo(item) : {})),
      play: (item, startAt) => play(item, { startAt }),
      onClosed: (f) => vodClosedListeners.add(f),
    },
    // What is playing, for the TV's Info panel: engine, picture, whether any audio is being decoded, and notes
    streamInfo: () => ({
      playlist: state.source?.name || '',
      engine: player.lastEngine || '', via: player.lastVia || '',
      proxyKind: proxy.kind || '',
      metrics: player.metrics(),
      mediaInfo: player.mediaInfo || null,
      diagnosis: player.lastDiagnosis || null,
      w: video.videoWidth, h: video.videoHeight,
      audioBytes: video.webkitAudioDecodedByteCount, videoBytes: video.webkitVideoDecodedByteCount,
      muted: video.muted, volume: video.volume, warnings: [...playWarnings], log: player.report.slice(-40),
    }),
    altLiveEngine: () => {
      const ch = state.current;
      if (!ch || kindOf(ch) !== 'live') return '';
      const all = streamCandidates(ch);
      if (player.lastEngine === 'mpegts' && window.Hls?.isSupported?.() && all.some((c) => isHls(c.hint || c.src))) return 'hlsjs';
      if (player.lastEngine === 'hlsjs' && window.mpegts?.getFeatureList?.().mseLivePlayback && all.some((c) => !isHls(c.hint || c.src))) return 'mpegts';
      return '';
    },
    switchLiveEngine: async (engine) => {
      const ch = state.current;
      if (!ch || kindOf(ch) !== 'live' || !engine) return false;
      const all = streamCandidates(ch);
      const wantHls = engine === 'hlsjs';
      const ordered = [...all].sort((a, b) => (wantHls ? isHls(b.hint || b.src) - isHls(a.hint || a.src) : isHls(a.hint || a.src) - isHls(b.hint || b.src)));
      logEvent('play', `↻ switching ${ch.name} to ${engine}`, { playlist: state.source?.name || null, engine }, { dedupe: false });
      const ok = await player.load(ordered, { live: true, keepReport: true, engine }).catch(() => false);
      logEvent('play', `${ok ? '✓ switched' : '✗ switch failed'} ${ch.name} → ${engine}`, { playlist: state.source?.name || null, engine, via: player.lastVia || null }, { dedupe: false });
      return ok;
    },
    // A Matroska file the built-in player plays without sound (E-AC-3, DTS…): play it through the MKV remuxer, which
    // converts that audio. Falls back to the built-in player if the remuxer cannot take it. → true if sound should work
    fixAudio: async () => {
      const ch = state.current;
      if (!ch || !/\.mkv(\?|$)/i.test(ch.url) || player.lastEngine === 'mkv') return false;
      const at = video.currentTime;
      import('./audio-transcode.js').then((t) => t.warmUp((l) => player.log(l))).catch(() => {}); // start the decoder download now, in parallel
      const ok = await player.switchEngine('mkv', at, { forceTranscode: true }).catch(() => false); // the built-in player just proved it cannot decode this audio
      if (ok) { try { localStorage.setItem('tuner.convertAudio', '1'); } catch { /* fine */ } } // remember: this device needs it
      else await player.switchEngine('native', at).catch(() => {});
      return !!ok;
    },
    // Reads the first bytes of the stream and says what is in it (container, video and audio codecs).
    // For active live streams, reuse the playing engine's metadata so 1-connection panels aren't hit twice.
    probeStream: async () => {
      const ch = state.current;
      if (!ch) return { error: 'No stream address' };
      if (kindOf(ch) === 'live' && player.lastEngine && video.readyState >= 2 && !video.error) {
        const mi = player.mediaInfo;
        const streams = [
          mi?.videoCodec && `${mi.videoCodec} video`,
          mi?.audioCodec && `${mi.audioCodec} audio`,
          mi?.fps > 0 && `${Math.round(mi.fps * 10) / 10} fps source`,
        ].filter(Boolean);
        return {
          text: '', status: 200, error: '',
          container: mi?.container || (player.lastEngine === 'hlsjs' ? 'HLS' : 'MPEG-TS'),
          streams: streams.length ? streams : ['live stream'],
          problems: [],
        };
      }
      const src = streamCandidates(ch)[0]?.src;
      if (!src) return { error: 'No stream address' };
      const p = await probe(src);
      const clean = (t) => String(t || '').replace(/\?[^\s·]*/g, '?…'); // no login tokens on screen
      return {
        text: clean(describeProbe(p)), status: p.status, error: p.error || '',
        container: p.content?.kind || '', streams: p.content?.streams?.length ? p.content.streams : p.content?.codecs || [],
        problems: p.content?.problems || [],
      };
    },
    // Audio and caption choices for what is playing. Only what the stream really carries is listed.
    tracks: () => {
      const hls = player.hls, v = video, audio = [], text = [];
      if (hls?.audioTracks?.length > 1) hls.audioTracks.forEach((t, i) => audio.push({ key: `h${i}`, label: t.name || t.lang || `Track ${i + 1}`, on: hls.audioTrack === i }));
      else if (v.audioTracks?.length > 1) [...v.audioTracks].forEach((t, i) => audio.push({ key: `n${i}`, label: t.label || t.language || `Track ${i + 1}`, on: t.enabled }));
      const hasHlsText = !!hls?.subtitleTracks?.length;
      if (hasHlsText) hls.subtitleTracks.forEach((t, i) => text.push({ key: `h${i}`, label: t.name || t.lang || `Subtitles ${i + 1}`, on: hls.subtitleTrack === i }));
      [...v.textTracks].forEach((t, i) => {
        if (t.kind !== 'captions' && !(t.kind === 'subtitles' && !hasHlsText)) return; // hls.js's own subtitle tracks are listed above
        text.push({ key: `n${i}`, label: t.label || t.language || (t.kind === 'captions' ? `Captions ${i + 1}` : `Subtitles ${i + 1}`), on: t.mode === 'showing' });
      });
      return { audio, text };
    },
    setAudio: (key) => {
      const i = +key.slice(1);
      if (key[0] === 'h' && player.hls) player.hls.audioTrack = i;
      else if (video.audioTracks) [...video.audioTracks].forEach((t, k) => { t.enabled = k === i; });
    },
    setText: (key) => { // 'off', 'h<i>' (hls.js subtitle track) or 'n<i>' (a text track on the video, e.g. CEA-608 captions)
      // Remembered: captions stay on (in the same language where there's a choice) for the next channel or film too
      const t = key === 'off' ? null : key[0] === 'h' ? player.hls?.subtitleTracks?.[+key.slice(1)] : video.textTracks[+key.slice(1)];
      store.set('captions', t ? { on: true, lang: t.lang || t.language || '' } : { on: false });
      applyText(key);
    },
    // The Captions choice was changed elsewhere (or tracks just appeared): what's listed now, for repainting the bar
    onTracks: (f) => trackListeners.add(f),
    // An Xtream playlist's account: { status, expires, active, max } (streams in use and the limit). Reading it doesn't
    // count as a stream. null for playlists that aren't Xtream accounts; throws if the panel has no account API. Kept 15 s
    // so opening the list repeatedly doesn't hammer the panels.
    account: async (url) => {
      const xt = url && parseXtream(url);
      if (!xt) return null;
      const hit = accountCache.get(url);
      if (hit && Date.now() - hit.at < 15000) return hit.p;
      const p = xtreamAccount(xt, proxyPlan(xt.server) === 'direct' ? undefined : proxied);
      accountCache.set(url, { at: Date.now(), p });
      p.catch(() => accountCache.delete(url));
      return p;
    },
    // Does this playlist really stream? Opens ESPN (else the most watched network it has) the way the player would and
    // closes it as soon as video arrives. One test at a time, so one-stream accounts are never asked for two.
    // Resolves { account?, results: [{ channel, ok, status, why, ms, via }], skipped? }.
    testPlaylist: (url, onStep) => (healthQueue = healthQueue.catch(() => {}).then(() => testPlaylist(url, onStep))),
    // Rotten Tomatoes score and poster for a film title (undefined while it is being looked up)
    rating: (title) => ratings.get({ name: title, kind: 'movie' }),
    onRating: (f) => ratingListeners.add(f),
    forgetCopies: () => Promise.all(profiles.doc.playlists.map((p) => cacheDelete(playlistKey(p.url)))),
  },
};
if (!(flat && device.ios)) video.controls = false; // elsewhere the TV interface draws a small overlay
dispatchEvent(new Event('o3xr-ready'));

// Classic page → Tuner view
