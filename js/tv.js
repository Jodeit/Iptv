// The TV interface. Only active inside the Android TV app, whose WebView adds "TunerTV" to the
// user agent; everywhere else this file does nothing. The phone UI's chrome (top bar, drawer,
// guide, pop-out player) is hidden there and replaced by three things:
//
//   Player   the video, full screen, nothing on top. Up opens playback controls.
//   Home     one screen on the left, video still playing on the right: tabs Live | Movies | Shows |
//            Settings; Live toggles between On Now and the provider's channel list. Settings is one page of
//            sections (Playlists, Playback, Profiles…), listed where Live lists its categories.
//   Setup    shown when no profile/playlist: a phone on the same Wi-Fi sends its profile (js/profiles.js).
//
// Remote:  Player: Up opens controls (then Guide on live TV), OK toggles playback, ◀▶ skip 10 s on VOD.
//          On live TV, ◀ opens the guide and ▼ the channel list over the picture (with the now / next bar).
//          Home: arrows move, OK plays, hold OK = favorite, Back returns to the picture.
//          Back on the picture leaves the app.

import { kindOf } from './filter.js';
import { genreOf, GENRES } from './genre.js';
import * as sports from './sports.js';
import { qualityOf } from './normalize.js';
import { tuningOverlayState } from './stream.js';
import { VERSION } from './version.js';
import { logEvent, trace } from './telemetry.js';
import { createSearchIndex, normalizeSearchText } from './search.js';
import { TV_WALLS, TV_WALL_DEFAULT, hexToHsl, hslToHex, isDarkWall } from './tv-wall.js';
import { byPopularity, networkKey, viewers } from './popular.js';
import { installBackToMenu } from './back-nav.js';
import { leftText, progressOf, scheduleFor, nearestCorner, nextCorner } from './schedule.js';

if (/TunerTV/.test(navigator.userAgent) || window.__tunerWeb) initTV();

function initTV() {
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const O = () => window.o3xr;
  // Safe before the app has started (window.o3xr is set a moment after this file runs): timers call these early.
  const P = () => O()?.profiles;
  const T = () => O()?.tv;
  const host = location.host;
  // One formatter, made once: toLocaleTimeString with options builds a new one on every call, which is slow on a TV and
  // the guide formats hundreds of times per key press
  const CLOCK = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' });
  const fmtClock = (t) => CLOCK.format(t);
  const fmtDur = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return `${h ? h + ':' : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(s % 60).padStart(2, '0')}`; };
  const html = document.documentElement;
  const WEB = !!window.__tunerWeb; // Tuner view in a browser (iPhone, iPad): touch instead of a remote
  // Quest Browser: a pointer (the controller's ray) instead of touch. The trigger clicks, the thumbstick scrolls.
  const QB = WEB && window.__tunerHeadset === 'headset-browser';
  let nativeAppleControls = false;
  html.classList.add('tv');
  // index.html already set tv + tv-booting before first paint (a splash, so the phone UI never flashes). Lift
  // it once there is something to show: the setup screen, Home, or a picture.
  const ready = () => html.classList.remove('tv-booting');
  setTimeout(ready, 8000);

  // ---------- DOM ----------
  const osd = el('div', 'tv-osd hidden');
  osd.id = 'tvOsd';
  osd.innerHTML = '<img class="osd-logo" alt=""><div class="osd-main"><div class="osd-ch"></div><div class="osd-name"></div><div class="osd-sub"></div><div class="osd-bar"><u></u></div><div class="osd-times"></div><p class="osd-desc"></p></div><div class="osd-next"></div><div class="osd-hint"></div>';
  // Quick channel list over the picture (▼ while watching live TV): the playing channel's folder, zapping in place
  const zap = el('div', 'tv-zap hidden');
  zap.innerHTML = '<div class="zap-head"></div><div class="zap-list"></div><div class="zap-foot"></div>';
  const home = el('div', 'tv-home hidden');
  home.id = 'tvHome';
  home.innerHTML = '<div class="tvh-panel"><div class="tvh-tabs"></div><div class="tvh-main"><div class="tvh-chips"></div><div class="tvh-body"></div></div><div class="tvh-info hidden"></div></div>';
  // TV: one line across the top of every tab, the wordmark in the left corner, the clock in the right, and the menu
  // floating between them as a small pill that opens up when you go to it (mtivi-style)
  if (!WEB) {
    const top = el('div', 'tvh-topbar', `<span class="tvh-brand"><img class="tvh-mark" src="img/wordmark.svg" alt="Tuner"><span class="tvh-brand-ver">v${esc(VERSION)}</span></span><span class="tvh-clock"><b></b><small></small></span>`);
    home.prepend(top);
    const tick = () => {
      const now = new Date();
      top.querySelector('.tvh-clock b').textContent = now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      top.querySelector('.tvh-clock small').textContent = now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
    };
    tick(); setInterval(tick, 15000);
  }
  const setup = el('div', 'tv-setup hidden');
  setup.id = 'tvSetup';
  setup.innerHTML = '<div class="tvs-card"><div id="tvsBody"></div><div class="tvs-actions"><button id="tvsSkip" class="btn ghost">Skip for now</button></div><div class="tvs-ver">Tuner ' + VERSION + '</div></div>';
  const detail = el('div', 'tv-detail hidden');
  detail.id = 'tvDetail';
  const controls = el('div', 'tv-controls hidden');
  controls.id = 'tvControls';
  document.body.append(osd, zap, home, setup, detail, controls);
  // Settings: the classic drawer's controls (index.html, wired up by js/main.js) are moved, group by group, into the
  // Settings tab, so there is one settings page instead of a menu that opened another one. A group waits here,
  // hidden but still in the document (main.js looks its controls up by id), while its section isn't showing.
  const setPark = el('div', 'set-park');
  setPark.hidden = true;
  document.body.append(setPark);
  for (const g of document.querySelectorAll('#panel .set-group:not(.set-group .set-group)')) setPark.append(g);
  if (!WEB) $('sgFile').hidden = true; // no file picker on a TV
  const tabsEl = home.querySelector('.tvh-tabs'), chipsEl = home.querySelector('.tvh-chips'), bodyEl = home.querySelector('.tvh-body'), infoEl = home.querySelector('.tvh-info');

  // ---------- State ----------
  let menuViaBack = false;     // the menu on screen was opened by Back from the picture
  let tab = 'live';            // 'live' | 'phone' (Settings) | 'vod' (Movies and Shows) | 'search'
  let setSec = 'playlists';    // the Settings section showing
  let group = '';              // '' = all, FAV = favorites, else a group name
  const FAV = '\u0000fav';
  let searchQuery = '', searchSubmitted = false, searchPending = [], searchErrors = [], searchProgress = '';
  let searchResults = [], searchRestoreI = null, searchRun = 0, searchCatalogSig = '';
  let searchPools = new Map(), searchLoads = new Map(), searchRowsEl = null, searchInputTimer = 0, searchAutoTimer = 0;
  const emptySearchPool = [];
  let searchIndex = null, searchIndexSignature = '', searchIndexMoviePool = null, searchIndexSeriesPool = null;
  let searchIndexMovieCategories = '', searchIndexSeriesCategories = '';
  const searchSignature = () => String(T().searchRevision?.() ?? T().source()?.url ?? '');
  function resetSearchCatalogs() {
    const sig = searchSignature();
    if (sig === searchCatalogSig) return;
    searchCatalogSig = sig;
    searchPools = new Map();
    searchLoads = new Map();
    searchIndex = null;
  }
  function searchPool(kind, onProgress) {
    resetSearchCatalogs();
    if (searchPools.has(kind)) return Promise.resolve(searchPools.get(kind));
    if (searchLoads.has(kind)) return searchLoads.get(kind);
    const request = T().searchAll(kind, onProgress).then((items) => {
      if (searchSignature() === searchCatalogSig) searchPools.set(kind, items || []);
      return items || [];
    }).finally(() => {
      if (searchLoads.get(kind) === request) searchLoads.delete(kind);
    });
    searchLoads.set(kind, request);
    return request;
  }
  // Search is ready before you type: the full movie and show lists load (from the saved copy when there is one)
  // and the index is built in idle time. On the TV with something playing that waits for the Search tab, so the
  // download never competes with the picture.
  let warmSig = '', warmTimer = 0;
  function warmSearch(now = false) {
    const sig = searchSignature();
    if (!sig || sig === warmSig) return;
    if (!now && !WEB) return;
    clearTimeout(warmTimer);
    warmTimer = setTimeout(() => {
      if (document.hidden || (!now && !WEB)) return;
      const idle = (fn) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 3000 }) : setTimeout(fn, 50));
      idle(async () => {
        if (searchSignature() !== sig || warmSig === sig) return;
        const kinds = ['movie', 'series'].filter((k) => T().hasKind(k));
        if (!kinds.length && !liveAll().length) return; // the playlist is still arriving
        warmSig = sig;
        for (const kind of kinds) {
          try { await searchPool(kind); } catch { warmSig = ''; return; } // try again next time
          if (searchSignature() !== sig) return;
        }
        idle(() => { ensureSearchIndex(); if (tab === 'search' && searchQuery.trim()) drawSearchResults(); });
      });
    }, now ? 0 : 4000);
  }
  function matchingSearchResults(query) {
    if (!normalizeSearchText(query)) return [];
    const indexBuildMs = ensureSearchIndex();
    const started = performance.now();
    searchResults = searchIndex.search(query).map(({ item }) => item);
    const durationMs = Math.round(performance.now() - started);
    if (durationMs + indexBuildMs >= 150) {
      logEvent('perf', 'TV search filter', {
        durationMs,
        indexBuildMs,
        catalogSize: searchIndex.size,
        resultCount: searchResults.length,
        queryLength: String(query).length,
      }, { dedupe: false });
    }
    return searchResults;
  }
  function ensureSearchIndex() {
    resetSearchCatalogs();
    const moviePool = searchPools.get('movie') || emptySearchPool;
    const seriesPool = searchPools.get('series') || emptySearchPool;
    const movieSelection = vodCategorySelection('movie');
    const seriesSelection = vodCategorySelection('series');
    const movieCategorySignature = movieSelection.categories.map(({ c }) => String(c.id)).join('\u0000');
    const seriesCategorySignature = seriesSelection.categories.map(({ c }) => String(c.id)).join('\u0000');
    let indexBuildMs = 0;
    if (!searchIndex || searchIndexSignature !== searchCatalogSig || searchIndexMoviePool !== moviePool || searchIndexSeriesPool !== seriesPool ||
      searchIndexMovieCategories !== movieCategorySignature || searchIndexSeriesCategories !== seriesCategorySignature) {
      const started = performance.now();
      const movieCategoryIds = new Set(movieSelection.categories.map(({ c }) => String(c.id)));
      const seriesCategoryIds = new Set(seriesSelection.categories.map(({ c }) => String(c.id)));
      const visibleMovies = moviePool.filter((item) => movieCategoryIds.has(String(item.catId ?? item.group)));
      const visibleSeries = seriesPool.filter((item) => seriesCategoryIds.has(String(item.catId ?? item.group)));
      searchIndex = createSearchIndex([...liveAll(), ...visibleMovies, ...visibleSeries], {
        titleOf: (item) => kindOf(item) === 'live' ? (item.clean || cleanName(item.name)) : (T().vod.title(item).title || item.name),
        fieldsOf: (item) => [item.name, item.group, item.genre, item.cast, item.director, item.year],
        dynamicFieldsOf: (item) => {
          if (kindOf(item) !== 'live') return [];
          const nn = T().guide.peek(item);
          return [nn?.now?.title, nn?.next?.title];
        },
      });
      indexBuildMs = Math.round(performance.now() - started);
      searchIndexSignature = searchCatalogSig;
      searchIndexMoviePool = moviePool;
      searchIndexSeriesPool = seriesPool;
      searchIndexMovieCategories = movieCategorySignature;
      searchIndexSeriesCategories = seriesCategorySignature;
    }
    return indexBuildMs;
  }
  // The Live tab toggles between provider channels and what's airing now (Sports, Movies, News…).
  // Remembered once you pick a view; until then On Now is the default when the provider has a guide.
  let viewChosen = false;
  let view = (() => { try { const v = localStorage.getItem('tvView'); if (v === 'now' || v === 'channels') { viewChosen = true; return v; } } catch { /* fine */ } return 'now'; })();
  const autoView = () => { if (!viewChosen) view = T().guide.available() ? 'now' : 'channels'; };
  let genre = '';              // '' = everything on now
  let dismissed = false, running = false, abort = null, liveCode = null;
  const isOpen = { home: () => !home.classList.contains('hidden'), setup: () => !setup.classList.contains('hidden'), gallery: () => !!O()?.tv.galleryOpen(), detail: () => !detail.classList.contains('hidden'), controls: () => !controls.classList.contains('hidden') };
  const screen = () => (isOpen.setup() ? 'setup' : isOpen.detail() ? 'detail' : isOpen.controls() ? 'controls' : isOpen.gallery() ? 'gallery' : isOpen.home() ? 'home' : 'player');
  const isVod = () => { const c = O()?.state.current; return !!c && kindOf(c) !== 'live'; };

  // ---------- Channel list helpers ----------
  // Providers pad names with '######' banners and the like; show them tidied, keep the real name for playback.
  const cleanName = (n) => String(n || '').replace(/^[#*=\-_\s]+|[#*=\-_\s]+$/g, '').replace(/\s{2,}/g, ' ') || String(n || '');
  const liveAll = () => T().live();
  const groups = () => [...new Set(liveAll().map((c) => c.group).filter(Boolean))];
  const visibleList = () => {
    if (view === 'now') {
      computeNow();
      if (genre === SCORES) return [...scoreData.map((x) => x.ch), dayBtn]; // the last tile asks for tomorrow
      return liveSorted(nowData.filter((x) => !genre || x.genre === genre).map((x) => x.ch));
    }
    const all = liveAll();
    if (group === FAV) return liveSorted(all.filter((c) => T().isFav(c.id)));
    return liveSorted(group ? all.filter((c) => c.group === group) : all);
  };
  // Live order, picked with the Sort chip: most-watched networks first (published ratings, see popular.js), the
  // playlist's own channel numbers, or A to Z
  const LIVE_SORTS = [['popular', 'Popular'], ['number', 'Number'], ['az', 'A to Z']];
  let liveSort = (() => { try { const v = localStorage.getItem('tvLiveSort'); if (LIVE_SORTS.some(([k]) => k === v)) return v; } catch { /* fine */ } return 'popular'; })();
  // Sorting every channel is slow on a TV, so the whole list is sorted once per library and sort, and a group or the
  // guide's picks are taken from it in that order
  let sortedOf = { all: null, sort: '', out: [] };
  function liveSorted(list) {
    if (liveSort === 'number') return list;
    const all = liveAll();
    if (sortedOf.all !== all || sortedOf.sort !== liveSort) sortedOf = { all, sort: liveSort, out: sortBy(all) };
    if (list === all) return sortedOf.out;
    if (list.length < 400) return sortBy(list);
    const keep = new Set(list);
    return sortedOf.out.filter((c) => keep.has(c));
  }
  function sortBy(list) {
    const name = (c) => (c.clean || c.name || '').toLowerCase();
    return liveSort === 'az' ? [...list].sort((a, b) => name(a).localeCompare(name(b))) : byPopularity(list);
  }
  // ---------- What's on now ----------
  // Every live channel that has a current programme, tagged with its kind. Rebuilt on demand and every few
  // seconds while the guide is still arriving; classification is a handful of regexes per channel.
  let nowData = [], nowMap = new Map(), nowAt = 0;
  const genreMemo = new WeakMap(); // programme → { ch, genre }
  function computeNow(force = false) {
    if (!force && Date.now() - nowAt < 2500) return;
    nowAt = Date.now();
    const g = T().guide, t = nowAt, out = [];
    for (const ch of liveAll()) {
      const nn = g.peek(ch, t);
      if (!nn?.now) continue;
      // Classifying is a dozen regexes per programme: remember it per programme, so opening Live again is cheap
      let gm = genreMemo.get(nn.now);
      if (!gm || gm.ch !== ch) genreMemo.set(nn.now, gm = { ch, genre: genreOf(nn.now, ch).genre });
      const genre = gm.genre;
      const x = { ch, p: nn.now, nx: nn.next, genre };
      if (genre === 'Sports') { sports.want(sports.leagueOf(nn.now)); x.sp = sports.match(ch, nn.now); }
      out.push(x);
    }
    nowData = out;
    nowMap = new Map(out.map((x) => [x.ch, x]));
    // Scoreboard: one entry per game, on the channel of yours that carries it (live, later today, finished, and
    // tomorrow's once asked for). The entry is a copy of the channel (so the tile can say which game it is);
    // playing it plays the real channel.
    const best = new Map();
    for (const ch of liveAll()) {
      for (const g of sports.gamesFor(ch)) {
        if (g.when === 'tomorrow' && !showTomorrow) continue;
        // Only where the channel's own guide agrees (a network carrying several games shows each on the right feed)
        // Live and finished games are checked against what's on now, since that's what playing the tile shows
        const p = g.when === 'tomorrow' ? null : T().guide.peek(ch, g.when === 'live' || g.when === 'final' ? t : g.start + 60_000)?.now;
        if (g.when !== 'tomorrow' && !sports.confirms(ch, g, p)) continue;
        // The same game can be on two of your channels ("ESPN" and "ESPN 1"): keep one, preferring a guide that names
        // the teams, then the numbered feed
        const rank = (p && sports.mentions(g, p) > 0 ? 10 : 0) + (/\b1$/.test(ch.clean || cleanName(ch.name)) ? 2 : 1);
        const had = best.get(g.key);
        if (!had || rank > had.rank) best.set(g.key, { ch, g, rank });
      }
    }
    // A channel shows one live game: with several (a regional network carrying two NHL games) keep the one its guide
    // names; if it names none of them, none is certain there
    const liveOn = new Map();
    for (const [k, x] of best) if (x.g.when === 'live') { if (!liveOn.has(x.ch.id)) liveOn.set(x.ch.id, []); liveOn.get(x.ch.id).push(k); }
    for (const keys of liveOn.values()) {
      if (keys.length < 2) continue;
      const named = keys.filter((k) => best.get(k).rank >= 10);
      for (const k of keys) if (!(named.length === 1 && named[0] === k)) best.delete(k);
    }
    // Every game shows; one that none of your channels is really showing is just the score (playing it says so)
    for (const g of sports.allGames()) {
      if (best.has(g.key) || (g.when === 'tomorrow' && !showTomorrow)) continue;
      best.set(g.key, { ch: { id: `game:${g.key}`, name: 'Not on your channels', clean: 'Not on your channels', group: '', _none: true }, g, rank: -1 });
    }
    const order = { live: 0, later: 1, final: 2, tomorrow: 3 };
    scoreData = [...best.values()].map(({ ch, g }) => ({
      g,
      ch: Object.create(ch, { _game: { value: g }, _real: { value: ch }, _gkey: { value: `${ch.id}|${g.key}` }, _sect: { value: '', writable: true } }),
    }));
    // A section per league (NFL, College Football, NBA, Men's College Basketball…), grouped by sport
    scoreData.sort((a, b) => a.g.sport.localeCompare(b.g.sport) || a.g.leagueRank - b.g.leagueRank || order[a.g.when] - order[b.g.when] || (!!a.ch._none - !!b.ch._none) || (a.g.when === 'final' ? b.g.start - a.g.start : a.g.start - b.g.start));
    scoreData.forEach((x, k) => { x.ch._sect = k === 0 || scoreData[k - 1].g.league !== x.g.league ? x.g.league : ''; });
  }
  let scoreData = [], scoreSig = '', showTomorrow = false;
  const dayBtn = { _day: true, id: '__day', name: '' };
  const SCORES = '__scores';
  // A scoreboard arrived: swap "College Football" for the game in the rows already on screen
  let liveSportsTimer = 0;
  sports.onChange(() => {
    if (view !== 'now' || !isOpen.home() || document.hidden) return;
    clearTimeout(liveSportsTimer);
    liveSportsTimer = setTimeout(() => {
      if (view !== 'now' || !isOpen.home() || document.hidden) return;
      computeNow(true);
      if (scoreView()) { // scores changed: redraw the tiles, keeping your place
        const sig = scoreData.map((x) => x.ch._gkey + x.g.status).join('|');
        if (sig === scoreSig) return;
        scoreSig = sig;
        const at = document.activeElement?.closest?.('.tvh-row')?.dataset.i;
        if (!chipsEl.contains(document.activeElement)) renderChips();
        renderBody(false);
        if (at !== undefined) bodyEl.querySelector(`.tvh-row[data-i="${at}"]`)?.focus();
        return;
      }
      for (const row of bodyEl.querySelectorAll('.tvh-row')) {
        const ch = listCache[+row.dataset.i], it = ch && nowMap.get(ch);
        if (!it) continue;
        if (!row.classList.contains('game')) row.querySelector('b').textContent = titleOf(it);
        paintRow(row, ch);
      }
      const f = document.activeElement?.closest?.('.tvh-row');
      if (f) paintInfo(listCache[+f.dataset.i]);
    }, 250);
  });
  const onRatingArrived = (item) => {
    if (isOpen.detail() && dItem && (!item || item.id === dItem.id)) paintDetail();
    if (tab === 'vod' && isOpen.home()) {
      for (const row of bodyEl.querySelectorAll('.tvh-row.vod')) { const it = listCache[+row.dataset.i]; if (it && (!item || it.id === item.id)) fillVod(row, it); }
      return;
    }
    if (!posterView() || !isOpen.home()) return;
    for (const row of bodyEl.querySelectorAll('.tvh-row.movie')) paintRow(row, listCache[+row.dataset.i]);
  };
  setInterval(() => { if (view === 'now' && isOpen.home()) for (const x of nowData) if (x.genre === 'Sports') sports.want(sports.leagueOf(x.p)); }, 60000);
  const nowCounts = () => { const m = new Map(); for (const x of nowData) m.set(x.genre, (m.get(x.genre) || 0) + 1); return m; };
  // One big request for the whole lineup when the provider offers it, else a slow background crawl.
  const syncGuidePause = () => T()?.guide?.setBackgroundPaused?.(!isOpen.home());
  function ensureGuide() {
    const g = T().guide;
    if (!g.available()) return;
    syncGuidePause();
    if (g.source?.xtream) g.loadBulk(liveAll());
    else if (liveAll()[0]) g.nowNext(liveAll()[0]); // XMLTV playlists: starts the file download
  }
  function guideStatus() {
    const g = T().guide, n = nowData.length, total = liveAll().length, pr = g.progress();
    if (!g.available()) return 'This provider has no programme guide.';
    if (pr.state === 'loading') return 'Reading the guide…';
    if (pr.state === 'crawling') return `Reading the guide… ${Math.round((pr.done / Math.max(1, pr.total)) * 100)}%`;
    return n ? `${n.toLocaleString()} of ${total.toLocaleString()} channels have guide data` : 'No guide data yet.';
  }

  function surf(dir) {
    const list = visibleList();
    if (!list.length) return;
    const i = list.indexOf(O().state.current);
    T().play(list[(i + dir + list.length) % list.length]);
  }

  // ---------- Casting: this screen is the TV's guide and remote ----------
  // While a Chromecast or an Apple TV (AirPlay) plays, picking a channel sends it to the TV and the guide stays open
  // here, with a bar at the bottom for what is on, play/pause, channel or skip, the TV's volume, and stop casting.
  // Both have the same surface in js/main.js (o3xr.tv.cast and o3xr.tv.airplay); rc() is whichever one is playing.
  const rc = () => [T()?.cast, T()?.airplay].find((r) => r?.state() === 'connected');
  // A picture is playing on this page itself (so the play and skip buttons, and the remote bar, are about it)
  const localPicture = () => { const v = T()?.video; return !!v && !!O()?.state.current && !!(v.currentSrc || v.src) && v.readyState >= 2 && !v.ended && !v.webkitCurrentPlaybackTargetIsWireless; };
  const casting = () => !!rc();
  const castBar = el('div', 'cast-bar hidden');
  castBar.innerHTML = '<img class="cb-logo" alt="" referrerpolicy="no-referrer"><div class="cb-main"><small class="cb-dev"></small><b class="cb-name"></b><small class="cb-now"></small></div>'
    + '<div class="cb-btns"><button data-a="back"></button><button data-a="play" class="cb-play"></button><button data-a="fwd"></button>'
    + '<span class="cb-vol"><button data-a="voldown" aria-label="TV volume down">−</button><small class="cb-level"></small><button data-a="volup" aria-label="TV volume up">+</button></span>'
    + '<button data-a="stop" class="cb-stop" aria-label="Stop casting" title="Stop casting">✕</button></div>';
  document.body.append(castBar);
  const setBtn = (a, label, aria) => { const b = castBar.querySelector(`[data-a="${a}"]`); b.textContent = label; b.setAttribute('aria-label', aria); b.title = aria; };
  function paintCastBar() {
    const cast = rc(), on = WEB && !!cast && !localPicture();
    castBar.classList.toggle('hidden', !on);
    html.classList.toggle('cast-remote', on);
    if (!on) return;
    const c = O().state.current, live = !c || kindOf(c) === 'live';
    castBar.querySelector('.cb-dev').textContent = `On ${cast.device()}`;
    castBar.querySelector('.cb-name').textContent = c ? (c.clean || cleanName(c.name)) : 'Pick a channel to watch on the TV';
    const nn = c && live && T().guide.nowNext(c);
    castBar.querySelector('.cb-now').textContent = nn?.now ? `${nn.now.title} · until ${fmtClock(nn.now.stop)}` : '';
    const logo = castBar.querySelector('.cb-logo');
    if (c?.logo) { if (logo.getAttribute('src') !== c.logo) logo.src = c.logo; } else logo.removeAttribute('src');
    if (live) { setBtn('back', '⏮', 'Previous channel'); setBtn('fwd', '⏭', 'Next channel'); } else { setBtn('back', '↺10', 'Back 10 seconds'); setBtn('fwd', '30↻', 'Forward 30 seconds'); }
    for (const a of ['back', 'play', 'fwd']) castBar.querySelector(`[data-a="${a}"]`).disabled = !c;
    setBtn('play', cast.paused() ? '▶' : '⏸', cast.paused() ? 'Play' : 'Pause');
    setBtn('stop', '✕', cast.stopLabel || 'Stop casting');
    const v = cast.volume();
    castBar.querySelector('.cb-vol').classList.toggle('hidden', v == null);
    if (v != null) castBar.querySelector('.cb-level').textContent = `${Math.round(v * 100)}`;
  }
  castBar.addEventListener('click', (e) => {
    const a = e.target.closest?.('button')?.dataset.a, cast = rc();
    if (!a || !cast) return;
    const c = O().state.current, live = !c || kindOf(c) === 'live';
    if (a === 'play') cast.playOrPause();
    else if (a === 'back' || a === 'fwd') {
      if (live) { surf(a === 'back' ? -1 : 1); markRowsPlaying(); } else cast.seekBy(a === 'back' ? -10 : 30);
    } else if (a === 'voldown' || a === 'volup') cast.volumeBy(a === 'volup' ? 0.05 : -0.05);
    else if (a === 'stop') cast.toggle(); // the picture carries on here, from where the TV got to
    setTimeout(paintCastBar, 0);
  });
  // The rows' "playing" mark, after a channel changed without Home closing
  function markRowsPlaying() {
    const cur = O().state.current;
    for (const r of bodyEl.querySelectorAll('.tvh-row[data-i]')) { const ch = listCache[+r.dataset.i]; r.classList.toggle('playing', !!ch && (ch === cur || ch._real === cur)); }
    paintCastBar();
  }
  // A channel picked from Home: to the TV with the guide left open while casting, else Home closes onto the picture.
  function playFromHome(ch) {
    if (ch?._none) { T().toast('None of your channels is showing this game'); return; }
    if (WEB && casting()) { T().play(ch._real || ch); markRowsPlaying(); return; }
    // The three-pane guide: the first press plays the channel in the window, a second press on it goes full screen
    const real = ch._real || ch, cur = O().state.current;
    rememberLaunch(real);
    const same = !!cur && (cur === real || cur.id === real.id) && html.classList.contains('tv-picture'); // already on screen (a stalled one is tuned again)
    if (guideOn() && kindOf(real) === 'live' && !same) {
      T().play(real);
      markRowsPlaying();
      paintCap(ch);
      return;
    }
    closeHome();
    syncGuidePause();
    if (!same) T().play(real);
  }
  // A film or episode started from its page or the controls: back to the guide, since the picture is on the TV.
  const backToGuideIfCasting = () => { if (WEB && casting() && screen() === 'player') openHome({ menu: true, keepTab: true }); };
  let castWasOn = false;
  function onCastState() {
    const on = casting();
    if (on && !castWasOn && WEB) setTimeout(() => { if (screen() === 'player') openHome({ menu: true }); }, 0); // just connected: show the guide
    castWasOn = on;
    paintCastBar();
  }
  setInterval(() => { if (!castBar.classList.contains('hidden')) paintCastBar(); }, 5000); // guide data arrives late, programmes change

  // ---------- Player overlay ----------
  let osdTimer = 0, osdTick = 0;
  // "EN - Stick - S02E03 - Chip Off the Old Butch" → { title: "Stick", sub: "S02E03 · Chip Off the Old Butch" }
  const stripLang = (n) => String(n || '').replace(/^\s*[A-Za-z]{2,3}\s*[-:|]\s+/, '').trim();
  // An episode's own title for the list: "EN - Stick - S02E03 - Chip Off the Old Butch" → "Chip Off the Old Butch"
  // (the show and the number are already on the page)
  function epTitle(ep, show) {
    let n = stripLang(ep.title || ep.name);
    n = n.replace(/^(?:.*?[-–:|]\s*)?S\d+\s*E\d+\s*[-–:|]?\s*/i, ''); // everything up to and including S02E03
    const s = stripLang(show || '');
    if (s && n.toLowerCase().startsWith(s.toLowerCase())) n = n.slice(s.length).replace(/^[\s\-–:|]+/, '');
    return n || (ep.episode ? `Episode ${ep.episode}` : stripLang(ep.name));
  }
  function playLabels(c) {
    if (kindOf(c) === 'live') return { title: c.clean || cleanName(c.name), sub: '' };
    let name = stripLang(c.title || c.name), series = c.seriesName ? stripLang(c.seriesName) : '';
    if (series && name.toLowerCase().startsWith(series.toLowerCase())) name = name.slice(series.length).replace(/^[\s\-–:|]+/, '');
    else { const m = name.match(/^(.*?)\s*[-–]\s*(S\d+E\d+\b.*)$/i); if (m) { series = series || m[1]; name = m[2]; } }
    name = name.replace(/^(S\d+E\d+)\s*[-–:]\s*/i, (x, id) => `${id.toUpperCase()} · `);
    return series ? { title: series, sub: name } : { title: T().vod.title(c).title || stripLang(c.name), sub: '' };
  }
  function paintOsd() {
    const o = O(), cur = o.state.current;
    const c = zapOpen() ? zapList[zapI] : cur;
    if (!c) return;
    const v = T().video, live = kindOf(c) === 'live';
    const logo = osd.querySelector('.osd-logo');
    if (c.logo) { logo.referrerPolicy = 'no-referrer'; if (logo.getAttribute('src') !== c.logo) logo.src = c.logo; } else logo.removeAttribute('src');
    const lab = playLabels(c);
    const q = (k) => osd.querySelector(k);
    let name = lab.title, sub = c.group || '', pct = null, chLine = '', times = '', desc = '', next = '';
    if (live) {
      const now = Date.now();
      const sched = scheduleFor(T().guide.programmes(c), now, { before: 0, max: 4 });
      const p = sched[0]?.live ? sched[0].p : null;
      chLine = `${c.num ? `${c.num}  ·  ` : ''}${lab.title}${cur && c !== cur && c.id !== cur.id ? '' : '  ·  ▶ Playing'}`;
      if (p) {
        name = p.title;
        sub = leftText(p, now);
        pct = progressOf(p, now) * 100;
        times = `<span>${esc(fmtClock(p.start))}</span><span>${esc(fmtClock(p.stop))}</span>`;
        desc = p.desc && p.desc.length > 3 ? p.desc : '';
      } else { name = lab.title; chLine = c.num ? String(c.num) : ''; sub = c.group || 'No programme guide for this channel'; }
      const ups = sched.filter((x) => !x.live).slice(0, 3);
      if (ups.length) next = `<b>Next</b>${ups.map((x) => `<div><span>${esc(fmtClock(x.p.start))}</span>${esc(x.p.title)}</div>`).join('')}`;
    } else if (Number.isFinite(v.duration) && v.duration > 0) {
      sub = `${lab.sub ? `${lab.sub}  ·  ` : ''}${v.paused ? '⏸ ' : ''}${fmtDur(v.currentTime)} / ${fmtDur(v.duration)}`;
      pct = (v.currentTime / v.duration) * 100;
    }
    q('.osd-ch').textContent = chLine;
    q('.osd-name').textContent = name;
    q('.osd-sub').textContent = sub;
    q('.osd-times').innerHTML = times;
    q('.osd-desc').textContent = desc;
    q('.osd-next').innerHTML = next;
    osd.classList.toggle('rich', live && !!times);
    const bar = q('.osd-bar');
    bar.classList.toggle('on', pct != null);
    if (pct != null) bar.firstElementChild.style.width = `${Math.min(100, Math.max(0, pct))}%`;
    q('.osd-hint').textContent = updateReady ? 'Update ready: installs when you pause or leave'
      : zapOpen() ? 'OK watch     ◀ ▶ full guide     BACK close'
      : QB ? (live ? 'Trigger or stick: guide' : 'Trigger: controls  ·  Stick ◀▶: skip 10 s')
      : live ? '▼ channels     ◀ guide     ▲ controls' : '◀ ▶ skip     OK controls';
  }
  function showOsd(ms = 4500) {
    if (!O()?.state.current || screen() !== 'player') return;
    paintOsd();
    if (zapOpen()) ms = 1e9; // stays while the list is open
    osd.classList.remove('hidden');
    clearTimeout(osdTimer);
    clearInterval(osdTick);
    osdTick = setInterval(paintOsd, 1000);
    osdTimer = setTimeout(hideOsd, ms);
  }
  function hideOsd() { osd.classList.add('hidden'); clearInterval(osdTick); }

  // ---------- Channel list over the picture ----------
  // ▼ while watching live TV: the playing channel's folder down the left, the highlighted channel's now / next along
  // the bottom. ▲▼ move (nothing is tuned until OK), OK watches it with the list still open, ▶ opens the full
  // guide, ◀ or Back closes. It closes by itself after a few idle seconds.
  let zapList = [], zapI = 0, zapTimer = 0;
  // The list a channel was started from on Home (a category, sorted as it was), so ▼ and channel up / down over the
  // picture go through that same list in the same order rather than the provider's folder
  let launch = null;
  function rememberLaunch(real) {
    if (tab !== 'live' || kindOf(real) !== 'live') return;
    const seen = new Set(), list = [];
    for (const c of listCache) { const r = c?._real || c; if (r && kindOf(r) === 'live' && !seen.has(r.id)) { seen.add(r.id); list.push(r); } }
    if (!list.some((c) => c.id === real.id)) return;
    const cat = chipsEl.querySelector('.tvh-chip.on:not(.mode) .nm')?.textContent?.trim() || 'All channels';
    const sortName = liveSort === 'number' ? '' : LIVE_SORTS.find(([k]) => k === liveSort)?.[1];
    launch = { list, label: sortName ? `${cat} · ${sortName}` : cat };
  }
  const zapOpen = () => !zap.classList.contains('hidden');
  const zapIdle = () => { clearTimeout(zapTimer); zapTimer = setTimeout(closeZap, 9000); };
  function openZap(step = 0) {
    const cur = O()?.state.current;
    if (!cur || kindOf(cur) !== 'live') return false;
    const all = liveAll();
    let head;
    let i = launch ? launch.list.findIndex((c) => c === cur || c.id === cur.id) : -1;
    if (i >= 0) { zapList = launch.list; head = launch.label; } else {
      zapList = cur.group ? all.filter((c) => c.group === cur.group) : all;
      head = cur.group ? cleanName(cur.group) : 'All channels';
      i = zapList.indexOf(cur);
      if (i < 0) { zapList = all; head = 'All channels'; i = Math.max(0, all.findIndex((c) => c.id === cur.id)); }
    }
    if (!zapList.length) return false;
    zapI = (i + step + zapList.length) % zapList.length;
    zap.querySelector('.zap-head').textContent = head;
    zap.querySelector('.zap-foot').textContent = QB ? 'Stick ▲▼ to move · trigger to watch' : WEB && !QB ? '' : '▲▼ move   OK watch   hold OK ★   ▶ guide';
    zap.classList.remove('hidden');
    html.classList.add('zap-open');
    paintZap();
    showOsd();
    zapIdle();
    return true;
  }
  function closeZap() {
    if (!zapOpen()) return;
    clearTimeout(zapTimer);
    zap.classList.add('hidden');
    html.classList.remove('zap-open');
    hideOsd();
  }
  function zapMove(d) {
    const n = zapList.length;
    if (!n) return;
    zapI = (zapI + d + n) % n;
    T().guide.nowNext(zapList[zapI]); // asks for its schedule if it isn't known yet
    for (let k = 1; k <= 3; k++) T().guide.request?.(zapList[(zapI + d * k + n) % n]);
    paintZap(); paintOsd(); zapIdle();
  }
  function zapPick(i = zapI) {
    zapI = i;
    const ch = zapList[zapI], cur = O().state.current;
    if (!ch) return;
    if (cur && (ch === cur || ch.id === cur.id) && html.classList.contains('tv-picture')) { closeZap(); return; }
    T().play(ch);
    paintZap(); paintOsd(); zapIdle();
  }
  function paintZap() {
    const fit = Math.floor((zap.querySelector('.zap-list').clientHeight || 480) / 56); // as many rows as fit
    const n = zapList.length, cur = O().state.current, ROWS = Math.min(n, Math.max(3, fit));
    const first = n <= ROWS ? 0 : zapI - Math.floor((ROWS - 1) / 2);
    const rows = [];
    for (let k = 0; k < ROWS; k++) {
      const i = ((first + k) % n + n) % n, ch = zapList[i];
      const nn = T().guide.peek(ch);
      const on = i === zapI, playing = !!cur && (ch === cur || ch.id === cur.id);
      rows.push(`<button class="zap-row${on ? ' on' : ''}${playing ? ' playing' : ''}" data-i="${i}" tabindex="-1"><span class="zn">${esc(ch.num ?? '')}</span><span class="zt"><b>${esc(ch.clean || cleanName(ch.name))}</b>${nn?.now ? `<small>${esc(nn.now.title)}</small>` : ''}</span>${T().isFav(ch.id) ? '<i>★</i>' : ''}${playing ? '<em>▶</em>' : ''}</button>`);
    }
    zap.querySelector('.zap-list').innerHTML = rows.join('');
    zap.classList.toggle('wraps', n > ROWS);
  }
  zap.addEventListener('click', (e) => { const r = e.target.closest('.zap-row'); if (r) zapPick(+r.dataset.i); });
  setInterval(() => { if (zapOpen()) paintZap(); }, 3000); // guide lines fill in as they arrive
  // Tuning: until the picture appears, say so in the middle of the screen, so a slow channel doesn't look frozen
  const tuning = el('div', 'tv-tuning hidden');
  tuning.innerHTML = '<i class="tv-spin"></i><b></b><small></small>';
  document.body.append(tuning);
  let tuneState = null, waitingFor = '';
  setInterval(() => {
    if (document.hidden) return;
    const c = O()?.state.current;
    if (!c && waitingFor && screen() === 'player') {
      ready();
      tuning.querySelector('b').textContent = waitingFor;
      tuning.querySelector('small').textContent = '';
      tuning.classList.remove('hidden');
      return;
    }
    const res = tuningOverlayState(tuneState, {
      channelId: c ? (c.id ?? c.url ?? c.name) : null,
      channelName: c ? (c.clean || cleanName(c.name)) : '',
      hasPicture: html.classList.contains('tv-picture'),
      canShow: !casting() && (screen() === 'player' || html.classList.contains('tv-booting')),
      now: Date.now(),
    });
    tuneState = res.state;
    if (res.show) {
      ready();
      tuning.querySelector('b').textContent = res.title;
      tuning.querySelector('small').textContent = res.detail;
    }
    tuning.classList.toggle('hidden', !res.show);
  }, 250);

  // A different channel started: say what it is.
  let lastShown = null;
  setInterval(() => {
    if (document.hidden) return;
    const c = O()?.state.current;
    if (c && c !== lastShown) { lastShown = c; ready(); showOsd(); }
  }, 400);

  // Whether a picture is on screen: with one, Home is frosted glass over it; without, it sits on a wall-coloured backdrop.
  setInterval(() => {
    if (document.hidden) return;
    const v = T()?.video;
    const pic = !!v && !!O().state.current && v.readyState >= 2 && !v.ended && v.videoWidth > 0;
    const changed = html.classList.contains('tv-picture') !== pic;
    html.classList.toggle('tv-picture', pic);
    if (changed && O()) syncPicture();
  }, 700);

  // ---------- Background colour ----------
  // The profile's tvWall (set on the phone) tints the plaster and the glass; the splash uses the saved copy so it matches
  // from the first frame. Hi / lo are lighter and darker steps of it, the glass is mostly white with a touch of it.
  const hexRgb = (h) => { const m = /^#?([0-9a-f]{6})$/i.exec(h || ''); return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : null; };
  const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
  const hex = (c) => `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  let wallSeen;
  function applyWall(h) {
    const root = document.documentElement.style;
    const c = hexRgb(h || TV_WALL_DEFAULT);
    const dark = isDarkWall(hex(c));
    html.classList.toggle('theme-dark', dark);
    try { localStorage.setItem('tuner.dark', dark ? '1' : '0'); } catch { /* fine */ }
    // Dark walls step lighter only a little; the glass is smoked instead of frosted
    const vars = dark
      ? { '--tv-wall': hex(c), '--tv-wall-hi': hex(mix(c, [255, 255, 255], 0.07)), '--tv-wall-lo': hex(mix(c, [0, 0, 0], 0.4)), '--tv-glass': mix(c, [255, 255, 255], 0.09).join(', ') }
      : { '--tv-wall': hex(c), '--tv-wall-hi': hex(mix(c, [255, 255, 255], 0.45)), '--tv-wall-lo': hex(mix(c, [0, 0, 0], 0.1)), '--tv-glass': mix(c, [255, 255, 255], 0.65).join(', ') };
    for (const [k, v] of Object.entries(vars)) root.setProperty(k, v);
    try { localStorage.setItem('tvWallVars', JSON.stringify(vars)); } catch { /* fine */ }
  }
  setInterval(() => {
    if (document.hidden) return;
    const w = P()?.doc?.tvWall || '';
    if (w !== wallSeen) { wallSeen = w; applyWall(w); }
  }, 1000);

  // ---------- Updates ----------
  // The app stays open in the background, so a deploy would otherwise wait until someone closed it. Once a
  // minute (and whenever the app comes back to the screen) the deployed files are compared with the ones this
  // page started with. A change installs by reloading the page, but never under a playing picture: right
  // away on coming back to the app or on the setup screen, otherwise once the TV has sat idle on Home or a
  // paused picture. While watching, a small "Update ready" note is all you get.
  const WATCH = ['index.html', 'css/style.css', 'js/main.js', 'js/tv.js', 'js/profiles.js', 'js/version.js', 'js/filter.js'];
  const TUNE = window.__TV_TEST || {}; // tests shorten these
  // Paused or nothing playing, an update installs once the remote has been still for a few seconds (not mid-press):
  // the page comes back on the same tab with the same channel or film, and a paused film stays paused where it was.
  const POLL_MS = TUNE.pollMs || 5 * 60 * 1000, IDLE_MS = TUNE.idleMs || 8 * 1000;
  let castIcon = null, castHooked = false, airplayIcon = null, airplayHooked = false;
  let verEl = null, latest = null, baseline = null, updateReady = false, lastKey = Date.now();
  const stamp = async (f) => {
    try {
      const r = await fetch(f, { method: 'HEAD', cache: 'no-store' });
      return r.headers.get('etag') || r.headers.get('last-modified') || r.headers.get('content-length') || '?';
    } catch { return null; }
  };
  const stamps = async () => Object.fromEntries(await Promise.all(WATCH.map(async (f) => [f, await stamp(f)])));
  function paintVersion() {
    if (verEl) {
      verEl.classList.toggle('new', updateReady);
      verEl.textContent = updateReady
        ? `Update ${latest && latest !== VERSION ? `to ${latest} ` : ''}ready: press OK`
        : `v${VERSION}${window.__tunerHeadset ? ` · ${window.__tunerHeadset}` : ''}`;
      verEl.title = updateReady ? 'Install update' : `Tuner v${VERSION} — click to reload`;
    }
    const brandVer = home.querySelector('.tvh-brand-ver');
    if (brandVer) {
      brandVer.classList.toggle('new', updateReady);
      brandVer.textContent = updateReady && latest && latest !== VERSION ? `v${VERSION} → ${latest}` : `v${VERSION}`;
    }
    osd.classList.toggle('update', updateReady);
    const clock = home.querySelector('.tvh-clock');
    if (clock) clock.dataset.upd = updateReady ? `Update${latest && latest !== VERSION ? ` ${latest}` : ''} installs when idle` : '';
  }
  const playing = () => { const v = T()?.video, c = O()?.state.current; return !!c && !v.paused && !v.ended; };
  function reloadForUpdate() {
    // Not twice in 10 minutes for the same thing, in case the files look "changed" every time (a stale cache). A
    // newer version number is always worth it, so two releases a few minutes apart both arrive straight away.
    try {
      const last = +sessionStorage.getItem('tvReloadAt') || 0, target = latest && latest !== VERSION ? latest : '?';
      if (Date.now() - last < 10 * 60 * 1000 && sessionStorage.getItem('tvReloadFor') === target) return;
      sessionStorage.setItem('tvReloadAt', String(Date.now()));
      sessionStorage.setItem('tvReloadFor', target);
    } catch { /* no sessionStorage: reload anyway */ }
    try { if (O()?.state.current && T()?.video?.paused) sessionStorage.setItem('tvReloadPaused', '1'); } catch { /* fine */ }
    location.reload();
  }
  // Coming back from an update reload that happened on a paused picture: pause the resumed one as soon as it starts
  try {
    if (sessionStorage.getItem('tvReloadPaused')) {
      sessionStorage.removeItem('tvReloadPaused');
      // The resume can start more than once (straight away, then again when the playlist is in), so until the
      // first key press, or for 20 s, any start is paused
      const until = Date.now() + 20000, t0 = lastKey;
      const hold = () => {
        const v = T()?.video;
        if (!v) return setTimeout(hold, 200);
        const stop = () => { if (Date.now() < until && lastKey === t0) v.pause(); else v.removeEventListener('playing', stop); };
        v.addEventListener('playing', stop);
        if (!v.paused) stop();
      };
      hold();
    }
  } catch { /* fine */ }
  let lastUpdateCheck = 0;
  async function checkUpdate(reason = 'timer') {
    if (reason === 'timer' && Date.now() - lastUpdateCheck < 60_000) return;
    lastUpdateCheck = Date.now();
    const now = await stamps();
    if (Object.values(now).every((v) => v === null)) return; // offline
    if (!baseline) baseline = now;
    try {
      const t = await (await fetch(`js/version.js?${Date.now()}`, { cache: 'no-store' })).text();
      latest = /VERSION = '([^']+)'/.exec(t)?.[1] || null;
    } catch { /* keep what we know */ }
    updateReady = (latest && latest !== VERSION) || WATCH.some((f) => now[f] && baseline[f] && now[f] !== baseline[f]);
    paintVersion();
    if (!updateReady) return;
    const idle = Date.now() - lastKey > IDLE_MS;
    if (reason === 'resume' || screen() === 'setup' || (!playing() && idle)) reloadForUpdate();
  }
  setInterval(() => checkUpdate('timer'), POLL_MS);
  // Once an update is waiting, install it within seconds of the picture stopping, not at the next check
  setInterval(() => { if (updateReady && !playing() && Date.now() - lastKey > IDLE_MS) reloadForUpdate(); }, 4000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkUpdate('resume'); });
  addEventListener('online', () => checkUpdate('timer'));

  // ---------- Home ----------
  function renderTabs() {
    warmSearch();
    tabsEl.innerHTML = '';
    const defs = [];
    const canSearch = liveAll().length || T().hasKind('movie') || T().hasKind('series');
    if (liveAll().length) defs.push(['live', 'Live'], ['sports', 'Sports']);
    if (T().hasKind('movie')) defs.push(['movie', 'Movies']);
    if (T().hasKind('series')) defs.push(['series', 'Shows']);
    defs.push(['phone', 'Settings']);
    if (liveAll().length || T().hasKind('movie') || T().hasKind('series')) defs.unshift(['dash', 'Home']);
    if (tab === 'live' && !defs.some(([k]) => k === 'live')) tab = 'phone';
    if ((tab === 'dash' || tab === 'sports') && !defs.some(([k]) => k === tab)) tab = 'phone';
    const ver = el('button', 'tvh-version', '');
    ver.onclick = () => location.reload();
    verEl = ver;
    paintVersion();
    let liveTabFocusedFromElsewhere = false;
    if (WEB) tabsEl.append(profileChip()); // touch and headset: the profile you are on, first thing in the bar
    // Chromecast: an icon whenever one is on the network (Chrome on Android and computers; Safari has no Cast)
    const cast = T().cast;
    if (cast) {
      const c = el('button', 'tvh-tab tvh-icon-tab cast-icon', cast.icon);
      c.dataset.tab = 'cast';
      c.onclick = () => cast.toggle();
      cast.paint(c, cast.state());
      castIcon = c;
      if (!castHooked) { castHooked = true; cast.onChange((st) => { if (castIcon) cast.paint(castIcon, st); onCastState(st); }); cast.onRemote?.(paintCastBar); onCastState(cast.state()); }
      tabsEl.append(c); // next to the profile, so it never scrolls out of sight on a phone
    }
    // AirPlay: an icon on iPhone and iPad whenever an Apple TV is around (Safari only; Chrome there has no AirPlay)
    const ap = T().airplay;
    if (ap && WEB) {
      const c = el('button', 'tvh-tab tvh-icon-tab cast-icon airplay-icon', ap.icon);
      c.dataset.tab = 'airplay';
      c.onclick = () => ap.toggle();
      ap.paint(c, ap.state());
      airplayIcon = c;
      if (!airplayHooked) { airplayHooked = true; ap.onChange((st) => { if (airplayIcon) ap.paint(airplayIcon, st); onCastState(); }); ap.onRemote(paintCastBar); onCastState(); }
      tabsEl.append(c);
    }
    // On the TV the tabs are a small pill of icons, with the name showing on the open one only (like mtivi's menu)
    const TAB_ICON = { dash: HOME_ICON, live: ICONS.live, sports: ICONS.sports, movie: ICONS.movie, series: ICONS.series, phone: ICONS.gear };
    for (const [k, label] of defs) {
      const b = el('button', 'tvh-tab', WEB ? esc(label) : `<span class="ti">${TAB_ICON[k] || ''}</span><span class="tl">${esc(label)}</span>`);
      b.dataset.tab = k;
      if (!WEB) b.setAttribute('aria-label', label);
      b.onclick = () => {
        cancelTab();
        goTab(k, k === 'live' && !liveTabFocusedFromElsewhere);
        liveTabFocusedFromElsewhere = false;
        commitView(); focusFirstInBody();
      };
      // Tabs switch as soon as they get focus, so ◀ ▶ browses without pressing OK. Movies and Shows wait a moment, so
      // passing over them does not fetch a category.
      b.onfocus = () => {
        liveTabFocusedFromElsewhere = k === 'live' && tab !== 'live';
        if (tabNow() === k) { cancelTab(); markTabs(); return; } // already open (or back on it before the page changed)
        queueTab(k, b);
      };
      tabsEl.append(b);
    }
    // Search is an icon at the end of the strip, not a tab: it never takes the first place, so Live opens by default.
    if (canSearch) {
      const s = el('button', 'tvh-tab tvh-icon-tab', '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5 21 21"/></svg>');
      s.dataset.tab = 'search';
      s.title = 'Search';
      s.setAttribute('aria-label', 'Search');
      s.onclick = () => { cancelTab(); goTab('search'); commitView(); focusFirstInBody(); }; // no focus-to-open: passing over it must not switch the view
      tabsEl.append(s);
    }
    if (WEB) tabsEl.append(ver); // the TV says it by the clock instead, so the menu pill keeps its size
    markTabs();
  }

  // ---------- Profile switcher (touch and headset) ----------
  let profileMenu = null;
  const closeProfileMenu = () => { profileMenu?.remove(); profileMenu = null; };
  document.addEventListener('click', closeProfileMenu);
  function profileChip() {
    const a = P().active();
    const b = el('button', 'tvh-pchip', `<span class="avatar${a ? '' : ' local'}">${a ? esc(a.name.trim().charAt(0).toUpperCase()) : '·'}</span><span class="tvh-pchip-name">${a ? esc(a.name) : 'This device'}</span><span class="tvh-pchip-caret" aria-hidden="true">▾</span>`);
    b.setAttribute('aria-haspopup', 'menu');
    b.title = 'Switch profile';
    b.onclick = (e) => { e.stopPropagation(); if (profileMenu) closeProfileMenu(); else openProfileMenu(b); };
    return b;
  }
  function openProfileMenu(anchor) {
    const p = P(), a = p.active();
    const menu = el('div', 'tvh-pmenu');
    menu.setAttribute('role', 'menu');
    menu.onclick = (e) => e.stopPropagation();
    const add = (id, name, letter) => {
      const on = (id ?? null) === (a?.id ?? null);
      const it = el('button', `tvh-pitem${on ? ' on' : ''}`, `<span class="avatar${id ? '' : ' local'}">${letter}</span><span class="grow">${esc(name)}</span>${on ? '<span class="tvh-pcheck">✓</span>' : ''}`);
      it.onclick = () => { closeProfileMenu(); if (on) return; p.switchTo(id); T().toast(`Switched to ${name}`); renderTabs(); };
      menu.append(it);
    };
    for (const pr of p.list()) add(pr.id, pr.name, esc(pr.name.trim().charAt(0).toUpperCase()));
    add(null, 'This device only', '·');
    const manage = el('button', 'tvh-pitem manage', 'Manage profiles…');
    manage.onclick = () => { closeProfileMenu(); openSettingsSection('account'); };
    menu.append(manage);
    document.body.append(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.top = `${r.bottom + 8}px`;
    menu.style.left = `${Math.max(8, Math.min(r.left, innerWidth - 300))}px`;
    profileMenu = menu;
  }
  const markTabs = () => {
    for (const b of tabsEl.querySelectorAll('.tvh-tab')) {
      const k = b.dataset.tab;
      b.classList.toggle('on', k === 'movie' || k === 'series' ? tab === 'vod' && vodKind === k : k === 'phone' ? tab === 'phone' : k === 'live' ? tab === 'live' : k === 'dash' || k === 'sports' ? tab === k : false);
      if (k === 'search') b.classList.toggle('on', tab === 'search');
    }
  };
  // Remember the view when you actually use it (OK, or ▼ into the list), not merely by passing over its tab.
  function commitView() {
    if (tab !== 'live') return;
    viewChosen = true;
    try { localStorage.setItem('tvView', view); } catch { /* fine */ }
  }
  // The selected Live tab toggles between the channel list and On Now when activated again.
  // Switching tabs: the new page fades in with a short slide from the side you moved towards (transform and opacity
  // only, so it stays smooth on a Chromecast)
  const tabNow = () => (tab === 'vod' ? vodKind : tab);
  function slideIn(from, to) {
    const order = [...tabsEl.querySelectorAll('.tvh-tab')].map((b) => b.dataset.tab);
    const a = order.indexOf(from), b = order.indexOf(to);
    if (a < 0 || b < 0 || a === b) return;
    // The Web Animations API restarts the slide without forcing a layout of the new page first (reading offsetWidth
    // to restart a CSS animation did, twice, on every tab change)
    if (REDUCED_MOTION.matches) return;
    const dx = b > a ? 18 : -18;
    for (const x of slideAnims) x.cancel();
    slideAnims = [bodyEl, chipsEl].map((n) => n.animate?.([{ opacity: 0, transform: `translate3d(${dx}px, 0, 0)` }, { opacity: 1, transform: 'none' }], { duration: 200, easing: 'ease-out' })).filter(Boolean);
  }
  let slideAnims = [];
  const REDUCED_MOTION = matchMedia('(prefers-reduced-motion: reduce)');
  // Moving along the tab bar: the highlight follows at once, and the page under it is built only once you stop on a tab
  // (a short pause), so ◀ ▶ across several tabs doesn't build every page on the way. Movies and Shows wait a little
  // longer, so passing over them does not fetch a category.
  let tabTimer = 0, tabPending = null;
  function queueTab(k, b) {
    clearTimeout(tabTimer);
    for (const x of tabsEl.querySelectorAll('.tvh-tab')) if (x.dataset.tab !== 'cast' && x.dataset.tab !== 'airplay') x.classList.toggle('on', x === b);
    tabPending = k;
    tabTimer = setTimeout(flushTab, k === 'movie' || k === 'series' ? 350 : 150);
  }
  function cancelTab() { clearTimeout(tabTimer); tabPending = null; }
  function flushTab() {
    const k = tabPending;
    cancelTab();
    if (k) goTab(k);
  }
  function goTab(k, toggleLive = false) {
    const from = tabNow();
    goTabNow(k, toggleLive);
    if (tabNow() !== from) slideIn(from, tabNow());
  }
  function goTabNow(k, toggleLive = false) {
    if (k === 'live' || k === 'movie' || k === 'series' || k === 'search' || k === 'dash' || k === 'sports') { try { localStorage.setItem('tuner.lastTab', k); } catch { /* fine */ } }
    if (k === 'search' || k === 'dash' || k === 'sports') {
      if (tab === k) { markTabs(); return; }
      if (k === 'sports') { spPicked = false; spLeague = SP_LIVE; }
      tab = k;
      markTabs();
      renderBody();
      syncGuideMode();
      return;
    }
    if (k === 'movie' || k === 'series') {
      if (tab === 'vod' && vodKind === k) { markTabs(); return; }
      tab = 'vod'; vodKind = k; vodF.age = 0;
      markTabs();
      renderBody();
      syncGuideMode();
      return;
    }
    if (k === 'live' && tab === 'live') {
      if (!toggleLive) { markTabs(); return; }
      view = view === 'now' ? 'channels' : 'now';
      genre = ''; group = '';
      if (view === 'now') { ensureGuide(); computeNow(true); }
      markTabs();
      renderBody();
      syncGuideMode();
      return;
    }
    const nextTab = k === 'phone' ? 'phone' : 'live';
    if (nextTab === tab && nextTab === 'phone') { markTabs(); return; }
    tab = nextTab;
    if (tab === 'live') {
      genre = ''; group = '';
      if (view === 'now') { ensureGuide(); computeNow(true); }
    }
    markTabs();
    renderBody();
    syncGuideMode();
  }
  function focusFirstInBody() {
    if (tab === 'search') { bodyEl.querySelector('.tvh-search-input')?.focus(); return; }
    if (tab === 'dash') { bodyEl.querySelector('.dash-tile')?.focus(); return; }
    if (tab === 'sports') { (bodyEl.querySelector('.sp-card.on') || bodyEl.querySelector('.sp-card') || bodyEl.querySelector('.sp-lg.on'))?.focus(); return; }
    if (tab === 'vod') { (bodyEl.querySelector('.tvh-hero') || bodyEl.querySelector('.tvh-row:not(.skel)') || chipsEl.querySelector('.tvh-chip'))?.focus(); return; }
    if (tab === 'phone') { [...bodyEl.querySelectorAll(FOCUSABLE)].find(visible)?.focus(); return; }
    (bodyEl.querySelector('.tvh-row.playing') || bodyEl.querySelector('button'))?.focus();
  }

  function renderChips() {
    chipsEl.innerHTML = '';
    chipsEl.classList.toggle('hidden', tab !== 'live' && tab !== 'vod' && tab !== 'phone');
    home.querySelector('.tvh-main').classList.toggle('float-chips', tab === 'live' || tab === 'vod'); // TV: filters float over the list
    if (tab === 'vod') { renderVodChips(); settleDrawer(); return; }
    if (tab === 'phone') { renderSettingsChips(); return; }
    if (tab !== 'live') return;
    settleDrawer();
    const add = (k, label, n, current, set) => {
      const b = el('button', `tvh-chip${k === current ? ' on' : ''}`, `<span class="nm">${esc(label)}</span><span class="n">${n}</span>`);
      b.dataset.key = k;
      const pick = (refocus) => { set(k); renderChips(); renderBody(false); if (refocus) chipsEl.querySelector('.tvh-chip.on:not(.mode)')?.focus(); };
      b.onclick = () => pick(true);
      // Browsing previews: the list follows focus, so ▲▼ then ▶ is enough.
      b.onfocus = () => { if (k !== current) { set(k); for (const x of chipsEl.querySelectorAll('.tvh-chip:not(.mode)')) x.classList.toggle('on', x === b); renderBody(false); } };
      chipsEl.append(b);
    };
    const sortChip = () => {
      const i = LIVE_SORTS.findIndex(([k]) => k === liveSort);
      const b = el('button', 'tvh-chip mode', `<span class="nm">Sort</span><span class="n">${esc(LIVE_SORTS[i][1])}</span>`);
      b.dataset.key = 'sort';
      b.onclick = () => {
        liveSort = LIVE_SORTS[(i + 1) % LIVE_SORTS.length][0];
        try { localStorage.setItem('tvLiveSort', liveSort); } catch { /* fine */ }
        renderChips(); renderBody(false); chipsEl.querySelector('.tvh-chip.mode[data-key="sort"]')?.focus();
      };
      chipsEl.append(b);
    };
    if (view === 'now') {
      computeNow();
      const counts = nowCounts();
      chipsEl.append(el('div', 'tvh-gstatus', esc(guideStatus()))); // on top, where it is seen while the guide loads
      sortChip();
      sports.wantAll();
      // No Scoreboard here: the Sports tab is the place for games
      if (genre === SCORES) genre = '';
      add('', 'Everything', nowData.length, genre, (k) => { genre = k; });
      for (const g of GENRES) if (counts.get(g)) add(g, g, counts.get(g), genre, (k) => { genre = k; });
      return;
    }
    const all = liveAll();
    const gcounts = new Map();
    for (const c of all) gcounts.set(c.group, (gcounts.get(c.group) || 0) + 1);
    const favs = all.filter((c) => T().isFav(c.id)).length;
    sortChip();
    add('', 'All', all.length, group, (k) => { group = k; });
    if (favs) add(FAV, '★ Favorites', favs, group, (k) => { group = k; });
    for (const g of groups().slice(0, 120)) add(g, g, gcounts.get(g), group, (k) => { group = k; });
  }

  const ROW_PAGE = 100;
  let shown = 0, listCache = [];
  // Scoreboard tile: both teams with logo and score, the period or clock, and the channel it is on (small)
  function fillGame(b, ch, g) {
    if (g.leaderboard) {
      const channel = ch.net || ch.clean || cleanName(ch.name);
      b.innerHTML = `<span class="g-state tournament ${g.live ? 'live' : ''}"><b>${esc(g.title)}</b>
        <small><span>${esc(g.period)}</span>${ch.logo ? `<img alt="" src="${esc(ch.logo)}" referrerpolicy="no-referrer">` : ''}<span>${esc(channel)}</span></small></span>
        <span class="g-leaderboard">${(g.standings || []).map((p) => `<span class="g-leader"><b>${esc(p.position)}</b><span>${esc(p.name)}</span><strong>${esc(p.score)}</strong></span>`).join('')}</span>
        <span class="star">★</span>`;
      b.querySelector('.star').style.visibility = T().isFav(ch.id) ? 'visible' : 'hidden';
      return;
    }
    const side = (t, lead) => `<div class="tm${t.won || lead ? ' lead' : ''}">${t.logo ? `<img class="tl" alt="" src="${esc(t.logo)}" referrerpolicy="no-referrer">` : '<i class="tl"></i>'}<span class="tn">${t.rank ? `<em>${t.rank}</em>` : ''}${esc(t.name)}</span><b class="ts">${esc(String(t.score))}</b></div>`;
    const a = +g.away.score, h = +g.home.score, live = (g.live || g.when === 'final') && !isNaN(a) && !isNaN(h); // who is ahead (or won)
    b.innerHTML = `<span class="g-teams">${side(g.away, live && a > h)}${side(g.home, live && h > a)}</span>
      <span class="g-state ${g.live ? 'live' : ''}"><b>${esc(g.period)}</b><small>${ch.logo ? `<img alt="" src="${esc(ch.logo)}" referrerpolicy="no-referrer">` : ''}<span>${esc(ch.net || ch.clean || cleanName(ch.name))}</span></small></span>
      ${(g.when === 'later' || g.when === 'tomorrow') && g.odds ? `<span class="g-odds">${g.odds.line ? `<b>${esc(g.odds.line)}</b>` : ''}${g.odds.total ? `<span>O/U ${esc(String(g.odds.total))}</span>` : ''}</span>` : ''}
      <span class="star">★</span>`;
    b.querySelector('.star').style.visibility = T().isFav(ch.id) ? 'visible' : 'hidden';
  }
  // Film tile: poster, Rotten Tomatoes score, title, and what channel it is on until when. Without an OMDb key
  // (or before the lookup lands) the tile shows the title on a plain card.
  function fillMovie(b, ch, it) {
    const r = T().rating(it.p.title);
    const score = r?.rt != null ? `<span class="pc-rt"><i>🍅</i>${r.rt}%</span>` : r?.imdb ? `<span class="pc-rt"><i>★</i>${esc(r.imdb)}</span>` : '';
    const pct = Math.round(Math.min(100, Math.max(0, ((Date.now() - it.p.start) / ((it.p.stop - it.p.start) || 1)) * 100)));
    b.innerHTML = `<span class="pc-img">${r?.poster ? `<img alt="" src="${esc(r.poster)}" referrerpolicy="no-referrer">` : `<em>${esc(it.p.title)}</em>`}${score}</span>
      <b>${esc(it.p.title)}</b><small>${esc(ch.net || ch.clean || cleanName(ch.name))} · ${esc(fmtClock(it.p.stop))}</small><i class="prog on"><u style="width:${pct}%"></u></i><span class="star">★</span>`;
    b.querySelector('.star').style.visibility = T().isFav(ch.id) ? 'visible' : 'hidden';
  }
  function rowFor(ch, i) {
    if (tab === 'vod') return vodCard(ch, i);
    if (tab === 'search') return kindOf(ch) === 'live' ? searchLiveCard(ch, i) : vodCard(ch, i);
    const b = el('button', 'tvh-row');
    const mv = posterView() && nowMap.get(ch);
    if (mv) {
      b.dataset.i = i;
      b.classList.add('movie');
      b.classList.toggle('playing', ch === O().state.current);
      fillMovie(b, ch, mv);
      return b;
    }
    if (scoreView() && ch._day) {
      b.dataset.i = i;
      b.classList.add('daybtn');
      b.innerHTML = showTomorrow ? 'Hide tomorrow’s games' : 'Show tomorrow’s games ▸';
      return b;
    }
    if (scoreView() && ch._game) {
      b.dataset.i = i;
      b.classList.add('game');
      b.classList.toggle('playing', ch.id === O().state.current?.id);
      fillGame(b, ch, ch._game);
      return b;
    }
    b.dataset.i = i; // position in listCache; ids can repeat when a provider lists a stream twice
    b.classList.toggle('playing', ch === O().state.current);
    b.classList.add('chan');
    b.innerHTML = `<span class="ch-num"></span><img alt="" referrerpolicy="no-referrer"><i class="ch-mono" hidden></i><span class="meta"><b></b><small></small><i class="prog"><u></u></i></span><span class="star">★</span>`;
    b.querySelector('b').textContent = view === 'now' && nowMap.get(ch) ? titleOf(nowMap.get(ch)) : (ch.clean || cleanName(ch.name));
    if (ch.num) b.querySelector('.ch-num').textContent = ch.num;
    if (ch.logo) b.querySelector('img').src = ch.logo;
    else { b.querySelector('img').style.display = 'none'; const m = b.querySelector('.ch-mono'); m.hidden = false; m.textContent = monogram(ch.clean || cleanName(ch.name)); }
    b.querySelector('.star').style.visibility = T().isFav(ch.id) ? 'visible' : 'hidden';
    paintRow(b, ch);
    return b;
  }
  // Two letters for a channel without a logo ("CBS News Detroit" → "CN"), skipping country prefixes like "US -"
  const monogram = (n) => { const w = stripLang(n).replace(/[^\p{L}\p{N} ]/gu, ' ').split(/\s+/).filter(Boolean); return ((w[0]?.[0] || '') + (w[1]?.[0] || w[0]?.[1] || '')).toUpperCase(); };
  const scoreView = () => view === 'now' && genre === SCORES;
  const posterView = () => view === 'now' && genre === 'Movies';
  const titleOf = (it) => it.sp?.title || it.p.title;
  function paintRow(b, ch) {
    if (b.classList.contains('movie')) { const it = nowMap.get(ch); if (it) fillMovie(b, ch, it); return; }
    if (b.classList.contains('daybtn')) return;
    if (b.classList.contains('game')) { fillGame(b, ch, ch._game); return; }
    if (view === 'now') {
      const it = nowMap.get(ch);
      if (!it) return;
      const small = b.querySelector('small'), prog = b.querySelector('.prog');
      small.textContent = `${ch.clean || cleanName(ch.name)}  ·  ${it.sp?.status ? `${it.sp.status}  ·  ` : ''}${leftText(it.p)}`;
      small.style.display = '';
      prog.classList.add('on');
      prog.firstElementChild.style.width = `${Math.round(Math.min(100, Math.max(0, ((Date.now() - it.p.start) / (it.p.stop - it.p.start)) * 100)))}%`;
      return;
    }
    const nn = T().guide.peek(ch); // looks only; requestAround() asks for what's near the cursor
    const small = b.querySelector('small'), prog = b.querySelector('.prog');
    if (nn?.now) {
      small.textContent = `${nn.now.title}  ·  ${leftText(nn.now)}`;
      small.style.display = '';
      prog.classList.add('on');
      prog.firstElementChild.style.width = `${Math.round(((Date.now() - nn.now.start) / (nn.now.stop - nn.now.start)) * 100)}%`;
    } else {
      // Inside a group the group name on every row is noise; show it only when browsing everything.
      small.textContent = group ? '' : (ch.group || '');
      small.style.display = small.textContent ? '' : 'none';
      prog.classList.remove('on');
    }
  }
  // The guide loads a few channels at a time from a queue that keeps only the most recent requests and serves
  // the newest first. Asking for a whole page of rows in order therefore dropped the ones on screen in any
  // group bigger than ~60. Ask only around the cursor, far to near, so the highlighted channel is served first.
  function requestAround(i) {
    const g = T().guide;
    if (!g.available()) return;
    if (g.source?.xtream) {
      const lo = Math.max(0, i - 4), hi = Math.min(listCache.length - 1, i + 14);
      for (let k = hi; k >= lo; k--) if (k !== i && listCache[k]) g.request(listCache[k]);
    }
    if (listCache[i]) g.nowNext(listCache[i]); // the channel itself last: it is served first (and starts an XMLTV load)
  }
  function addRows() {
    const next = listCache.slice(shown, shown + ROW_PAGE);
    next.forEach((ch, k) => {
      if (scoreView() && ch._sect) bodyEl.append(el('div', 'tvh-sect', esc(ch._sect)));
      (searchRowsEl || bodyEl).append(rowFor(ch, shown + k));
    });
    shown += next.length;
  }
  let holdFired = false, rowPressed = false, zapPressed = false, zapHeld = false, holdTimer = 0;
  // A held OK counts after 0.55 s even when the remote sends no repeats (Android TV's WebView often sends none for the
  // centre button): the release clears the timer, so a tap never gets there.
  const armHold = (fn) => { clearTimeout(holdTimer); holdTimer = setTimeout(fn, 550); };

  // The highlighted channel in full: name, group, what's on and what's next. Long provider names are cut off
  // in the list, so this is where you can always tell two similar channels apart.
  function paintInfo(ch) {
    if (!ch || scoreView() || posterView()) { infoEl.classList.add('hidden'); return; } // the game tile already says everything
    const nn = T().guide.nowNext(ch);
    const parts = [`<div class="i-name">${esc((ch.clean || cleanName(ch.name)))}</div>`, `<div class="i-meta">${esc(ch.group || '')}</div>`];
    if (nn?.now) {
      const pct = Math.min(100, Math.max(0, ((Date.now() - nn.now.start) / (nn.now.stop - nn.now.start)) * 100));
      const sp = nowMap.get(ch)?.sp;
      parts.push(`<div class="i-now"><b>Now</b> ${esc(sp ? `${sp.title}` : nn.now.title)} <span>${esc(sp?.status ? `${sp.status} · ` : '')}until ${esc(fmtClock(nn.now.stop))}</span></div>`);
      parts.push(`<div class="i-bar"><u style="width:${pct}%"></u></div>`);
      if (nn.next) parts.push(`<div class="i-next"><b>Next</b> ${esc(nn.next.title)} <span>${esc(fmtClock(nn.next.start))}</span></div>`);
      if (view === 'now' && nn.now.desc && nn.now.desc.length > 3) parts.push(`<div class="i-desc">${esc(nn.now.desc.slice(0, 220))}</div>`);
    } else {
      parts.push('<div class="i-next dim">No programme guide for this channel</div>');
    }
    infoEl.innerHTML = parts.join('');
    infoEl.classList.remove('hidden');
  }
  // Moving right into the list tucks the category column away into a thin drawer; moving left reopens it.
  const mainEl = home.querySelector('.tvh-main');
  // Live, Movies and Shows keep it tucked away unless you're in it: the list gets the room, and the filters don't fold
  // up in front of you as the page opens
  function drawerWanted(t) { return (tab === 'live' || tab === 'vod') && !chipsEl.contains(t); }
  home.addEventListener('focusin', (e) => { mainEl.classList.toggle('drawer', drawerWanted(e.target)); paintFilterLabel(); });
  // The folded filters show the category you're in (TV: a small pill on the top line)
  function paintFilterLabel() {
    const on = chipsEl.querySelector('.tvh-chip.on:not(.mode)');
    chipsEl.dataset.cur = ((on?.querySelector('.nm') || on)?.textContent || 'Filters').replace(/\s+\d[\d,]*$/, '').trim().replace(/^Everything$/, 'All');
  }
  function settleDrawer() { // no sliding when a tab opens straight into it
    queueMicrotask(paintFilterLabel); // once the chips are in
    const m = home.querySelector('.tvh-main'), want = drawerWanted(document.activeElement);
    if (want === m.classList.contains('drawer')) return;
    m.classList.add('drawer-still'); m.classList.toggle('drawer', want);
    requestAnimationFrame(() => requestAnimationFrame(() => m.classList.remove('drawer-still')));
  }
  bodyEl.addEventListener('focusin', (e) => {
    const row = e.target.closest?.('.tvh-row');
    if (row && tab === 'vod') { vodFocusI = +row.dataset.i; return; }
    if (row && tab === 'search' && kindOf(listCache[+row.dataset.i]) !== 'live') { infoEl.classList.add('hidden'); return; } // a movie or show: its poster says it
    if (row) { requestAround(+row.dataset.i); paintInfo(listCache[+row.dataset.i]); if (guideOn() && tab === 'live') paintCap(listCache[+row.dataset.i]); }
  });
  // With a mouse, pointing at a row is enough to see its schedule
  bodyEl.addEventListener('pointerover', (e) => {
    if (e.pointerType !== 'mouse' || !guideOn() || tab !== 'live') return;
    const row = e.target.closest?.('.tvh-row');
    const ch = row && listCache[+row.dataset.i];
    if (ch && ch !== capCh) paintCap(ch);
  });

  function drawSearchResults() {
    const status = bodyEl.querySelector('.tvh-search-status');
    if (!status) return;
    const query = bodyEl.querySelector('.tvh-search-input')?.value.trim() || searchQuery;
    searchResults = matchingSearchResults(query);
    listCache = searchResults;
    shown = 0;
    if (searchRowsEl) searchRowsEl.replaceChildren();

    drawTypeahead(query);
    if (!query) {
      const groups = searchSuggestions();
      status.textContent = groups.length ? 'Popular right now. Type to search all your channels, movies and shows.'
        : 'Search live channels, movies, and shows. Focus the box and use the microphone on the on-screen keyboard to speak.';
      searchResults = listCache = groups.flatMap((g) => g.items);
      if (searchRowsEl) {
        let i = 0;
        for (const g of groups) {
          searchRowsEl.append(el('h3', 'tvh-search-head', esc(g.label)));
          for (const it of g.items) searchRowsEl.append(rowFor(it, i++));
        }
        shown = i;
      }
      return;
    } else if (!searchSubmitted || searchPending.length) {
      status.textContent = `${searchProgress || 'Searching your library'} · ${searchResults.length.toLocaleString()} matches so far`;
    } else {
      status.textContent = `${searchResults.length.toLocaleString()} result${searchResults.length === 1 ? '' : 's'}${searchErrors.length ? ` · ${searchErrors.join(' · ')}` : ''}`;
    }

    if (searchRowsEl) {
      if (searchResults.length) addRows();
      else if (query && searchSubmitted && !searchPending.length && !searchErrors.length) {
        searchRowsEl.append(el('p', 'tvh-empty tvh-search-empty', `No matches for “${esc(query)}”.`));
      }
    }
  }

  // Typeahead: the best-matching titles by kind (a few channels, films and shows) right under the box, so a couple of
  // letters and ▼ OK is enough. Each one plays or opens straight away; the full results stay below.
  const SUGG_KINDS = [['live', 'Channels', 4], ['movie', 'Movies', 3], ['series', 'Shows', 3]];
  function markMatch(title, query) {
    const words = normalizeSearchText(query).split(' ').filter(Boolean);
    if (!words.length) return esc(title);
    // Bold the start of each title word that a typed word begins (accents and case aside)
    return title.split(/(\s+)/).map((w) => {
      const n = normalizeSearchText(w);
      const hit = n && words.map((q) => (n.startsWith(q) ? q.length : 0)).reduce((a, b) => Math.max(a, b), 0);
      return hit && hit <= w.length ? `<b>${esc(w.slice(0, hit))}</b>${esc(w.slice(hit))}` : esc(w);
    }).join('');
  }
  function drawTypeahead(query) {
    const box = bodyEl.querySelector('.tvh-typeahead');
    if (!box) return;
    const keep = box.contains(document.activeElement) ? document.activeElement.dataset.i : null;
    box.replaceChildren();
    if (!normalizeSearchText(query)) { box.hidden = true; return; }
    const picked = { live: [], movie: [], series: [] }, seen = new Set();
    searchResults.forEach((it, i) => {
      const k = kindOf(it), want = SUGG_KINDS.find(([kk]) => kk === k);
      if (!want || picked[k].length >= want[2]) return;
      const pt = k === 'live' ? null : T().vod.title(it);
      const title = k === 'live' ? (it.clean || cleanName(it.name)) : (pt.title || it.name);
      const year = it.year || pt?.year || '';
      const key = `${k}|${k === 'live' ? (it.net || networkKey(title)) : normalizeSearchText(title) + year}`; // one Fox News, not East, West and HD
      if (seen.has(key)) return;
      seen.add(key);
      picked[k].push({ it, i, title, year });
    });
    for (const [k, label] of SUGG_KINDS) {
      if (!picked[k].length) continue;
      box.append(el('span', 'tvh-sugg-head', label));
      for (const { it, i, title, year } of picked[k]) {
        const b = el('button', `tvh-sugg ${k}`);
        b.type = 'button';
        b.dataset.i = i;
        b.setAttribute('role', 'option');
        const nn = k === 'live' ? T().guide.peek(it) : null;
        const sub = k === 'live' ? (nn?.now?.title ? `Now: ${nn.now.title}` : (it.group || 'Live')) : [k === 'movie' ? 'Movie' : 'Show', year, it.genre?.split(/[,/]/)[0]].filter(Boolean).join(' · ');
        b.innerHTML = `<span class="ts-ic">${ICONS[k]}</span><span class="ts-t">${markMatch(title, query)}</span>${sub ? `<small>${esc(sub)}</small>` : ''}`;
        box.append(b);
      }
    }
    box.hidden = !box.childElementCount;
    if (keep != null) (box.querySelector(`.tvh-sugg[data-i="${keep}"]`) || box.querySelector('.tvh-sugg') || bodyEl.querySelector('.tvh-search-input'))?.focus({ preventScroll: true });
  }

  // Before anything is typed: the most-watched networks you have (popular.js), then this week's trending movies and
  // shows on TMDB that your provider carries (the newest titles without a TMDB key). Typing still searches everything.
  const suggestCache = { movie: null, series: null }; // kind → { n, label, items }
  const suggestLoading = new Set();
  function popularChannels(n = 12) {
    const seen = new Set(), out = [];
    for (const ch of byPopularity(liveAll())) {
      if (out.length >= n || !viewers(ch)) break;
      const k = ch.net || networkKey(ch.clean || ch.name); // one "Fox News" tile, not its East, West and HD copies
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(ch);
    }
    return out;
  }
  function suggestedTitles(kind) {
    if (!T().hasKind(kind)) return null;
    const idx = loadVodIndex(kind), have = suggestCache[kind];
    if (have && idx.state === 'done' && have.n === idx.items.length && have.meta === heroTrending()) return have; // (again once a TMDB key is added)
    if (!suggestLoading.has(kind)) {
      suggestLoading.add(kind);
      idx.promise.then(async ({ items }) => {
        const found = heroTrending() ? await T().vod.trending(kind, items).catch(() => null) : null;
        const picks = found?.length ? found.map((x) => x.item)
          : items.filter((it) => it.logo).sort((a, b) => (b.added || 0) - (a.added || 0) || (b.rating || 0) - (a.rating || 0)).slice(0, 12);
        const what = kind === 'series' ? 'shows' : 'movies';
        suggestCache[kind] = { n: items.length, meta: heroTrending(), label: found?.length ? `Trending ${what} this week` : `New ${what}`, items: picks };
      }).catch(() => {}).finally(() => {
        suggestLoading.delete(kind);
        if (tab === 'dash' && screen() === 'home') {
          const at = document.activeElement?.closest?.('.dash-tile')?.dataset.go;
          renderBody(false);
          if (at) bodyEl.querySelector(`.dash-tile[data-go="${at}"]`)?.focus({ preventScroll: true });
        }
        if (tab === 'search' && !(bodyEl.querySelector('.tvh-search-input')?.value.trim())) {
          const a = document.activeElement, inRows = a?.closest?.('.tvh-search-results'), at = inRows ? +a.dataset.i : -1;
          drawSearchResults(); // the new titles go after the channels, so the card in focus keeps its place
          if (inRows) searchRowsEl?.querySelector(`[data-i="${at}"]`)?.focus({ preventScroll: true });
        }
      });
    }
    return have;
  }
  function searchSuggestions() {
    const groups = [];
    const ch = popularChannels();
    if (ch.length) groups.push({ label: 'Popular channels', items: ch });
    for (const kind of ['movie', 'series']) {
      const g = suggestedTitles(kind);
      if (g?.items.length) groups.push({ label: g.label, items: g.items });
    }
    return groups;
  }

  async function submitSearch(auto = false) {
    clearTimeout(searchInputTimer);
    clearTimeout(searchAutoTimer);
    const input = bodyEl.querySelector('.tvh-search-input');
    searchQuery = input?.value.trim() || '';
    if (input && !auto) input.value = searchQuery; // while typing, leave the trailing space alone
    const run = ++searchRun;
    if (!searchQuery) {
      searchSubmitted = false;
      searchErrors = [];
      searchProgress = '';
      searchPending = [];
      drawSearchResults();
      return;
    }
    searchSubmitted = true;
    searchErrors = [];
    searchProgress = '';
    resetSearchCatalogs();
    const kinds = ['movie', 'series'].filter((kind) => T().hasKind(kind) && !searchPools.has(kind));
    searchPending = [...kinds];
    drawSearchResults();

    for (const kind of kinds) {
      const label = kind === 'movie' ? 'movies' : 'shows';
      searchProgress = `Loading ${label} from your provider…`;
      drawSearchResults();
      try {
        await searchPool(kind, (p) => {
          if (run !== searchRun || !searchSubmitted) return;
          const received = ((p.received || 0) / 1048576).toFixed(1);
          const total = p.total ? ` of ${(p.total / 1048576).toFixed(1)} MB` : '';
          searchProgress = `Loading ${label} · ${received} MB${total}`;
          const status = bodyEl.querySelector('.tvh-search-status');
          if (status) status.textContent = `${searchProgress} · ${searchResults.length.toLocaleString()} matches so far`;
        });
      } catch (err) {
        if (run !== searchRun) return;
        searchErrors.push(`Couldn’t load ${label}: ${err.message}`);
      }
      if (run !== searchRun) return;
      searchPending = searchPending.filter((pending) => pending !== kind);
      searchProgress = '';
      drawSearchResults();
    }
  }

  function renderSearch() {
    bodyEl.className = 'tvh-body search';
    bodyEl.innerHTML = `<form class="tvh-search-form" role="search">
        <input class="tvh-search-input" type="search" inputmode="search" enterkeyhint="search" autocomplete="off" autocapitalize="off" spellcheck="false"
          aria-label="Search live channels, movies, and shows" placeholder="Search channels, movies, and shows…">
        <button class="btn" type="submit">Search</button>
      </form>
      <div class="tvh-typeahead" role="listbox" aria-label="Suggestions" hidden></div>
      <p class="tvh-search-status" aria-live="polite"></p>
      <div class="tvh-search-results"></div>`;
    searchRowsEl = bodyEl.querySelector('.tvh-search-results');
    const typeaheadEl = bodyEl.querySelector('.tvh-typeahead');
    const form = bodyEl.querySelector('.tvh-search-form');
    const input = bodyEl.querySelector('.tvh-search-input');
    input.value = searchQuery;
    form.addEventListener('submit', (event) => { event.preventDefault(); submitSearch(); });
    input.addEventListener('input', () => {
      searchQuery = input.value;
      clearTimeout(searchInputTimer);
      clearTimeout(searchAutoTimer);
      searchInputTimer = setTimeout(drawSearchResults, 120);
      // No Search button needed: a short pause in typing searches (and, the first time, loads) the whole library
      searchAutoTimer = setTimeout(() => submitSearch(true), 350);
    });
    typeaheadEl.addEventListener('click', (e) => {
      const b = e.target.closest?.('.tvh-sugg');
      const it = b && searchResults[+b.dataset.i];
      if (!it) return;
      if (kindOf(it) === 'live') playFromHome(it);
      else { searchRestoreI = +b.dataset.i; openVod(it, +b.dataset.i); }
    });
    resetSearchCatalogs();
    drawSearchResults();
    warmSearch(true);
  }

  // ---------- Home: one screen of tiles ----------
  // Live TV (with a wall of your channels' logos), Movies, Shows, what's on your favourites, a live score, Favorites,
  // Continue watching, Search, Playlists and Settings. Each tile opens its place; the clock and date sit by the logo.
  const HOME_ICON = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11l9-7 9 7"/><path d="M5 10v10h5v-6h4v6h5V10"/></svg>';
  const ICONS = {
    live: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6" width="18" height="13" rx="2.5"/><path d="M8 3l4 3 4-3"/></svg>',
    movie: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/></svg>',
    series: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="12" rx="2.5"/><path d="M8 21h8M12 17v4"/></svg>',
    guide: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="17" rx="2.5"/><path d="M3 9h18M8 2v4M16 2v4M7 13h4M7 17h7"/></svg>',
    star: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"/></svg>',
    resume: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M10 8.5v7l5.5-3.5z" fill="currentColor"/></svg>',
    search: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5 21 21"/></svg>',
    list: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01"/></svg>',
    gear: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
    sports: '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7l4 3-1.5 4.5h-5L8 10zM12 3v4M21 10l-5 0M3 10h5M7 20l2.5-5.5M17 20l-2.5-5.5"/></svg>',
  };
  const dashLogo = (ch) => ch.logo ? `<img alt="" src="${esc(ch.logo)}" referrerpolicy="no-referrer">` : `<i>${esc(monogram(ch.clean || cleanName(ch.name)))}</i>`;
  function liveGameForDash() {
    computeNow();
    const live = scoreData.filter((x) => x.g.when === 'live' && !x.g.leaderboard);
    const fav = live.find((x) => T().isFav(x.ch._real?.id));
    return (fav || live.find((x) => !x.ch._none) || live[0] || scoreData.find((x) => x.g.when === 'later' && !x.g.leaderboard))?.g || null;
  }
  // The film you watched last and didn't finish, with its resume point
  const resumeLast = () => contFor('movie').map((it) => ({ it, p: T().vod.progress(it) })).filter((x) => x.p?.d && x.p.t < x.p.d - 60)
    .sort((a, b) => (b.p.at || 0) - (a.p.at || 0))[0];
  function renderDash() {
    sports.wantAll();
    const all = liveAll(), favs = all.filter((c) => T().isFav(c.id));
    const now = new Date();
    const tiles = [];
    const tile = (k, cls, inner) => tiles.push(`<button class="dash-tile ${cls}" data-go="${k}">${inner}</button>`);
    if (all.length) {
      const wall = [...favs, ...all.filter((c) => !T().isFav(c.id))].sort((a, b) => !!b.logo - !!a.logo).slice(0, 12);
      const cur = O().state.current, playingLive = cur && kindOf(cur) === 'live';
      tile('live', 'big live', `<span class="dt-text"><span class="dt-pill"><i></i>LIVE</span><b class="dt-title">Live TV</b><small>${all.length.toLocaleString()} channels · ${groups().length.toLocaleString()} categories</small>
        <span class="dt-cta">${playingLive ? `▶ Back to ${esc(cur.clean || cleanName(cur.name))}` : '▶ Watch now'}</span></span><span class="dt-wall">${wall.map((c) => `<span>${dashLogo(c)}</span>`).join('')}</span>`);
    }
    for (const kind of ['movie', 'series']) {
      if (!T().hasKind(kind)) continue;
      // What you're part-way through; with nothing to pick up, this week's trending titles you have (newest without TMDB)
      const cont = contFor(kind).filter((x) => x.logo).slice(0, 3);
      const tr = cont.length ? null : suggestedTitles(kind);
      const pics = cont.length ? cont : (tr?.items || []).filter((x) => x.logo).slice(0, 3);
      tile(kind, `vodt ${kind}`, `<span class="dt-head">${ICONS[kind]}<b>${kind === 'movie' ? 'Movies' : 'Shows'}</b></span>
        <span class="dt-posters">${pics.map((x) => `<img alt="" src="${esc(x.logo)}" referrerpolicy="no-referrer">`).join('') || `<span class="dt-ghost"></span><span class="dt-ghost"></span><span class="dt-ghost"></span>`}</span>
        <small>${cont.length ? 'Pick up where you left off' : pics.length ? esc(tr.label.replace(/ this week$/, '')) : `Browse ${kind === 'movie' ? 'films' : 'series'}`}</small>`);
    }
    if (all.length) {
      const g = T().guide;
      const on = favs.map((c) => ({ c, p: g.peek(c)?.now })).filter((x) => x.p).slice(0, 3);
      tile('guide', 'wide guide', `<span class="dt-head">${ICONS.guide}<b>TV Guide</b></span>${on.length
        ? `<span class="dt-on">${on.map((x) => `<span>${dashLogo(x.c)}<span><b>${esc(x.p.title)}</b><small>${esc(x.c.clean || cleanName(x.c.name))} · ${esc(leftText(x.p))}</small></span></span>`).join('')}</span>`
        : `<small>${favs.length ? 'Your favorites have no guide right now' : `Favorite a channel (${WEB ? 'tap its ☆' : 'hold OK on it'}) to see what’s on it here`}</small>`}`);
      const gm = liveGameForDash();
      if (gm) {
        const side = (t) => `<span class="dt-team">${t.logo ? `<img alt="" src="${esc(t.logo)}" referrerpolicy="no-referrer">` : '<i></i>'}<b>${esc(t.abbr || t.name)}</b><strong>${esc(String(t.score ?? ''))}</strong></span>`;
        tile('scores', 'game', `${side(gm.away)}${side(gm.home)}<small class="${gm.live ? 'live' : ''}">${esc(gm.period || '')}</small>`);
      } else tile('scores', 'small', `<span class="dt-head">${ICONS.sports}<b>Scores</b></span><small>No games right now</small>`);
      tile('favs', 'small', `<span class="dt-head">${ICONS.star}<b>Favorites</b></span><small>${favs.length ? `${favs.length} channel${favs.length === 1 ? '' : 's'}` : 'No favorites yet'}</small>`);
    }
    const last = resumeLast(); // films resume in place; shows open their page from Shows
    if (last) {
      const { title } = T().vod.title(last.it);
      tile('resume', 'wide resume', `<span class="dt-head">${ICONS.resume}<b>Continue watching</b></span><span class="dt-resume">${last.it.logo ? `<img alt="" src="${esc(last.it.logo)}" referrerpolicy="no-referrer">` : ''}<span><b>${esc(title || last.it.name)}</b><small>${esc(fmtDur(last.p.d - last.p.t))} left${WEB ? '' : ' · hold OK to remove'}</small><i class="prog on"><u style="width:${Math.round((last.p.t / last.p.d) * 100)}%"></u></i></span></span>`);
    }
    // On the TV, Search and Settings are in the menu (and playlists live in Settings), so Home keeps to what's on:
    // Live, Movies and Shows side by side on top, then Continue watching, the guide, scores and favorites
    if (WEB) {
      tile('search', 'row', `${ICONS.search}<span><b>Search</b><small>Channels, movies and shows</small></span>`);
      const src = T().source();
      tile('playlists', 'row', `${ICONS.list}<span><b>Playlists</b><small>${esc(src?.name || 'Add a playlist')}</small></span>`);
      tile('settings', 'row', `${ICONS.gear}<span><b>Settings</b><small>Playback, look, profiles</small></span>`);
    } else {
      // Widths on a 6-column grid: the top row shares it evenly, the bottom row fills it
      const span = (k, n) => { const i = tiles.findIndex((t) => t.includes(`data-go="${k}"`)); if (i >= 0) tiles[i] = tiles[i].replace('class="dash-tile ', `class="dash-tile s${n} `); };
      const top = ['live', 'movie', 'series'].filter((k) => tiles.some((t) => t.includes(`data-go="${k}"`)));
      for (const k of top) span(k, 6 / top.length);
      // With the small player in the bottom-right corner, the bottom row keeps clear of it (4 of the 6 columns),
      // dropping favorites, then scores, if they don't fit
      const mini = html.classList.contains('mini-player') && !!O().state.current;
      const room = mini ? 4 : 6;
      let bottom = ['resume', 'guide', 'scores', 'favs'].filter((k) => tiles.some((t) => t.includes(`data-go="${k}"`)));
      const want = { resume: 2, guide: 2, scores: 1, favs: 1 };
      for (const k of ['favs', 'scores']) if (bottom.reduce((n, x) => n + want[x], 0) > room && bottom.includes(k)) { bottom = bottom.filter((x) => x !== k); const i = tiles.findIndex((t) => t.includes(`data-go="${k}"`)); tiles.splice(i, 1); }
      let left = room - bottom.reduce((n, k) => n + want[k], 0);
      for (const k of ['guide', 'resume']) if (left > 0 && bottom.includes(k)) { want[k] += left; left = 0; }
      for (const k of bottom) span(k, want[k]);
      // Top row first, whatever order the tiles were made in
      tiles.sort((a, b) => /dash-tile s\d (big|vodt)/.test(b) - /dash-tile s\d (big|vodt)/.test(a));
      if (mini) tiles.push('<span class="dash-spacer s2" aria-hidden="true"></span>');
    }
    bodyEl.className = 'tvh-body dash';
    bodyEl.innerHTML = `${!WEB ? '' : `<div class="dash-top"><span class="dash-brand"><img class="dash-mark" src="img/wordmark.svg" alt="Tuner"><span class="dash-brand-ver">v${esc(VERSION)}</span></span><span class="dash-clock"><b>${esc(now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))}</b>${esc(now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }))}</span></div>`}<div class="dash-grid">${tiles.join('')}</div>`;
    for (const img of bodyEl.querySelectorAll('.dash-grid img')) img.onerror = () => img.remove();
  }
  function dashGo(k) {
    const cur = O().state.current;
    if (k === 'live') {
      if (cur && kindOf(cur) === 'live' && html.classList.contains('tv-picture')) { closeHome(); return; }
      goTab('live'); commitView(); focusFirstInBody(); return;
    }
    if (k === 'movie' || k === 'series' || k === 'search') { goTab(k); commitView(); focusFirstInBody(); tabsEl.querySelector(`.tvh-tab[data-tab="${k}"]`) && markTabs(); return; }
    if (k === 'guide' || k === 'favs') { tab = 'live'; view = 'channels'; genre = ''; group = T().isFav && liveAll().some((c) => T().isFav(c.id)) ? FAV : ''; markTabs(); renderBody(); syncGuideMode(); focusFirstInBody(); return; }
    if (k === 'scores') { goTab('sports'); focusFirstInBody(); return; }
    if (k === 'resume') {
      const last = resumeLast();
      if (last) { closeHome(); T().vod.play(last.it, last.p.t); }
      return;
    }
    if (k === 'playlists') { openSettingsSection('playlists'); return; }
    if (k === 'settings') { openSettingsSection('playback'); return; }
  }
  bodyEl.addEventListener('click', (e) => { const t = e.target.closest?.('.dash-tile'); if (t && tab === 'dash') dashGo(t.dataset.go); });

  // ---------- Sports: leagues | games | the game ----------
  // Every game on today's scoreboards, by league, with what's happening in it and which of your channels carry it.
  const SP_LIVE = sports.SP_LIVE;
  let spLeague = SP_LIVE, spPicked = false, spKey = '';
  const spGames = () => {
    const all = sports.allGames().filter((g) => !g.leaderboard || g.standings?.length);
    const order = { live: 0, later: 1, final: 2, tomorrow: 3 };
    return all.sort((a, b) => a.leagueRank - b.leagueRank || order[a.when] - order[b.when] || (a.when === 'final' ? b.start - a.start : a.start - b.start));
  };
  // Your channels showing a game, the best first (the one the scoreboard picked, then ones whose guide names the teams)
  let spNetSig = '', spNetMap = new Map();
  function spNetIndex() {
    const list = liveAll();
    const sig = `${list.length}|${list[0]?.id}|${list[list.length - 1]?.id}`;
    if (sig === spNetSig) return spNetMap;
    spNetSig = sig;
    spNetMap = new Map();
    for (const ch of list) {
      const k = sports.channelNetKey(ch);
      if (!k) continue;
      let arr = spNetMap.get(k);
      if (!arr) { arr = []; spNetMap.set(k, arr); }
      arr.push(ch);
    }
    return spNetMap;
  }
  function carriers(g) {
    const t = Date.now(), confirmed = [], fallback = [];
    const byNet = spNetIndex();
    const pool = [];
    const seen = new Set();
    for (const n of g.networks || []) {
      const k = sports.netKey(n);
      for (const ch of byNet.get(k) || []) {
        if (!seen.has(ch)) { seen.add(ch); pool.push(ch); }
      }
    }
    for (const ch of (g.networks?.length ? pool : liveAll())) {
      if (!sports.gamesFor(ch).some((x) => x.key === g.key)) continue;
      const p = g.when === 'tomorrow' ? null : T().guide.peek(ch, g.when === 'live' || g.when === 'final' ? t : g.start + 60_000)?.now;
      const entry = { ch, p, named: p ? sports.mentions(g, p) : 0 };
      if (g.when === 'tomorrow' || sports.confirms(ch, g, p)) confirmed.push(entry);
      else if (g.when !== 'final' && g.sport !== 'Golf' && !sports.isServiceChannel(ch)) fallback.push(entry);
    }
    const out = confirmed.length ? confirmed : fallback;
    const pick = scoreData.find((x) => x.g.key === g.key && !x.ch._none)?.ch._real;
    return out.sort((a, b) =>
      (b.ch === pick) - (a.ch === pick)
      || b.named - a.named
      || (T().isFav(b.ch.id) ? 1 : 0) - (T().isFav(a.ch.id) ? 1 : 0)
      || qualityOf(b.ch.name) - qualityOf(a.ch.name));
  }
  const spLogo = (t) => (t?.logo ? `<img alt="" src="${esc(t.logo)}" referrerpolicy="no-referrer">` : `<i>${esc((t?.abbr || t?.name || '?').slice(0, 3))}</i>`);
  const spWhen = (g) => (g.when === 'live' ? `<span class="sp-live"><i></i>${esc(g.period || 'Live')}</span>` : `<span>${esc(g.period || '')}</span>`);
  function spCard(g) {
    const on = g.key === spKey ? ' on' : '';
    if (g.leaderboard) {
      return `<button class="sp-card golf${on}" data-k="${esc(g.key)}"><span class="sp-top"><b>${esc(g.league)}</b>${spWhen(g)}</span><b class="sp-name">${esc(g.title)}</b>
        <span class="sp-board">${g.standings.slice(0, 3).map((p) => `<span><u>${esc(p.position)}</u>${esc(p.name)}<strong>${esc(p.score)}</strong></span>`).join('')}</span></button>`;
    }
    const sc = g.when === 'live' || g.when === 'final';
    const team = (t, other) => `<span class="sp-team${g.when === 'final' && t.won ? ' won' : ''}${g.when === 'final' && other.won ? ' lost' : ''}">${spLogo(t)}<b>${t.rank ? `<u>${t.rank}</u>` : ''}${esc(t.name)}</b>${sc ? `<strong>${esc(String(t.score ?? ''))}</strong>` : `<small>${esc(t.record || '')}</small>`}</span>`;
    const net = g.networks?.[0] ? `<small class="sp-net">${esc(g.networks.slice(0, 2).join(' · '))}</small>` : '';
    return `<button class="sp-card${g.live ? ' live' : ''}${on}" data-k="${esc(g.key)}"><span class="sp-top"><b>${esc(g.league)}</b>${spWhen(g)}</span>${team(g.away, g.home)}${team(g.home, g.away)}${net}</button>`;
  }
  function spDetail(g) {
    if (!g) return `<div class="sp-empty">${ICONS.sports}<b>No games right now</b><small>Scores show here as soon as today’s games start</small></div>`;
    const ch = carriers(g);
    const hasNet = !ch.length && g.when === 'final' && g.networks?.length && liveAll().some((c) => sports.gamesFor(c).some((x) => x.key === g.key));
    const watch = ch.length
      ? ch.slice(0, 4).map(({ ch: c }, i) => `<button class="sp-watch${i ? '' : ' first'}" data-ch="${esc(c.id)}">${dashLogo(c)}<span><b>${i ? '' : '▶ '}Watch on ${esc(c.clean || cleanName(c.name))}</b><small>${esc([c.num && `Ch ${c.num}`, c.group].filter(Boolean).join(' · '))}</small></span></button>`).join('')
      : `<p class="sp-none">${hasNet ? `Final · aired on ${esc(g.networks.join(', '))}` : g.networks?.length ? `On ${esc(g.networks.join(', '))}, which isn’t one of your channels` : 'None of your channels is showing this'}</p>`;
    let body = '';
    if (g.leaderboard) {
      body = `<b class="sp-d-title">${esc(g.title)}</b><span class="sp-d-when">${spWhen(g)}</span>
        <div class="sp-lb">${g.standings.map((p) => `<span><u>${esc(p.position)}</u><b>${esc(p.name)}</b><strong>${esc(p.score)}</strong></span>`).join('')}</div>`;
    } else {
      const sc = g.when === 'live' || g.when === 'final';
      const big = (t) => `<span class="sp-d-team${g.when === 'final' && !t.won ? ' lost' : ''}">${spLogo(t)}<b>${esc(t.name)}</b><small>${esc([t.rank && `#${t.rank}`, t.record].filter(Boolean).join(' · '))}</small></span>`;
      const n = Math.max(g.away.lines?.length || 0, g.home.lines?.length || 0);
      const per = (i) => (g.sport === 'Baseball' ? i + 1 : g.sport === 'Soccer' ? (i ? '2H' : '1H') : g.sport === 'Hockey' ? (i < 3 ? i + 1 : 'OT') : i < 4 ? `Q${i + 1}` : 'OT');
      const box = n && sc ? `<table class="sp-box"><tr><th></th>${Array.from({ length: n }, (_, i) => `<th>${per(i)}</th>`).join('')}<th>T</th></tr>
        ${[g.away, g.home].map((t) => `<tr><td>${esc(t.abbr || t.name)}</td>${Array.from({ length: n }, (_, i) => `<td>${esc(t.lines?.[i] ?? '')}</td>`).join('')}<td><b>${esc(String(t.score ?? ''))}</b></td></tr>`).join('')}</table>` : '';
      const leaders = [...(g.away.leaders || []).map((l) => ({ ...l, t: g.away })), ...(g.home.leaders || []).map((l) => ({ ...l, t: g.home }))];
      const lead = leaders.length ? `<div class="sp-leaders"><h4>Top performers</h4>${leaders.slice(0, 6).map((l) => `<span><u>${esc(l.t.abbr || '')}</u><b>${esc(l.who)}</b><small>${esc(l.value)} ${esc(l.cat)}</small></span>`).join('')}</div>` : '';
      body = `<div class="sp-d-match">${big(g.away)}<span class="sp-d-score">${sc ? `<b>${esc(String(g.away.score ?? ''))}</b><i>–</i><b>${esc(String(g.home.score ?? ''))}</b>` : '<i>at</i>'}</span>${big(g.home)}</div>
        <span class="sp-d-when">${spWhen(g)}${g.situation ? `<span class="sp-sit">${esc(g.situation)}</span>` : ''}</span><div class="sp-watchlist">${watch}</div>${box}${lead}
        <div class="sp-facts">${[g.networks?.length && `<span><small>TV</small>${esc(g.networks.join(', '))}</span>`, g.odds?.line && `<span><small>Line</small>${esc(g.odds.line)}${g.odds.total ? ` · O/U ${esc(String(g.odds.total))}` : ''}</span>`, g.venue && `<span><small>Venue</small>${esc(g.venue)}</span>`, g.note && `<span><small>Note</small>${esc(g.note)}</span>`].filter(Boolean).join('')}</div>`;
    }
    return `<span class="sp-d-league">${esc(g.league)}</span>${body}${g.leaderboard ? `<div class="sp-watchlist">${watch}</div>` : ''}`;
  }
  const SP_SHORT = { "Men's College Basketball": "NCAA Men's", "Women's College Basketball": "NCAA Women's" };
  function renderSports() {
    sports.wantAll(); ensureGuide(); computeNow();
    const games = spGames();
    const leagues = [];
    for (const g of games) if (!leagues.some((l) => l.name === g.league)) leagues.push({ name: g.league, n: 0, live: 0 });
    for (const g of games) { const l = leagues.find((x) => x.name === g.league); l.n++; if (g.live) l.live++; }
    const liveN = games.filter((g) => g.live).length;
    spLeague = sports.resolveSportsFilter(spLeague, { picked: spPicked, liveCount: liveN, leagues: leagues.map((l) => l.name) });
    const shown = games.filter((g) => !spLeague || (spLeague === SP_LIVE ? g.live : g.league === spLeague));
    if (!shown.some((g) => g.key === spKey)) spKey = (shown.find((g) => g.live) || shown[0])?.key || '';
    // One line per league: the name (shortened where ESPN's is long) and its count, with a green dot when a game is on
    const lg = (k, label, n, live) => `<button class="sp-lg${spLeague === k ? ' on' : ''}" data-lg="${esc(k)}" title="${esc(label)}"><b>${esc(SP_SHORT[label] || label)}</b><small>${live ? `<i></i>` : ''}${n}</small></button>`;
    bodyEl.className = 'tvh-body sports';
    bodyEl.innerHTML = `<nav class="sp-rail">${liveN ? lg(SP_LIVE, 'Live now', liveN, liveN) : ''}${lg('', 'All games', games.length, 0)}${leagues.map((l) => lg(l.name, l.name, l.n, l.live)).join('')}</nav>
      <div class="sp-games">${shown.length ? shown.map(spCard).join('') : `<p class="sp-none">${sports.allGames().length || games.length ? 'Nothing here right now' : 'Loading today’s games…'}</p>`}</div>
      <aside class="sp-detail">${spDetail(shown.find((g) => g.key === spKey))}</aside>`;
    for (const img of bodyEl.querySelectorAll('img')) img.onerror = () => img.remove();
  }
  const spPaintDetail = () => { const d = bodyEl.querySelector('.sp-detail'); const g = spGames().find((x) => x.key === spKey); if (d) d.innerHTML = spDetail(g); for (const img of d?.querySelectorAll('img') || []) img.onerror = () => img.remove(); };
  bodyEl.addEventListener('focusin', (e) => {
    if (tab !== 'sports') return;
    const c = e.target.closest?.('.sp-card');
    if (c && c.dataset.k !== spKey) { spKey = c.dataset.k; for (const x of bodyEl.querySelectorAll('.sp-card')) x.classList.toggle('on', x === c); spPaintDetail(); }
  });
  bodyEl.addEventListener('click', (e) => {
    if (tab !== 'sports') return;
    const l = e.target.closest?.('.sp-lg');
    if (l) { spPicked = true; spLeague = l.dataset.lg; spKey = ''; renderSports(); bodyEl.querySelector(`.sp-lg[data-lg="${CSS.escape(spLeague)}"]`)?.focus(); return; }
    const c = e.target.closest?.('.sp-card');
    if (c) {
      if (c.dataset.k !== spKey || !WEB) { spKey = c.dataset.k; for (const x of bodyEl.querySelectorAll('.sp-card')) x.classList.toggle('on', x === c); spPaintDetail(); }
      if (WEB && e.detail && innerWidth <= 900 && !c.dataset.tapped) bodyEl.querySelector('.sp-detail')?.scrollIntoView({ block: 'start', behavior: 'smooth' }); // a phone: the game page is below the list
      // OK on a game: watch it on the best channel; on a touch screen the first tap shows the game page
      if (!WEB || e.detail === 0 || c.dataset.tapped) { const g = spGames().find((x) => x.key === spKey), best = g && carriers(g)[0]; if (best) playFromHome(best.ch); else bodyEl.querySelector('.sp-detail')?.scrollIntoView?.({ block: 'nearest' }); }
      for (const x of bodyEl.querySelectorAll('.sp-card')) delete x.dataset.tapped;
      c.dataset.tapped = '1';
      return;
    }
    const w = e.target.closest?.('.sp-watch');
    if (w) { const ch = liveAll().find((x) => String(x.id) === w.dataset.ch); if (ch) playFromHome(ch); }
  });
  let spSig = '', spTimer = 0;
  sports.onChange(() => {
    if (tab !== 'sports' || !isOpen.home() || document.hidden) return;
    clearTimeout(spTimer);
    spTimer = setTimeout(() => {
      if (tab !== 'sports' || !isOpen.home() || document.hidden) return;
      const sig = spGames().map((g) => g.key + g.status).join('|');
      if (sig === spSig) return;
      spSig = sig;
      const a = document.activeElement, k = a?.closest?.('.sp-card')?.dataset.k, lgk = a?.closest?.('.sp-lg')?.dataset.lg, wch = a?.closest?.('.sp-watch')?.dataset.ch;
      renderSports();
      const back = k != null ? bodyEl.querySelector(`.sp-card[data-k="${CSS.escape(k)}"]`) : lgk != null ? bodyEl.querySelector(`.sp-lg[data-lg="${CSS.escape(lgk)}"]`) : wch ? bodyEl.querySelector(`.sp-watch[data-ch="${CSS.escape(wch)}"]`) : null;
      back?.focus({ preventScroll: true });
    }, 250);
  });
  setInterval(() => { if (!document.hidden && isOpen.home() && tab === 'sports') sports.wantAll(); }, 30000); // live scores: the boards refresh themselves when asked
  setInterval(() => { // the clock, and what's on, while Home sits open
    if (document.hidden || !isOpen.home() || tab !== 'dash') return;
    const a = document.activeElement?.closest?.('.dash-tile')?.dataset.go;
    renderDash();
    if (a) bodyEl.querySelector(`.dash-tile[data-go="${a}"]`)?.focus({ preventScroll: true });
  }, 30000);

  function renderBody(withChips = true) {
    clearTimeout(searchInputTimer);
    if (tab !== 'vod') { vodIO.disconnect(); ageRun++; }
    if (withChips) renderChips();
    searchRowsEl = null;
    parkSettings();
    bodyEl.innerHTML = '';
    bodyEl.className = `tvh-body ${tab}${tab === 'live' && scoreView() ? ' grid' : tab === 'live' && posterView() ? ' grid posters' : ''}`; // games and films are tiles
    infoEl.classList.add('hidden');
    if (tab === 'phone') return renderSettings();
    if (tab === 'search') return renderSearch();
    if (tab === 'dash') return renderDash();
    if (tab === 'sports') return renderSports();
    if (tab === 'vod') return renderVod();
    listCache = visibleList();
    shown = 0;
    if (!listCache.length) {
      bodyEl.innerHTML = `<p class="tvh-empty">${view === 'now' ? esc(guideStatus() || 'Nothing on yet.') : group === FAV ? 'No favorites yet. Hold OK on a channel to add one.' : 'No channels here.'}</p>`;
      return;
    }
    addRows();
  }

  function paintWallPicker() {
    const picker = bodyEl.querySelector('#tvWallTV'), swatches = bodyEl.querySelector('.tvh-wall-swatches');
    if (!picker || !swatches) return;
    const current = P().doc.tvWall || TV_WALL_DEFAULT;
    if (picker.value !== current) picker.value = current;
    for (const b of swatches.children) {
      const selected = b.dataset.hex === current;
      b.classList.toggle('on', selected);
      b.setAttribute('aria-pressed', String(selected));
    }
    const hsl = hexToHsl(current);
    if (!hsl) return;
    for (const [key, value, suffix] of [
      ['Hue', hsl.hue, '°'],
      ['Saturation', hsl.saturation, '%'],
      ['Lightness', hsl.lightness, '%'],
    ]) {
      const input = bodyEl.querySelector(`#tvWall${key}`);
      const output = bodyEl.querySelector(`#tvWall${key}Value`);
      if (input.value !== String(value)) input.value = String(value);
      output.value = `${value}${suffix}`;
    }
    bodyEl.querySelector('#tvWallHue').style.setProperty('--track', 'linear-gradient(90deg, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)');
    bodyEl.querySelector('#tvWallSaturation').style.setProperty('--track', `linear-gradient(90deg, hsl(${hsl.hue} 0% ${hsl.lightness}%), hsl(${hsl.hue} 100% ${hsl.lightness}%))`);
    bodyEl.querySelector('#tvWallLightness').style.setProperty('--track', `linear-gradient(90deg, #000, ${hslToHex(hsl.hue, hsl.saturation, 50)}, #fff)`);
  }

  function updateWallFromSliders() {
    const hue = bodyEl.querySelector('#tvWallHue').value;
    const saturation = bodyEl.querySelector('#tvWallSaturation').value;
    const lightness = bodyEl.querySelector('#tvWallLightness').value;
    chooseWall(hslToHex(hue, saturation, lightness));
  }

  function chooseWall(colour) {
    P().update((d) => { d.tvWall = colour === TV_WALL_DEFAULT ? '' : colour; });
    applyWall(colour);
    paintWallPicker();
  }

  // ---------- Settings ----------
  // One page: the sections down the left (across the top on a phone), the selected one on the right. With a remote,
  // the page follows focus as you move down the sections, like Live's categories; ▶ steps into it.
  const SET_SECTIONS = [
    { k: 'playlists', label: 'Playlists' },       // your playlists, with the add form under them
    { k: 'filters', label: 'Filters', groups: ['sgFilter'] },
    { k: 'playback', label: 'Playback' },         // startup, player choices; technical ones folded under Advanced
    { k: 'look', label: 'Look' },                 // background colour; on the Quest app, your room or a wall colour
    // The 3D theater's controls only mean something when the theater is the player (Playback → Player)
    { k: '3d', label: '3D & theater', groups: ['sgXr3d', 'sgTheater'], when: () => !document.body.classList.contains('flat') },
    { k: 'account', label: 'Account & sync', groups: ['sgProfile', 'sgRatings'] },
  ];
  // Older names for sections, from links and toasts that still use them
  const SET_ALIASES = { add: 'playlists', profiles: 'account', ratings: 'account' };
  // Flat player or 3D theater is only a real choice where VR is possible (or someone already picked one).
  let canTheater = !!(window.__tunerHeadset || /OculusBrowser|Quest|Pico|Wolvic/i.test(navigator.userAgent));
  try { if (/"display":"(flat|theater)"/.test(localStorage.getItem('o3xr.settings') || '')) canTheater = true; } catch { /* default */ }
  navigator.xr?.isSessionSupported?.('immersive-vr').then((ok) => { if (ok) canTheater = true; }).catch(() => {});
  const setSections = () => SET_SECTIONS.filter((x) => !x.when || x.when());
  function parkSettings() {
    // Top-level groups only (a group can sit inside another, like the file picker in Add a playlist), including
    // ones inside a folded Advanced area
    for (const g of bodyEl.querySelectorAll('.set-group:not(.set-group .set-group)')) setPark.append(g);
  }
  function openSettingsSection(k) {
    setSec = SET_ALIASES[k] || k;
    if (!isOpen.home()) openHome();
    if (tab === 'phone') { renderChips(); renderBody(false); } else goTab('phone');
    chipsEl.querySelector('.tvh-chip.on')?.focus();
  }
  function renderSettingsChips() {
    for (const { k, label } of setSections()) {
      const b = el('button', `tvh-chip set-chip${k === setSec ? ' on' : ''}`, `<span class="nm">${esc(label)}</span>`);
      b.dataset.key = k;
      const pick = () => {
        if (setSec === k) return;
        setSec = k;
        for (const c of chipsEl.children) c.classList.toggle('on', c === b);
        renderBody(false);
        bodyEl.scrollTop = 0;
      };
      b.onclick = pick;
      b.onfocus = pick;
      chipsEl.append(b);
    }
  }

  function renderSettings() {
    if (!setSections().some((x) => x.k === setSec)) setSec = 'playlists';
    bodyEl.classList.add('settings');
    bodyEl.dataset.sec = setSec;
    if (setSec === 'playlists') return renderPlaylists();
    if (setSec === 'look') return renderLook();
    if (setSec === 'playback') return renderPlayback();
    for (const id of SET_SECTIONS.find((x) => x.k === setSec).groups) bodyEl.append($(id));
    if (setSec === 'account') {
      const p = P(), a = p.active();
      const extra = el('div', 'tvh-actions set-extra');
      const mk = (label, fn, cls = 'btn ghost') => { const b = el('button', cls, esc(label)); b.onclick = fn; extra.append(b); };
      if (!WEB && a) mk('Unlink this TV', async () => { await T().forgetCopies(); P().signOut(a.id); dismissed = false; closeHome(); runSetup(); });
      if (!WEB && !a) mk('Link a phone', () => { dismissed = false; closeHome(); runSetup(); }, 'btn');
      if (extra.children.length) bodyEl.append(extra);
    }
  }

  function renderPlayback() {
    let resume = true;
    try { resume = localStorage.getItem('tuner.resumeLast') !== '0'; } catch { /* default */ }
    bodyEl.innerHTML = `
      <div class="set-resume">
        <h3>When ${WEB ? 'Tuner' : 'the app'} opens</h3>
        <div class="seg" id="resumeSeg"><button data-v="1" class="${resume ? 'active' : ''}">Where you left off</button><button data-v="0" class="${resume ? '' : 'active'}">The guide</button></div>
        <p class="tvh-note">Where you left off starts what you were watching, or the tab you were on.</p>
      </div>`;
    for (const b of bodyEl.querySelectorAll('#resumeSeg button')) {
      b.onclick = () => {
        try { localStorage.setItem('tuner.resumeLast', b.dataset.v); } catch { /* this visit only */ }
        renderBody(false);
        bodyEl.querySelector(`#resumeSeg button[data-v="${b.dataset.v}"]`)?.focus();
      };
    }
    if (canTheater) bodyEl.append($('sgDisplay'));
    bodyEl.append($('sgPlayback'));
    // Stream player, proxy and the playback log: for when something won't play, so folded away
    const adv = el('details', 'set-advanced');
    adv.open = advOpen;
    adv.ontoggle = () => { advOpen = adv.open; };
    adv.append(el('summary', '', 'Advanced'), $('sgProxy'));
    bodyEl.append(adv);
  }
  let advOpen = false;

  function renderLook() {
    // The Quest app can show your room behind the menus (index.html); the wall colour applies when that's off.
    const quest = window.__tunerHeadset === 'quest-app';
    const clear = html.classList.contains('see-through');
    bodyEl.innerHTML = `${quest ? `
      <div class="set-seethrough">
        <h3>Behind the menus</h3>
        <div class="seg" id="seeThroughSeg"><button data-v="1" class="${clear ? 'active' : ''}">Your room</button><button data-v="0" class="${clear ? '' : 'active'}">Wall colour</button></div>
        <p class="tvh-note">Your room shows through around the menus. If you see black there instead, pick Wall colour.</p>
      </div>` : ''}
      <div class="tvh-wall-setting"${quest && clear ? ' hidden' : ''}>
        <h3>Theme</h3>
        <p class="tvh-note">Black is the default. A light colour switches to the plaster look, tinted to match your wall (pick a little warmer than the wall seems; screens show colours cooler). It syncs to your profile, so the TV follows within a minute.</p>
        <div class="tvh-wall-swatches swatches row"></div>
        <div class="tvh-wall-picker">
          <label for="tvWallTV">Custom colour</label>
          <input id="tvWallTV" type="color" aria-label="Custom background colour">
          <button type="button" class="btn ghost tvh-wall-reset">Default</button>
        </div>
        <div class="tvh-wall-adjust">
          <label class="tvh-wall-axis"><span>Hue <output id="tvWallHueValue"></output></span><input id="tvWallHue" type="range" min="0" max="359" step="1"></label>
          <label class="tvh-wall-axis"><span>Saturation <output id="tvWallSaturationValue"></output></span><input id="tvWallSaturation" type="range" min="0" max="100" step="1"></label>
          <label class="tvh-wall-axis"><span>Lightness <output id="tvWallLightnessValue"></output></span><input id="tvWallLightness" type="range" min="0" max="100" step="1"></label>
        </div>
      </div>`;
    for (const b of bodyEl.querySelectorAll('#seeThroughSeg button')) {
      b.onclick = () => {
        const on = b.dataset.v === '1';
        try { localStorage.setItem('tuner.seeThrough', on ? '1' : '0'); } catch { /* this visit only */ }
        html.classList.toggle('see-through', on);
        renderBody(false);
        bodyEl.querySelector(`#seeThroughSeg button[data-v="${b.dataset.v}"]`)?.focus();
      };
    }
    const wallSwatches = bodyEl.querySelector('.tvh-wall-swatches');
    for (const [name, hex] of TV_WALLS) {
      const b = el('button', 'swatch');
      b.type = 'button';
      b.dataset.hex = hex;
      b.title = name;
      b.style.background = hex;
      b.setAttribute('aria-label', `${name} background`);
      b.onclick = () => chooseWall(hex);
      wallSwatches.append(b);
    }
    bodyEl.querySelector('#tvWallTV').onchange = (e) => chooseWall(e.target.value);
    for (const id of ['tvWallHue', 'tvWallSaturation', 'tvWallLightness']) {
      bodyEl.querySelector(`#${id}`).oninput = updateWallFromSliders;
    }
    bodyEl.querySelector('.tvh-wall-reset').onclick = () => chooseWall(TV_WALL_DEFAULT);
    paintWallPicker();
  }

  function renderPlaylists() {
    const p = P(), a = p.active(), src = T().source();
    const n = p.doc.playlists.length;
    bodyEl.innerHTML = `${WEB ? '' : `
      <div class="tvh-profile"><span class="avatar">${a ? esc(a.name.trim().charAt(0).toUpperCase()) : '·'}</span>
        <div class="grow"><div class="tvh-pname">${a ? esc(a.name) : WEB ? 'This device only' : 'Not linked to a phone'}</div><div class="tvh-sync"></div></div></div>
      <div class="tvh-syncbar"><u></u></div>`}
      <p class="tvh-note dim tvh-showing"></p>
      <div class="tvh-lists"></div>
      <div class="tvh-actions"></div>`;
    const actions = bodyEl.querySelector('.tvh-actions');
    const mk = (label, fn, cls = 'btn ghost') => { const b = el('button', cls, esc(label)); b.onclick = fn; actions.append(b); return b; };
    const lists = bodyEl.querySelector('.tvh-lists');
    for (const l of p.doc.playlists) {
      const cur = src?.url === l.url;
      const item = el('div', 'pl-item');
      const b = el('button', `btn ghost pl-row${cur ? ' cur' : ''}`, `<span>${esc(l.name)}</span>${cur ? '<small>Showing now</small>' : ''}`);
      b.onclick = async () => {
        // Stay on the menu: show that it is loading, then confirm and land on the new channel list
        if (b.disabled) return;
        b.disabled = true; b.querySelector('small')?.remove(); b.append(el('small', '', 'Loading…'));
        trace.note('picked in Settings', { name: l.name });
        await O().loadPlaylist(l.url, l.name, { fresh: false, revalidate: true }); // saved copy at once, updated behind it
        const n = liveAll().length;
        trace.note('Settings shows the result', { name: l.name, live: n, showing: T().source()?.name || null, stillOnPlaylists: isOpen.home() && tab === 'phone' && setSec === 'playlists' });
        if (n) showLoaded(l.name);
        else if (isOpen.home() && tab === 'phone' && setSec === 'playlists') renderBody(false);
      };
      // Forget asks first: one press arms it, a second one (within a few seconds) removes the playlist.
      const x = el('button', 'btn ghost pl-x', '✕');
      x.title = 'Remove from this profile';
      x.setAttribute('aria-label', `Remove ${l.name}`);
      let armed = 0;
      x.onclick = () => {
        if (!armed) {
          x.textContent = 'Remove?'; x.classList.add('armed');
          armed = setTimeout(() => { armed = 0; x.textContent = '✕'; x.classList.remove('armed'); }, 4000);
          return;
        }
        clearTimeout(armed);
        T().forgetPlaylist(l.url);
        T().toast(`Removed “${l.name}”`);
        renderBody(false);
        ([...bodyEl.querySelectorAll('.pl-row')].pop() || chipsEl.querySelector('.tvh-chip.on'))?.focus();
      };
      item.append(b, x);
      lists.append(item);
      paintAccount(b, l.url);
      paintHealth(b, l);
      paintPlaylistAudit(b, l);
    }
    if (!n) lists.innerHTML = `<p class="tvh-note dim">No playlists yet.</p>`;
    // Reload stays on the menu like picking a playlist does: it says it is loading, then lands on the fresh channel list.
    if (src?.url) {
      const r = mk('Reload channels', async () => {
        if (r.disabled) return;
        r.disabled = true; r.textContent = 'Reloading…';
        trace.note('reload picked in Settings', { name: src.name });
        await O().loadPlaylist(src.url, src.name, { fresh: true });
        if (liveAll().length) showLoaded(src.name);
        else if (isOpen.home() && tab === 'phone' && setSec === 'playlists') renderBody(false);
      });
    }
    // Test: each playlist in turn opens one well-known channel (ESPN first) for a moment, so green means it streams.
    if (n && T()?.testPlaylist) {
      const t = mk('Test playlists', async () => {
        if (t.disabled) return;
        t.disabled = true; t.textContent = 'Testing…';
        const rows = () => [...bodyEl.querySelectorAll('.tvh-lists .pl-row')];
        for (const [i, l] of p.doc.playlists.entries()) {
          if (!t.isConnected) break; // left the screen: stop testing
          paintAccount(rows()[i], l.url, true);
          setHealth(rows()[i], 'Checking…', 'dim');
          let res;
          try { res = await T().testPlaylist(l.url, (msg) => setHealth(rows()[i], msg, 'dim')); } catch (err) { res = { skipped: err.message }; }
          healthSaved[hKey(l)] = { at: Date.now(), ...healthLine(res) };
          try { localStorage.setItem('tuner.health', JSON.stringify(healthSaved)); } catch { /* full */ }
          paintHealth(rows()[i], l);
          paintPlaylistAudit(rows()[i], l);
        }
        const prev = bodyEl.querySelector('.pl-audit-box');
        const next = buildAuditSection();
        if (prev && next) prev.replaceWith(next);
        else if (prev) prev.remove();
        else if (next) bodyEl.querySelector('.set-add-title')?.before(next);
        t.disabled = false; t.textContent = 'Test playlists';
      });
    }
    if (!WEB && a) mk('Sync now', () => { P().sync(); paintSync(); });
    else if (!WEB) mk('Link a phone', () => { dismissed = false; closeHome(); runSetup(); }, 'btn');
    if (!actions.children.length) actions.remove();
    paintSync();
    renderAuditSection(bodyEl);
    // Adding one, set out like a TV's setup screen: the kinds of source on the left, the form for the one picked in the
    // middle, and this device on the right with a code to scan, since typing a link is quicker on a phone.
    // The free sources are only offered until there is a playlist.
    bodyEl.append(el('h3', 'set-add-title', n ? 'Add a playlist' : 'Add your first playlist'));
    $('sgQuick').hidden = n > 0;
    const kinds = [
      ['xtream', 'Xtream Codes', 'Server, username, password'],
      ['link', 'Playlist link', 'An M3U or M3U8 address'],
      ...(WEB ? [['file', 'Open a file', 'An .m3u saved on this device']] : []),
      ...(n ? [] : [['free', 'Free channels', 'Try it with no playlist']]),
    ];
    if (!kinds.some(([k]) => k === plSrc)) plSrc = kinds[0][0];
    const wrap = el('div', 'pl-setup');
    wrap.innerHTML = `<nav class="pl-types">${kinds.map(([k, t, d]) => `<button class="pl-type${k === plSrc ? ' on' : ''}" data-src="${k}"><b>${esc(t)}</b><small>${esc(d)}</small></button>`).join('')}</nav>
      <div class="pl-form"></div>
      <aside class="pl-device"></aside>`;
    const form = wrap.querySelector('.pl-form'), add = $('sgAdd');
    add.dataset.src = plSrc;
    form.append(add);
    const pick = (b) => {
      if (plSrc === b.dataset.src) return;
      plSrc = add.dataset.src = b.dataset.src;
      for (const x of wrap.querySelectorAll('.pl-type')) x.classList.toggle('on', x === b);
    };
    for (const b of wrap.querySelectorAll('.pl-type')) { b.onclick = () => pick(b); b.addEventListener('focus', () => { if (!WEB) pick(b); }); }
    paintDevicePanel(wrap.querySelector('.pl-device'));
    bodyEl.append(wrap);
  }
  let plSrc = 'xtream';
  // "Your device": who it belongs to, a code to scan to carry on from a phone, and a way to fetch what was added there.
  function paintDevicePanel(box) {
    const p = P(), a = p.active();
    const url = `${location.origin}/`;
    box.innerHTML = `<h4>${WEB ? 'Your phone' : 'Your device'}</h4>
      <div class="pl-qr" aria-hidden="true"></div>
      <p>${WEB ? 'Scan to open Tuner on your phone' : `Open <b>${esc(host)}</b> on your phone, or scan, to add and manage playlists`}</p>
      <dl><dt>Profile</dt><dd>${a ? esc(a.name) : WEB ? 'This device only' : 'Not linked to a phone'}</dd>
        ${a ? `<dt>Profile ID</dt><dd>${esc(a.id.slice(0, 4).toUpperCase())}-${esc(a.id.slice(4, 8).toUpperCase())}</dd>` : ''}
        <dt>Playlists</dt><dd>${p.doc.playlists.length}</dd></dl>
      <button class="btn pl-sync">${a ? '↻ Sync now' : WEB ? 'Make a profile' : 'Link a phone'}</button>
      <small>${a ? 'Added one on your phone? It shows up within a minute, or press Sync now.' : WEB ? 'A profile shares your playlists with your TVs.' : 'Linking shares your phone’s playlists with this TV.'}</small>`;
    box.querySelector('.pl-sync').onclick = () => {
      if (a) { P().sync(); paintSync(); T().toast('Syncing…'); return; }
      if (WEB) { openSettingsSection('account'); return; }
      dismissed = false; closeHome(); runSetup();
    };
    import('./qr.js').then(({ styledQr }) => { const q = box.querySelector('.pl-qr'); if (q) q.innerHTML = styledQr(url); }).catch(() => box.querySelector('.pl-qr')?.remove());
  }

  // A playlist finished loading from Settings: say so and land on its channels.
  function showLoaded(name) {
    const n = liveAll().length;
    tab = 'live'; group = ''; genre = ''; autoView();
    T().toast(`Loaded “${name}” · ${n.toLocaleString()} channel${n === 1 ? '' : 's'}`);
    renderTabs(); renderBody();
    (bodyEl.querySelector('.tvh-row') || tabsEl.querySelector('.tvh-tab.on'))?.focus();
  }
  // Loaded from Add a playlist (a link, Xtream login, file, quick source): the same landing.
  addEventListener('tuner-playlist-loaded', (e) => {
    if (isOpen.home() && tab === 'phone' && setSec === 'playlists' && liveAll().length) showLoaded(e.detail?.name || 'playlist');
  });

  // Each playlist's account, under its name: streams in use of the limit, and when it expires. Full accounts (a channel
  // would be refused) and expired or disabled ones are flagged. Reading it doesn't use a stream, and a free stream
  // doesn't mean one will play (see Test playlists), so it is never shown in green.
  async function paintAccount(row, url, fresh = false) {
    if (!row || !T()?.account) return;
    let line = row.querySelector('.pl-acct');
    const set = (text, cls = '') => { if (!line) { line = el('small', 'pl-acct'); row.append(line); } line.className = `pl-acct ${cls}`; line.textContent = text; };
    if (fresh) set('Checking…');
    let a;
    try { a = await T().account(url); } catch { set('Stream limit unknown (the provider doesn’t say)', 'dim'); return; }
    if (!a) return; // not an Xtream account
    const days = a.expires ? Math.ceil((a.expires - Date.now()) / 864e5) : null;
    const active = !/^active$/i.test(a.status) ? a.status : '';
    const full = a.max != null && a.active != null && a.active >= a.max;
    const streams = a.max != null ? `${a.active ?? '?'} of ${a.max} stream${a.max === 1 ? '' : 's'} in use` : `${a.active ?? '?'} stream${a.active === 1 ? '' : 's'} in use`;
    const exp = a.expires ? (days <= 0 ? 'expired' : `expires in ${days} d`) : '';
    set([active && `Account ${active}`, streams + (full ? ' (full)' : ''), exp].filter(Boolean).join(' · '),
      active || full || (days != null && days <= 0) ? 'bad' : days != null && days <= 7 ? 'warn' : ''); // green is kept for a test that played
  }

  // The last playlist test, under the account line: "▶ ESPN plays (1.2 s) · 5 min ago" or "✗ ESPN refused (HTTP 401)".
  const healthSaved = (() => { try { return JSON.parse(localStorage.getItem('tuner.health')) || {}; } catch { return {}; } })();
  const hKey = (l) => l.key || l.url;
  function setHealth(row, text, cls = '') {
    if (!row) return;
    let line = row.querySelector('.pl-health');
    if (!line) { line = el('small', 'pl-health'); row.append(line); }
    line.className = `pl-health ${cls}`;
    line.textContent = text;
  }
  function paintHealth(row, l) {
    const h = healthSaved[hKey(l)];
    if (h) setHealth(row, `${h.text} · tested ${ageText(h.at)}`, h.cls);
  }
  function healthLine(res) {
    if (res?.skipped) return { text: `✗ Not tested: ${res.skipped}`, cls: 'bad' };
    if (res?.results?.[0]?.playing) return { text: `▶ ${res.results[0].channel} is playing now`, cls: 'ok' };
    const rs = res?.results || [];
    if (!rs.length) return { text: 'No channel to test', cls: 'dim' };
    const ok = rs.find((r) => r.ok);
    if (ok) return { text: `▶ ${ok.channel} plays (${(ok.ms / 1000).toFixed(1)} s${ok.via === 'proxy' ? ' via proxy' : ''})`, cls: 'ok' };
    const refused = rs.every((r) => r.status === 401 || r.status === 403);
    const why = [...new Set(rs.map((r) => r.why))].join(', ');
    return { text: `✗ ${rs.map((r) => r.channel).join(' and ')} ${refused ? 'refused' : 'didn’t play'} (${why})`, cls: 'bad' };
  }

  let auditOpen = false;
  function paintPlaylistAudit(row, playlist) {
    const au = T()?.audit;
    if (!row || !au) return;
    const summary = au.summarizePlaylist(au.getPlaylist(playlist));
    let line = row.querySelector('.pl-audit-line');
    if (!summary) { line?.remove(); return; }
    if (!line) { line = el('small', 'pl-audit-line'); row.append(line); }
    line.className = `pl-audit-line ${summary.cls}`;
    line.textContent = summary.text;
  }

  function buildAuditSection() {
    const au = T()?.audit;
    if (!au) return null;
    const lists = au.list();
    if (!lists.length) return null;
    const verdict = au.overallVerdict();
    const recent = au.recent(12);
    const labels = T().faultLabels || { provider: 'Provider / Playlist', proxy: 'Proxy', player: 'Player / Browser', network: 'Network', unknown: 'Unclassified' };
    const box = el('details', 'pl-audit-box');
    box.open = auditOpen;
    box.ontoggle = () => { auditOpen = box.open; };
    const summary = el('summary', `pl-audit-sum ${verdict.tone}`, `<b>Playlist audit</b><span>${esc(verdict.headline)}</span>`);
    const body = el('div', 'pl-audit-body');
    const t = verdict.totals;
    body.innerHTML = `
      <p class="pl-audit-detail">${esc(verdict.detail)}</p>
      <div class="pl-audit-pills">
        <span class="pl-pill${t.provider ? ' warn' : ''}"><b>${t.provider}</b> Provider / Playlist</span>
        <span class="pl-pill${t.proxy ? ' bad' : ''}"><b>${t.proxy}</b> Proxy</span>
        <span class="pl-pill${t.player ? ' bad' : ''}"><b>${t.player}</b> Player / Browser</span>
        <span class="pl-pill${t.network ? ' warn' : ''}"><b>${t.network}</b> Network</span>
      </div>
      <div class="pl-audit-table">
        ${lists.map((e) => {
          const attempts = e.plays.ok + e.plays.fail;
          const rate = attempts ? `${e.plays.ok}/${attempts} (${Math.round((e.plays.ok / attempts) * 100)}%)` : `${e.loads.ok} load${e.loads.ok === 1 ? '' : 's'}`;
          const avg = e.plays.startCount ? `${(e.plays.totalStartMs / e.plays.startCount / 1000).toFixed(1)}s` : '—';
          const f = e.faults;
          const flags = [
            f.provider && `${f.provider} provider`,
            f.proxy && `${f.proxy} proxy`,
            f.player && `${f.player} player`,
            f.network && `${f.network} network`,
            e.plays.drops && `${e.plays.drops} drop${e.plays.drops === 1 ? '' : 's'}`,
            e.plays.stalls && `${e.plays.stalls} stall${e.plays.stalls === 1 ? '' : 's'}`,
          ].filter(Boolean).join(' · ') || 'No faults';
          return `<div class="pl-audit-row">
            <div class="pl-audit-name"><b>${esc(e.name)}</b>${e.host ? `<small>${esc(e.host)}</small>` : ''}</div>
            <div class="pl-audit-stat"><span>${esc(rate)}</span><small>avg start ${esc(avg)}</small></div>
            <div class="pl-audit-faults">${esc(flags)}${e.loads.lastError ? `<br><span class="bad">Load error: ${esc(e.loads.lastError)}</span>` : ''}</div>
          </div>`;
        }).join('')}
      </div>
      ${recent.length ? `<div class="pl-audit-recent">
        <h4>Recent failures across playlists</h4>
        ${recent.map((r) => {
          const who = r.channel ? `${r.playlist} · ${r.channel}` : r.playlist;
          const badge = labels[r.fault] || r.fault;
          const time = new Date(r.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
          return `<div class="pl-audit-ev"><span class="pl-badge ${esc(r.fault)}">${esc(badge)}</span><b>${esc(who)}</b><small>${esc(time)}${r.code ? ` · ${esc(r.code)}` : ''}</small><p>${esc(r.summary)}</p></div>`;
        }).join('')}
      </div>` : ''}
      <div class="row pl-audit-actions">
        <button type="button" class="btn ghost pl-audit-copy">Copy audit report</button>
        <button type="button" class="btn ghost pl-audit-clear">Clear audit</button>
      </div>`;
    body.querySelector('.pl-audit-copy').onclick = async () => {
      try { await navigator.clipboard.writeText(T().auditReport?.() || au.formatReport()); T().toast('Audit report copied'); }
      catch { T().toast('Couldn’t copy. Open Settings → Playback → Advanced to copy manually.', true); }
    };
    body.querySelector('.pl-audit-clear').onclick = () => {
      au.clear();
      T().toast('Audit history cleared');
      renderBody(false);
    };
    box.append(summary, body);
    return box;
  }
  function renderAuditSection(container) {
    const box = buildAuditSection();
    if (box) container.append(box);
  }

  // Live sync line: what it's doing now, or when it last finished and what it found.
  function paintSync() {
    const line = bodyEl.querySelector('.tvh-sync'), bar = bodyEl.querySelector('.tvh-syncbar'), showing = bodyEl.querySelector('.tvh-showing');
    const src = T().source();
    if (showing) showing.textContent = src ? `Showing “${src.name}”${src.savedAt ? `, downloaded ${ageText(src.savedAt)}` : ''}` : 'No channel list loaded';
    if (!line) return;
    const p = P(), a = p.active(), st = p.status;
    if (!a) { line.textContent = WEB ? 'Not synced. Make a profile under Account & sync to share playlists with your other devices.' : 'Link a phone to get your playlists'; bar.classList.remove('on'); return; }
    const busy = st.state === 'syncing' || st.state === 'pending';
    const detail = `${p.doc.playlists.length} playlist${p.doc.playlists.length === 1 ? '' : 's'} · #${a.id.slice(0, 4)} v${a.version}${p.store ? ` · ${p.store === 'durable' ? 'durable' : 'kv'}` : ''}`;
    line.className = `tvh-sync ${st.state === 'offline' || st.state === 'error' ? 'bad' : ''}`;
    line.textContent = busy ? st.message || 'Syncing…'
      : st.state === 'synced' ? `Synced ${ageText(st.at)} · ${detail}`
      : `${st.message || 'Not synced'} · ${detail}`;
    bar.classList.toggle('on', busy);
  }
  setInterval(() => {
    if (document.hidden || !isOpen.home() || tab !== 'phone') return;
    if (setSec === 'profiles' || setSec === 'playlists') paintSync();
    if (setSec === 'look') paintWallPicker();
  }, 400);
  const ageText = (t) => {
    const m = Math.round((Date.now() - t) / 60000);
    return m < 2 ? 'just now' : m < 120 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
  };
  
  // Opened from the picture (◀ or OK while a channel plays), Home becomes a guide: the list on the left and
  // the show carrying on in a window on the right. Without a picture it is the plain full-screen Home.
  const cap = el('div', 'tvh-cap');
  home.append(cap);
  // The channel the details panel describes: the highlighted row, else what's playing
  let capCh = null, capHtml = '', prevHtml = '';
  const capPrev = el('div', 'tvh-prev');
  document.body.append(capPrev); // above the picture window, which sits above Home
  function paintCap(ch) {
    if (ch !== undefined) capCh = ch;
    const cur = O().state.current;
    let c = capCh?._real || capCh;
    if (!c || c._none || c._day || kindOf(c) !== 'live') c = cur && kindOf(cur) === 'live' ? cur : null;
    if (!c && tab === 'live') c = listCache.map((x) => x?._real || x).find((x) => x && !x._none && !x._day && kindOf(x) === 'live') || null; // nothing picked yet: the first channel
    // The empty picture window: nothing is playing yet, or a channel is still tuning
    const prev = cur ? `<b>Tuning…</b><small>${esc(cur.clean || cleanName(cur.name))}</small>` : `<b>Nothing playing</b><small>${WEB && !QB ? 'Pick a channel to watch it here' : 'Press OK on a channel to watch it here'}</small>`;
    if (prev !== prevHtml) { prevHtml = prev; capPrev.innerHTML = prev; }
    if (!c) { cap.innerHTML = ''; capHtml = ''; return; }
    const playingIt = !!cur && (c === cur || c.id === cur.id);
    const list = T().guide.programmes(c); // schedules a load when it isn't known yet
    const now = Date.now();
    const sched = scheduleFor(list, now);
    const live = sched.find((x) => x.live)?.p;
    const name = c.clean || cleanName(c.name);
    const logo = c.logo ? `<img alt="" src="${esc(c.logo)}" referrerpolicy="no-referrer">` : `<i class="ch-mono">${esc(monogram(name))}</i>`;
    const tag = playingIt ? '<span class="cap-tag on">Playing</span>' : `<span class="cap-tag">${WEB && !QB ? 'Tap to watch' : 'OK to watch'}</span>`;
    // How to favorite, right where you look at a channel (the remote has no other way to show it)
    const fav = T().isFav(c.id);
    const favLine = `<div class="cap-fav${fav ? ' on' : ''}"><b>${fav ? '★ Favorite' : '☆ Favorite'}</b><small>${WEB && !QB ? (fav ? 'tap ☆ in the list to remove' : 'tap ☆ in the list') : (fav ? 'hold OK to remove' : 'hold OK on the channel')}</small></div>`;
    const parts = [`<div class="cap-head">${logo}<div class="cap-id"><b>${esc(name)}</b><span class="cap-sub">${tag}<small>${c.num ? `${c.num} · ` : ''}${esc(c.group || '')}</small></span></div></div>`, favLine];
    if (live) {
      parts.push(`<div class="cap-now"><b>${esc(live.title)}</b><small>${esc(fmtClock(live.start))} – ${esc(fmtClock(live.stop))} · ${esc(leftText(live, now))}</small></div>`);
      parts.push(`<i class="prog on"><u style="width:${Math.round(progressOf(live, now) * 100)}%"></u></i>`);
      if (live.desc && live.desc.length > 3) parts.push(`<p class="cap-desc">${esc(live.desc)}</p>`);
    }
    if (sched.length) {
      let day = '';
      const rows = [];
      for (const x of sched) {
        if (x.day !== day) { if (day || x.day !== 'Today') rows.push(`<li class="day">${esc(x.day)}</li>`); day = x.day; }
        rows.push(`<li class="${x.live ? 'live' : x.past ? 'past' : ''}"><span class="t">${esc(fmtClock(x.p.start))}</span><span class="n">${esc(x.p.title)}</span>${x.live ? '<em>LIVE</em>' : ''}</li>`);
      }
      parts.push(`<ol class="cap-sched">${rows.join('')}</ol>`);
    } else if (!list) parts.push('<small class="dim">Loading the schedule…</small>');
    else parts.push('<small class="dim">No programme guide for this channel</small>');
    const out = parts.join('');
    if (out !== capHtml) { capHtml = out; cap.innerHTML = out; } // the 2 s refresh mostly finds nothing new: leave the page alone
  }
  setInterval(() => { if (html.classList.contains('guide-mode')) paintCap(); }, 2000); // guide data arrives late, programmes change
  // ---------- The picture while you browse ----------
  // With Home open on Live and room for it (TV, Quest, a computer, an iPad on its side), the guide is three panes:
  // categories, channels, and the picture in a window with the highlighted channel's schedule under it. Anywhere
  // else in Home or on a title's page, a playing picture shrinks into a mini player in a corner.
  let guideSession = false, savedNav = null, guidePictureReturn = null;
  const wide = () => !WEB || QB || (innerWidth >= 1000 && innerHeight >= 520); // a TV's WebView is often 960 × 540
  const guideOn = () => html.classList.contains('guide-mode');
  const miniOn = () => html.classList.contains('mini-player');
  let miniCorner = (() => { try { return localStorage.getItem('tuner.miniCorner') || 'br'; } catch { return 'br'; } })();
  const ICON = {
    play: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>',
    pause: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M7 5h4v14H7zM13 5h4v14h-4z" fill="currentColor"/></svg>',
    sound: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/></svg>',
    muted: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9h4l5-4v14l-5-4H4z" fill="currentColor"/><path d="M17 9l5 6M22 9l-5 6"/></svg>',
    move: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3"/></svg>',
    full: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>',
    close: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  };
  const mini = el('div', 'mini-bar hidden');
  mini.innerHTML = `<button data-a="play" aria-label="Pause"></button><button data-a="full" class="mini-name"></button><button data-a="mute" aria-label="Mute"></button>
    <button data-a="move" aria-label="Move to another corner" title="Move (drag, or tap for the next corner)">${ICON.move}</button><button data-a="full" aria-label="Full screen" title="Full screen">${ICON.full}</button><button data-a="close" aria-label="Stop and close" title="Stop and close">${ICON.close}</button>`;
  document.body.append(mini);
  let miniLast = { paused: null, muted: null, label: null };
  function paintMini() {
    const v = T()?.video, c = O()?.state.current;
    if (!v || !c) return;
    const label = kindOf(c) === 'live' ? (c.clean || cleanName(c.name)) : playLabels(c).title;
    if (miniLast.paused === v.paused && miniLast.muted === v.muted && miniLast.label === label) return;
    const pb = mini.querySelector('[data-a="play"]'), mb = mini.querySelector('[data-a="mute"]');
    if (miniLast.paused !== v.paused) { pb.innerHTML = v.paused ? ICON.play : ICON.pause; pb.setAttribute('aria-label', v.paused ? 'Play' : 'Pause'); }
    if (miniLast.muted !== v.muted) { mb.innerHTML = v.muted ? ICON.muted : ICON.sound; mb.setAttribute('aria-label', v.muted ? 'Unmute' : 'Mute'); }
    if (miniLast.label !== label) {
      const n = mini.querySelector('.mini-name');
      n.textContent = label; n.title = `${label}: full screen`;
    }
    miniLast = { paused: v.paused, muted: v.muted, label };
  }
  function miniFull() {
    if (isOpen.detail()) closeDetail(false);
    if (isOpen.home()) closeHome();
    syncPicture();
  }
  mini.addEventListener('click', (e) => {
    const a = e.target.closest('button')?.dataset.a;
    const v = T().video;
    if (a === 'play') { T().togglePlay(); setTimeout(paintMini, 50); }
    else if (a === 'mute') { v.muted = !v.muted; paintMini(); }
    else if (a === 'move') { if (!miniDragged) setCorner(nextCorner(miniCorner)); }
    else if (a === 'full') miniFull();
    else if (a === 'close') {
      T().stop();
      html.classList.remove('tv-picture');
      syncPicture();
      markRowsPlaying();
      (bodyEl.querySelector('.tvh-row') || tabsEl.querySelector('.tvh-tab.on'))?.focus();
    }
  });
  function setCorner(c) {
    miniCorner = c;
    try { localStorage.setItem('tuner.miniCorner', c); } catch { /* fine */ }
    for (const k of ['br', 'bl', 'tl', 'tr']) html.classList.toggle(`mini-${k}`, k === c);
  }
  setCorner(miniCorner);
  // Drag the move handle (mouse or finger): the window follows, and snaps to the nearest corner when let go
  let miniDrag = null, miniDragged = false, miniReturn = null;
  mini.querySelector('[data-a="move"]').addEventListener('pointerdown', (e) => {
    miniDragged = false;
    miniDrag = { x: e.clientX, y: e.clientY };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  });
  mini.querySelector('[data-a="move"]').addEventListener('pointermove', (e) => {
    if (!miniDrag) return;
    const dx = e.clientX - miniDrag.x, dy = e.clientY - miniDrag.y;
    if (!miniDragged && Math.hypot(dx, dy) < 8) return;
    miniDragged = true;
    for (const x of [$('flatStage'), mini]) if (x) x.style.translate = `${dx}px ${dy}px`;
  });
  const endDrag = (e) => {
    if (!miniDrag) return;
    miniDrag = null;
    if (!miniDragged) return;
    const r = $('flatStage')?.getBoundingClientRect();
    for (const x of [$('flatStage'), mini]) if (x) x.style.translate = '';
    if (r) setCorner(nearestCorner(r.left + r.width / 2, r.top + r.height / 2, innerWidth, innerHeight));
    setTimeout(() => { miniDragged = false; }, 0); // the click that follows a drag doesn't also step the corner
    e.preventDefault?.();
  };
  mini.querySelector('[data-a="move"]').addEventListener('pointerup', endDrag);
  mini.querySelector('[data-a="move"]').addEventListener('pointercancel', endDrag);
  for (const ev of ['play', 'pause', 'volumechange']) T()?.video?.addEventListener(ev, paintMini);
  addEventListener('o3xr-ready', () => { for (const ev of ['play', 'pause', 'volumechange']) T().video.addEventListener(ev, paintMini); }, { once: true });
  function syncPicture() {
    const stage = $('flatStage');
    const cur = O()?.state.current;
    const guide = !!stage && isOpen.home() && tab === 'live' && wide();
    const miniNow = !!stage && !!cur && !casting() && !guide && (isOpen.home() || isOpen.detail()) && !isOpen.setup();
    const was = guideOn();
    html.classList.toggle('guide-mode', guide);
    const miniWas = html.classList.contains('mini-player');
    html.classList.toggle('mini-player', miniNow);
    if (miniWas !== miniNow && !WEB && tab === 'dash' && isOpen.home()) renderDash(); // Home makes room for it
    mini.classList.toggle('hidden', !miniNow);
    if (!miniNow && mini.contains(document.activeElement)) document.activeElement.blur();
    if (miniNow) paintMini();
    if (stage) {
      const clickable = (guide && !!cur) || miniNow;
      const wantTab = clickable ? (guide ? '0' : '-1') : '';
      if (stage._tTab !== wantTab) {
        stage._tTab = wantTab;
        if (clickable) {
          stage.setAttribute('tabindex', wantTab);
          stage.setAttribute('role', 'button');
          stage.setAttribute('aria-label', 'Return to full-screen playback');
        } else {
          stage.removeAttribute('tabindex');
          stage.removeAttribute('role');
          stage.removeAttribute('aria-label');
        }
      }
      if (!guide) guidePictureReturn = null;
    }
    if (guide && !was) paintCap();
  }
  const syncGuideMode = syncPicture;
  addEventListener('resize', () => syncPicture());
  function focusGuidePicture(from) {
    if (!guideOn() || tab !== 'live' || !O().state.current) return false;
    const stage = $('flatStage');
    if (!stage) return false;
    guidePictureReturn = from;
    stage.focus();
    return true;
  }
  function openHome(opts = {}) {
    if (screen() === 'setup') return;
    T()?.guide?.setBackgroundPaused?.(false);
    menuViaBack = false;
    closeZap();
    hideOsd();
    guideSession = (!WEB || QB) && !opts.menu && document.documentElement.classList.contains('tv-picture') && !!O().state.current; // the picture window is for the guide, not the main menu
    // From the picture you get the live guide; coming back from a title's page you stay where you were (Movies / Shows)
    if (guideSession && !opts.keepTab && tab !== 'live' && liveAll().length) { tab = 'live'; group = ''; genre = ''; }
    // ▲▼ from the picture: the playing channel's folder, as a plain channel list (put back as it was when Home closes)
    if (opts.browse && O().state.current && liveAll().length) {
      savedNav ??= { tab, view, group, genre };
      tab = 'live'; view = 'channels'; genre = ''; group = O().state.current.group || '';
    }
    home.classList.remove('hidden');
    document.documentElement.classList.add('home-open');
    ready();
    P().pull(); // anything new from the phone
    checkUpdate('timer');
    libSeen = libSig();
    autoView();
    if (view === 'now') { ensureGuide(); computeNow(true); }
    renderTabs();
    renderBody();
    syncGuideMode();
    requestAnimationFrame(() => {
      let row = bodyEl.querySelector('.tvh-row.playing') || bodyEl.querySelector('.tvh-row');
      if (tab === 'search' && searchRestoreI != null) {
        const i = searchRestoreI;
        searchRestoreI = null;
        while (shown <= i && shown < listCache.length) addRows();
        row = bodyEl.querySelector(`.tvh-row[data-i="${i}"]`) || row;
      } else if (tab === 'search') row = null;
      if (opts.browse && row) { // one step from the playing channel, without tuning it
        const i = +row.dataset.i + opts.browse;
        while (shown <= i && shown < listCache.length) addRows();
        row = bodyEl.querySelector(`.tvh-row[data-i="${Math.max(0, Math.min(listCache.length - 1, i))}"]`) || row;
      }
      if (heroRestore) { heroRestore = false; if (tab === 'vod') row = bodyEl.querySelector('.tvh-hero') || row; }
      (row || (tab === 'search' ? bodyEl.querySelector('.tvh-search-input') : bodyEl.querySelector('button')) || tabsEl.querySelector('.tvh-tab[data-tab="live"]') || tabsEl.querySelector('.tvh-tab'))?.focus();
      row?.scrollIntoView({ block: 'center' });
    });
  }
  function closeHome() { ageRun++; menuViaBack = false; closeProfileMenu(); home.classList.add('hidden'); document.documentElement.classList.remove('home-open'); guideSession = false; syncGuideMode(); syncGuidePause();
    if (savedNav) { ({ tab, view, group, genre } = savedNav); savedNav = null; } document.activeElement?.blur?.(); }
  // A playlist can finish loading (or change after a sync) while Home is already open: rebuild instead of
  // leaving the old list on screen.
  let libSeen = '';
  const libSig = () => { const l = liveAll(); return `${l.length}|${l[0]?.id}|${l[l.length - 1]?.id}`; };
  setInterval(() => {
    if (document.hidden || !isOpen.home()) return;
    const sig = libSig();
    if (sig === libSeen) return;
    if (trace.recent()) trace.note('menu redrawn with the new list', { live: liveAll().length, tab, view });
    libSeen = sig;
    group = ''; genre = '';
    autoView();
    if (view === 'now') { ensureGuide(); computeNow(true); }
    const hadFocus = home.contains(document.activeElement);
    renderTabs();
    renderBody();
    if (!hadFocus || document.activeElement === document.body) bodyEl.querySelector('.tvh-row')?.focus();
  }, 1000);
  // While the guide is still arriving the kinds and their counts change under you. Update the left column in place
  // (keeping focus), and rebuild the list only if you are not in it.
  let nowSig = '', nowSettled = false;
  setInterval(() => {
    if (document.hidden || !isOpen.home() || tab !== 'live' || view !== 'now') return;
    // Once the guide is in, what's on only changes as programmes end: look again every 30 s, not every 1.5 s (going
    // through every channel took a noticeable slice of a Chromecast's time, under your key presses)
    const pr = T().guide.progress();
    if (pr.state === 'ready' && nowSettled && Date.now() - nowAt < 30000) return;
    nowSettled = pr.state === 'ready';
    computeNow(true);
    // The default view is On now; if the guide finished loading and holds nothing, Channels is the useful one.
    const gd = T().guide;
    if (!viewChosen && pr.state === 'ready' && !nowData.length && (gd.bulkState !== 'none' || gd.xmltvState !== 'none')) {
      view = 'channels'; genre = ''; group = '';
      renderTabs(); renderBody();
      return;
    }
    const sig = `${[...nowCounts()].join()}|${pr.state}|${pr.done}|${nowData.length}|${scoreData.length}`;
    if (sig === nowSig) return;
    nowSig = sig;
    const a = document.activeElement;
    const inList = !!a?.closest?.('.tvh-body');
    const inChips = chipsEl.contains(a);
    const key = a?.dataset?.key;
    renderChips();
    if (inChips && key !== undefined) chipsEl.querySelector(`.tvh-chip[data-key="${CSS.escape(key)}"]`)?.focus();
    if (!inList) renderBody(false);
  }, 1500);
  // Rows' what's-on lines fill in as guide data arrives.
  setInterval(() => {
    if (document.hidden || !isOpen.home() || tab !== 'live' || posterView()) return;
    const f = document.activeElement?.closest?.('.tvh-row');
    const at = f ? +f.dataset.i : 0;
    for (const row of bodyEl.querySelectorAll('.tvh-row')) {
      const i = +row.dataset.i;
      if (Math.abs(i - at) > 20) continue;
      const ch = listCache[i];
      if (ch) paintRow(row, ch);
    }
    if (f) paintInfo(listCache[at]);
  }, 1500);

  // ---------- Movies and Shows ----------
  // One flat list of titles instead of the provider's folder tree: every folder that matches the "primary" patterns
  // (Settings → Content filter on the phone, default "VOD | EN*, VOD | IMDB TOP 500") is loaded and merged, and the
  // part of each folder's name after the pattern ("VOD | EN Action" → "Action") becomes a filter chip. Same layout
  // as the films in On now; OK opens the title's page; Back returns to the same tile.
  let vodKind = 'movie', vodSeq = 0, vodFocusI = 0, vodRestore = null, vodReturn = false;
  let vodItems = [], vodTags = new Map(); // what the grid is showing from, and each title's folder labels
  let vodAlias = new Map(); // id of a copy that was folded into another listing of the same title → the id that was kept
  // The same film or show is often listed in several folders, in several qualities, or twice with different ids
  // (Parsing a title is slow next to everything else here, and a library has tens of thousands: keep each one's key.)
  const vodKeys = new WeakMap();
  const vodKey = (it) => {
    let k = vodKeys.get(it);
    if (k !== undefined) return k;
    const { title, year } = T().vod.title(it);
    const t = String(title || it.name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');
    k = t ? `${t}|${it.year || year || ''}` : `id:${it.id}`;
    vodKeys.set(it, k);
    return k;
  };
  const vodDedupe = (list) => { const seen = new Set(); return list.filter((x) => { const k = vodKey(x); if (seen.has(k)) return false; seen.add(k); return true; }); };
  const vodIndex = {}; // kind → { sig, items, tags: Map(id → Set(label)), done, total, state }
  const vodTag = { movie: '', series: '' }; // selected genre / collection ('' = everything)
  const vodF = { sort: 'trending', rating: 0, year: '', age: 0 }; // trending needs TMDB; without it, recently added
  // Film (MPAA) and TV (Parental Guidelines) ratings on one scale; the menu is "up to" a level, in each system's terms
  const AGE = { 'TV-Y': 1, G: 2, 'TV-Y7': 2, 'TV-Y7-FV': 2, 'TV-G': 2, PG: 3, 'TV-PG': 3, 'PG-13': 4, 'TV-14': 4, R: 5, 'TV-MA': 5, 'NC-17': 6, NR: 6 };
  const AGE_MENU = { movie: [[2, 'G'], [3, 'PG'], [4, 'PG-13'], [5, 'R']], series: [[1, 'TV-Y'], [2, 'TV-G'], [3, 'TV-PG'], [4, 'TV-14'], [5, 'TV-MA']] };
  const vodMeta = new Map(); // id → { cert } for titles whose rating has been looked up
  let ageRun = 0;
  const SORTS = [['trending', 'Trending'], ['added', 'Recently added'], ['rt', 'Rotten Tomatoes'], ['rating', 'Top rated'], ['year', 'Newest'], ['title', 'A–Z']];
  const YEARS = [['', 'Any'], ['2020', '2020s'], ['2010', '2010s'], ['2000', '2000s'], ['1990', '1990s'], ['old', 'Before 1990']];
  const normName = (s) => String(s).toUpperCase().replace(/[\s|:\-–_]+/g, ' ').trim();
  const pretty = (s) => (s === s.toUpperCase() ? s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\bImdb\b/, 'IMDB').replace(/\bTv\b/, 'TV') : s);
  const isCollection = (label) => /\b(top|imdb|best|collection|oscar|award|classics?)\b/i.test(label);
  // The pattern a folder name matches (normalised), or '' if none. A trailing * allows more characters after it.
  function primaryMatch(name, pats) {
    const n = normName(name);
    for (const p of pats) {
      const pn = normName(p.replace(/\*+$/, ''));
      if (!pn) continue;
      if (n === pn || n.startsWith(`${pn} `) || (p.endsWith('*') && n.startsWith(pn))) return pn;
    }
    return '';
  }
  function vodCategorySelection(kind) {
    const pats = String(T().vod.primary?.() || '').split(',').map((s) => s.trim()).filter(Boolean);
    const all = T().vod.categories(kind) || [];
    let categories = pats.length ? all.map((c) => ({ c, m: primaryMatch(c.name, pats) })).filter((x) => x.m) : [];
    if (!categories.length) categories = all.slice(0, 60).map((c) => ({ c, m: '' }));
    return { pats, categories };
  }
  // "VOD | EN Action" matched by "VOD | EN*" → "Action"
  function folderLabel(name, matched) {
    const words = String(name).split(/[\s|:\-–_]+/).filter(Boolean);
    const skip = matched ? matched.split(' ').length : 0;
    const head = words.slice(0, skip).map((w) => w.toUpperCase()).join(' ');
    // Language tags some providers put on folder names ("[EN]", "(En)", even "[En}") say nothing on a filter chip
    const rest = (head === matched ? words.slice(skip) : words).join(' ').replace(/[[({]\s*[a-z]{2,3}\s*[\])}]/gi, ' ').replace(/\s+/g, ' ').trim();
    if (!rest && isCollection(name)) return pretty(words.filter((w) => w.toUpperCase() !== 'VOD').join(' ') || String(name)); // "VOD | IMDB TOP 500" → "IMDB Top 500"
    if (/\bclassics?\b/i.test(rest)) return 'Classics'; // "Classic Series", "Classic Movies" → one category
    return pretty(rest || 'General');
  }
  // Starts loading (or returns the load already under way). Titles land in idx.items as each folder arrives, and
  // idx.onBatch is called so the grid can show them straight away.
  function loadVodIndex(kind) {
    const { pats, categories: chosen } = vodCategorySelection(kind);
    const sig = `${libSig()}|${pats.join(',')}`;
    let idx = vodIndex[kind];
    if (idx && idx.sig === sig) return idx;
    idx = vodIndex[kind] = { sig, items: [], tags: new Map(), alias: new Map(), byKey: new Map(), done: 0, total: 0, state: 'loading', onBatch: null };
    // Small curated folders (IMDB Top 500…) first, so there is something to look at quickly
    const withLabel = chosen.map((x) => ({ ...x, label: folderLabel(x.c.name, x.m) }));
    withLabel.sort((a, b) => isCollection(b.label) - isCollection(a.label));
    idx.total = withLabel.length;
    const queue = [...withLabel];
    const worker = async () => {
      while (queue.length) {
        const { c, label } = queue.shift();
        try {
          const items = await T().vod.loadQuiet(kind, c.id);
          for (const it of items) {
            let tags = idx.tags.get(it.id);
            if (!tags) {
              const k = vodKey(it), keep = idx.byKey.get(k);
              if (keep) { // already listed under another id: one tile, with the folder labels of both
                idx.alias.set(it.id, keep.id);
                for (const f of ['logo', 'rating', 'year', 'genre', 'added']) if (!keep[f] && it[f]) keep[f] = it[f];
                idx.tags.get(keep.id)?.add(label);
                continue;
              }
              tags = new Set(); idx.tags.set(it.id, tags); idx.items.push(it); idx.byKey.set(k, it);
            }
            tags.add(label);
          }
        } catch { /* one folder failing should not lose the rest */ }
        idx.done++;
        idx.onBatch?.(false);
      }
    };
    idx.promise = Promise.all([worker(), worker(), worker()]).then(() => { idx.state = 'done'; idx.onBatch?.(true); return idx; });
    return idx;
  }
  // Continue watching, as titles of the playlist you have now. A resume point is kept by title, but the saved title
  // carries the old playlist's stream address; one from another playlist plays this playlist's copy (matched by
  // name and year), and is left out if this playlist doesn't have it. Matching needs the catalog, which loads
  // only when there is something to match.
  function contFor(kind) {
    if (!T().hasKind(kind)) return [];
    const raw = T().vod.continueList(kind) || [];
    const src = T().source()?.url || '';
    const foreign = raw.some((it) => it.src !== src);
    const idx = foreign || vodIndex[kind] ? loadVodIndex(kind) : null;
    const out = [], seen = new Set();
    for (const it of raw) {
      const hit = (idx && catalogMatch(idx, it)) || (it.src === src ? it : null);
      if (hit && !seen.has(hit.id)) { seen.add(hit.id); out.push(hit); }
    }
    if (foreign && idx.state !== 'done' && !idx.contWait) {
      idx.contWait = true;
      idx.promise.then(() => {
        if (screen() !== 'home' || tab !== 'dash') return; // Movies and Shows redraw as their titles arrive anyway
        const at = document.activeElement?.closest?.('.dash-tile')?.dataset.go;
        renderBody(false);
        if (at) bodyEl.querySelector(`.dash-tile[data-go="${at}"]`)?.focus({ preventScroll: true });
      });
    }
    return out;
  }
  // The catalog's copy of a saved title: same name and year, or same name when one of them has no year
  function catalogMatch(idx, it) {
    const k = vodKey(it), hit = idx.byKey.get(k);
    if (hit) return hit;
    if (k.startsWith('id:')) return null;
    if (idx.byTitleN !== idx.items.length) {
      idx.byTitle = new Map();
      for (const x of idx.items) { const t = vodKey(x).split('|')[0]; if (!idx.byTitle.has(t)) idx.byTitle.set(t, x); }
      idx.byTitleN = idx.items.length;
    }
    const [t, y] = k.split('|'), x = idx.byTitle.get(t);
    return x && (!y || !x.year || String(x.year) === y) ? x : null;
  }
  const vodStatusText = (idx) => `Still loading titles · ${idx.done} of ${idx.total} categories`;
  const vodSkeleton = () => Array.from({ length: 12 }, () => '<button class="tvh-row movie skel" tabindex="-1"><span class="pc-img"></span><b>&nbsp;</b><small>&nbsp;</small></button>').join('');
  const vodIO = new IntersectionObserver((es) => {
    // Scores cost a lookup each, so only posters that stay on screen for a moment ask
    for (const e of es) {
      clearTimeout(e.target._t);
      if (e.isIntersecting) e.target._t = setTimeout(() => { const it = listCache[+e.target.dataset.i]; if (it) T().vod.rating(it); }, 500);
    }
  }, { root: bodyEl });
  const vodScore = (i) => {
    const r = T().vod.peek(i), imdb = parseFloat(r?.imdb);
    return imdb > 0 ? imdb : r?.rt != null ? r.rt / 10 : +i.rating || 0;
  };
  let vodSeen = 0; // how many of the index's titles the grid has taken into account
  function vodPass(i, skipAge = false) {
    const f = vodF, tag = vodTag[vodKind];
    if (tag && !(vodTags.get(i.id) || vodTags.get(vodAlias.get(i.id)))?.has(tag)) return false;
    if (f.rating && vodScore(i) < f.rating) return false;
    if (f.year) { if (!i.year) return false; if (f.year === 'old' ? i.year >= 1990 : i.year < +f.year || i.year >= +f.year + 10) return false; }
    if (f.age && !skipAge) { const lvl = ageLevel(i); if (!lvl || lvl > f.age) return false; } // unknown counts as too old
    return true;
  }
  const ageLevel = (i) => AGE[vodMeta.get(i.id)?.cert || T().vod.peek(i)?.rated] || 0;
  // Looks up the age rating of every title in the list (TMDB allows plenty at once; results are cached in the profile)
  async function fetchAges() {
    const run = ++ageRun;
    await T().vod.metaReady?.();
    // Everything already known (from this device or the profile) is filled in at once
    for (const i of vodItems) if (!vodMeta.has(i.id)) { const hit = T().vod.metaPeek?.(i); if (hit) vodMeta.set(i.id, hit); }
    vodRefresh();
    // Only the rest is looked up
    // The titles the grid would show first (current sort, other filters applied) are checked first, so the first
    // screens fill in within seconds and the rest follow in the background
    const todo = vodItems.filter((i) => !vodMeta.has(i.id));
    const first = todo.filter((i) => vodPass(i, true)).sort(vodSortBy()), firstSet = new Set(first);
    const list = [...first, ...todo.filter((i) => !firstSet.has(i))], total = list.length;
    if (!total || ageRun !== run) return;
    let next = 0, done = 0, last = performance.now();
    const status = () => { const s = chipsEl.querySelector('.vod-age'); if (s) s.textContent = done < total ? `Checking age ratings · ${done.toLocaleString()} of ${total.toLocaleString()}` : ''; };
    const worker = async () => {
      while (next < total && ageRun === run) {
        const it = list[next++];
        try { vodMeta.set(it.id, (await T().vod.meta(it)) || { cert: '' }); } catch { vodMeta.set(it.id, { cert: '' }); }
        done++;
        if (performance.now() - last > 1200) { last = performance.now(); status(); vodRefresh(); }
      }
    };
    status();
    await Promise.all(Array.from({ length: 6 }, worker));
    if (ageRun === run) { status(); vodRefresh(); }
  }
  // Titles that now pass the filters: rebuild the grid if you are not in it, else add them to the end
  function vodRefresh() {
    if (tab !== 'vod') return;
    if (!(bodyEl.contains(document.activeElement) && bodyEl.querySelector('.tvh-row:not(.skel)'))) { renderVodList(); return; }
    const have = new Set(listCache.map((i) => i.id));
    const add = vodItems.filter((i) => !have.has(i.id) && vodPass(i));
    if (add.length) { const wasAll = shown >= listCache.length; listCache.push(...add); if (wasAll) addRows(); }
  }
  // Trending: this week's TMDB trending titles you have, most trending first, then everything else newest first
  const trendRank = { movie: null, series: null }; // kind → { n, map: id → place }
  let trendLoading = '';
  function trendRanks(kind) {
    const idx = vodIndex[kind], items = idx?.items || [], have = trendRank[kind];
    const stale = !have || (idx?.state === 'done' && have.n !== items.length);
    if (stale && items.length && trendLoading !== kind && T().vod.trendingRanks && T().vod.hasMeta()) {
      trendLoading = kind;
      const n = items.length;
      T().vod.trendingRanks(kind, items).catch(() => new Map()).then((map) => {
        trendRank[kind] = { n, map };
        // Re-order straight away unless you're already moving around the posters
        if (tab === 'vod' && vodKind === kind && vodF.sort === 'trending' && !bodyEl.contains(document.activeElement)) renderVodList();
      }).finally(() => { if (trendLoading === kind) trendLoading = ''; });
    }
    return have?.map;
  }
  const VOD_COLLATOR = new Intl.Collator(undefined, { sensitivity: 'base' });
  const sortName = (x) => (x._sn ??= cleanName(x.name));
  function vodSortBy() {
    const byAdded = (a, b) => (b.added || 0) - (a.added || 0);
    const rank = vodF.sort === 'trending' ? trendRanks(vodKind) || new Map() : null;
    return {
      trending: (a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9) || byAdded(a, b),
      added: (a, b) => (b.added || 0) - (a.added || 0),
      rt: (a, b) => (T().vod.peek(b)?.rt ?? -1) - (T().vod.peek(a)?.rt ?? -1),
      rating: (a, b) => (b.rating || 0) - (a.rating || 0),
      year: (a, b) => (b.year || 0) - (a.year || 0),
      title: (a, b) => VOD_COLLATOR.compare(sortName(a), sortName(b)),
    }[vodF.sort];
  }
  function vodList() {
    const f = vodF;
    const out = vodItems.filter((x) => vodPass(x));
    out.sort(vodSortBy());
    // Things you are part-way through come first (unless a category is picked)
    if (!vodTag[vodKind]) {
      const cont = contFor(vodKind).filter((x) => vodPass(x));
      const ids = new Set(cont.map((x) => x.id));
      return vodDedupe([...cont, ...out.filter((x) => !ids.has(x.id))]);
    }
    return out;
  }
  function renderVodChips() {
    const keep = document.activeElement?.closest?.('.tvh-chips') ? document.activeElement.dataset.key : null;
    chipsEl.innerHTML = '';
    const mode = (key, label, value, press) => {
      const b = el('button', 'tvh-chip mode', `<span class="nm">${esc(label)}</span><span class="n">${esc(value)}</span>`);
      b.dataset.key = key;
      b.onclick = () => { press(); renderVodChips(); renderVodList(); };
      chipsEl.append(b);
    };
    const cycle = (list, cur) => list[(list.indexOf(cur) + 1) % list.length];
    const sorts = T().vod.hasMeta() ? SORTS : SORTS.filter(([k]) => k !== 'trending');
    if (!sorts.some(([k]) => k === vodF.sort)) vodF.sort = sorts[0][0];
    const si = sorts.findIndex(([k]) => k === vodF.sort);
    mode('sort', 'Sort', sorts[si][1], () => { vodF.sort = sorts[(si + 1) % sorts.length][0]; });
    mode('rating', 'Rating', vodF.rating ? `${vodF.rating}+` : 'Any', () => { vodF.rating = cycle([0, 6, 7, 8], vodF.rating); });
    const yi = YEARS.findIndex(([k]) => k === vodF.year);
    mode('year', 'Year', YEARS[yi][1], () => { vodF.year = YEARS[(yi + 1) % YEARS.length][0]; });
    // Age rating: "up to" a level, in the terms of films (G…R) or shows (TV-Y…TV-MA)
    const ages = AGE_MENU[vodKind] || AGE_MENU.movie, ai = ages.findIndex(([n]) => n === vodF.age);
    mode('age', 'Age', vodF.age ? `Up to ${ages[ai]?.[1] || ''}` : 'Any', () => {
      vodF.age = ai + 1 < ages.length ? ages[ai + 1][0] : 0;
      if (vodF.age === 0 && ai === -1) vodF.age = ages[0][0];
      if (vodF.age && !T().vod.hasMeta()) { T().toast('Age ratings need a TMDB key: add one in Settings → Account & sync'); }
      if (vodF.age) fetchAges();
      else ageRun++;
    });
    if (vodF.age) chipsEl.append(el('div', 'tvh-gstatus vod-age', ''));
    // Genres and collections come from the folders the titles were found in
    const counts = new Map();
    for (const tags of vodTags.values()) for (const g of tags) counts.set(g, (counts.get(g) || 0) + 1);
    const chip = (key, label, n) => {
      const b = el('button', `tvh-chip${key === vodTag[vodKind] ? ' on' : ''}`, `<span class="nm">${esc(label)}</span><span class="n">${n}</span>`);
      b.dataset.key = `t:${key}`;
      b.onclick = () => { vodTag[vodKind] = key === vodTag[vodKind] ? '' : key; // pressing the chosen one again shows everything
       renderVodChips(); renderVodList(); chipsEl.querySelector('.tvh-chip.on:not(.mode)')?.focus(); };
      chipsEl.append(b);
    };
    const cur = vodIndex[vodKind];
    if (cur && cur.state === 'loading' && cur.done < cur.total) chipsEl.append(el('div', 'tvh-gstatus vod-status', vodStatusText(cur)));
    const labels = [...counts.keys()].sort((a, b) => a.localeCompare(b));
    if (labels.length) chipsEl.append(el('div', 'tvh-gstatus', 'Category'));
    for (const g of labels) chip(g, g, counts.get(g));
    if (keep) chipsEl.querySelector(`.tvh-chip[data-key="${CSS.escape(keep)}"]`)?.focus();
  }
  function renderVod() {
    const seq = ++vodSeq;
    infoEl.classList.add('hidden');
    listCache = [];
    const idx = loadVodIndex(vodKind);
    vodItems = idx.items;
    vodTags = idx.tags; vodAlias = idx.alias;
    idx.onBatch = (final) => { if (seq === vodSeq && tab === 'vod') vodBatch(idx, final); };
    if (idx.items.length || idx.state === 'done') {
      if (!chipsEl.contains(document.activeElement)) renderVodChips();
      renderVodList();
    } else {
      bodyEl.className = 'tvh-body vod grid posters';
      bodyEl.innerHTML = `${heroWanted() && heroCache[vodKind]?.slides.length !== 0 ? '<div class="tvh-hero-ph"></div>' : ''}${vodSkeleton()}`;
    }
  }
  // A folder finished loading (or all of them did). Update the left panel and the grid without taking the cursor away.
  function vodBatch(idx, final) {
    const st = chipsEl.querySelector('.vod-status');
    if (st) { if (idx.done >= idx.total) st.remove(); else st.textContent = vodStatusText(idx); }
    vodItems = idx.items; vodTags = idx.tags; vodAlias = idx.alias;
    const inGrid = bodyEl.contains(document.activeElement) && bodyEl.querySelector('.tvh-row:not(.skel)');
    if (!chipsEl.contains(document.activeElement) && (final || idx.done % 2 === 1 || idx.done === idx.total)) renderVodChips();
    if (final && vodF.age) fetchAges();
    if (final && inGrid) mountHero();
    if (!inGrid) {
      const onSkeleton = document.activeElement?.classList.contains('skel'); // you pressed ▼ before anything had loaded
      renderVodList();
      if (onSkeleton) bodyEl.querySelector('.tvh-row:not(.skel)')?.focus();
      return;
    }
    // Browsing right now: add the new titles to the end of what is on screen; the next filter change re-sorts everything
    const fresh = idx.items.slice(vodSeen);
    vodSeen = idx.items.length;
    const have = new Set(listCache.map((x) => x.id)), add = fresh.filter((x) => vodPass(x) && !have.has(x.id));
    if (add.length) { const wasAll = shown >= listCache.length; listCache.push(...add); if (wasAll) addRows(); }
  }
  // ---------- Trending hero ----------
  // A wide banner on top of Movies and Shows: this week's trending titles on TMDB that your provider has (so picking
  // one plays it), one at a time, changing every 8 seconds. Needs the TMDB key. On a remote: ◀ ▶ step through them,
  // OK opens the title, ▼ goes down to the posters. On touch: tap to open, swipe or tap the dots to step.
  const HERO_MS = 8000;
  const heroCache = { movie: null, series: null }; // kind → { n, slides }
  let heroLoading = '', heroTimer = 0, heroRestore = false;
  const heroWanted = () => tab === 'vod' && !vodTag[vodKind];
  const heroTrending = () => !!T().vod.trending && T().vod.hasMeta();
  // Without TMDB (or when none of this week's trending titles is in your catalog): the newest titles with art
  function heroFallback(kind, items) {
    const pick = items.filter((it) => it.logo || it.backdrop).sort((a, b) => (b.added || 0) - (a.added || 0) || (b.rating || 0) - (a.rating || 0)).slice(0, 8);
    return pick.map((item, i) => {
      const t = T().vod.title ? T().vod.title(item) : null;
      return {
        item, title: t?.title || item.clean || cleanName(item.name), overview: item.plot || '', year: item.year || '', vote: item.rating > 0 ? +item.rating : 0, genres: [],
        rank: i + 1, backdrop: item.backdrop || '', poster: item.logo || '', logo: '', kicker: item.added ? `New ${kind === 'series' ? 'on Shows' : 'in Movies'}` : 'Spotlight',
      };
    });
  }
  // Puts the banner on top of the grid if its titles are known; otherwise looks them up and adds it when they arrive.
  function mountHero() {
    if (!heroWanted() || !bodyEl.querySelector('.tvh-row:not(.skel)')) return;
    const kind = vodKind, idx = vodIndex[kind], items = idx?.items || [];
    const have = heroCache[kind], ph = () => bodyEl.querySelector('.tvh-hero-ph');
    if (have?.slides.length && !bodyEl.querySelector('.tvh-hero')) { const h = heroEl(have.slides); if (ph()) ph().replaceWith(h); else bodyEl.prepend(h); }
    // Look up again once the whole catalog is in (more titles to match), not on every folder while it loads
    const stale = !have || (idx?.state === 'done' && have.n !== items.length);
    if (!stale || !items.length) { if (!have?.slides.length) ph()?.remove(); return; }
    // Hold the banner's place while its titles are looked up, so the posters don't jump down when it arrives
    if (!bodyEl.querySelector('.tvh-hero') && !ph()) bodyEl.prepend(el('div', 'tvh-hero-ph'));
    if (heroLoading === kind) return;
    heroLoading = kind;
    const n = items.length;
    (heroTrending() ? T().vod.trending(kind, items).catch(() => null) : Promise.resolve(null)).then((found) => {
      const slides = found?.length ? found : heroFallback(kind, items);
      heroCache[kind] = { n, slides: slides || [] };
      if (tab !== 'vod' || vodKind !== kind || !heroWanted()) return;
      const old = bodyEl.querySelector('.tvh-hero');
      if (!slides?.length) { old?.remove(); ph()?.remove(); return; }
      const keep = old && old === document.activeElement ? +old.dataset.i : -1;
      const fresh = heroEl(slides, Math.max(0, keep));
      if (old) old.replaceWith(fresh); else if (ph()) ph().replaceWith(fresh); else if (bodyEl.querySelector('.tvh-row:not(.skel)')) bodyEl.prepend(fresh);
      if (keep >= 0) fresh.focus({ preventScroll: true });
    }).catch((err) => trace.note?.('Trending banner failed', { error: err.message })).finally(() => { if (heroLoading === kind) heroLoading = ''; });
  }
  function heroEl(slides, start = 0) {
    const h = el('button', 'tvh-hero');
    h.setAttribute('aria-roledescription', 'carousel');
    h.innerHTML = `<span class="hero-art">${slides.map(() => '<i></i>').join('')}</span><span class="hero-shade"></span>
      <span class="hero-info"></span>
      <span class="hero-dots">${slides.map((_, i) => `<i data-i="${i}"></i>`).join('')}</span>
      <span class="hero-strip">${slides.map((x, i) => `<i data-i="${i}">${x.poster || x.item?.logo ? `<img alt="" loading="lazy" src="${esc(x.poster || x.item.logo)}" referrerpolicy="no-referrer">` : ''}</i>`).join('')}</span>
      ${WEB ? '<span class="hero-nav prev" aria-label="Previous">‹</span><span class="hero-nav next" aria-label="Next">›</span>' : ''}`;
    h._slides = slides;
    h.onclick = () => {
      if (h._swiped) { h._swiped = false; return; }
      const s = h._slides[+h.dataset.i];
      if (!s) return;
      heroRestore = true;
      openVod(s.item, null);
    };
    for (const d of h.querySelectorAll('.hero-dots i, .hero-strip i')) d.onclick = (e) => { e.stopPropagation(); heroShow(h, +d.dataset.i); };
    for (const img of h.querySelectorAll('.hero-strip img')) img.onerror = () => img.remove();
    h.querySelector('.hero-nav.prev')?.addEventListener('click', (e) => { e.stopPropagation(); heroStep(h, -1); });
    h.querySelector('.hero-nav.next')?.addEventListener('click', (e) => { e.stopPropagation(); heroStep(h, 1); });
    // Swipe on touch screens
    let x0 = null;
    h.addEventListener('pointerdown', (e) => { x0 = e.pointerType === 'mouse' ? null : e.clientX; });
    h.addEventListener('pointerup', (e) => {
      if (x0 == null) return;
      const dx = e.clientX - x0; x0 = null;
      if (Math.abs(dx) > 50) { h._swiped = true; heroStep(h, dx < 0 ? 1 : -1); setTimeout(() => { h._swiped = false; }, 400); }
    });
    heroShow(h, start);
    return h;
  }
  function heroStep(h, d) {
    const n = h._slides.length;
    heroShow(h, (+h.dataset.i + d + n) % n);
  }
  function heroShow(h, i) {
    const s = h._slides[i];
    if (!s) return;
    h.dataset.i = i;
    const art = h.querySelectorAll('.hero-art i');
    art.forEach((a, j) => {
      // Load this backdrop and the next one only
      const sj = h._slides[j];
      if ((j === i || j === (i + 1) % art.length) && !a.style.backgroundImage && (sj.backdrop || sj.poster)) { a.style.backgroundImage = `url("${sj.backdrop || sj.poster}")`; a.classList.toggle('poster', !sj.backdrop); }
      a.classList.toggle('on', j === i);
    });
    h.querySelectorAll('.hero-dots i, .hero-strip i').forEach((d) => d.classList.toggle('on', +d.dataset.i === i));
    const p = T().vod.progress(s.item);
    const meta = [s.year || s.item.year, s.vote ? `★ ${s.vote.toFixed(1)}` : '', s.genres.slice(0, 2).join(', ')].filter(Boolean).map(esc).join('<em>·</em>');
    const info = h.querySelector('.hero-info');
    info.innerHTML = `<span class="hero-kicker">${esc(s.kicker || `#${s.rank} trending this week`)}</span>
      ${s.logo ? `<img class="hero-logo" alt="${esc(s.title)}" src="${esc(s.logo)}">` : ''}<b class="hero-title"${s.logo ? ' hidden' : ''}>${esc(s.title)}</b>
      <small class="hero-meta">${meta}</small>
      <span class="hero-plot">${esc(s.overview)}</span>
      <span class="hero-go">${p?.d ? 'Resume' : vodKind === 'series' ? 'Watch' : 'Play'}<small>${WEB ? '' : ' · OK'}</small></span>`;
    const logo = info.querySelector('.hero-logo');
    if (logo) logo.onerror = () => { logo.remove(); info.querySelector('.hero-title').hidden = false; };
    h.setAttribute('aria-label', `${s.title}, ${s.kicker || `number ${s.rank} trending this week`}`);
    // Restart the clock on every change, so a slide you just picked stays for the full time
    clearInterval(heroTimer);
    heroTimer = setInterval(() => {
      if (!h.isConnected) { clearInterval(heroTimer); return; }
      if (!isOpen.home() || document.hidden) return;
      heroStep(h, 1);
    }, HERO_MS);
  }

  function renderVodList() {
    vodIO.disconnect();
    bodyEl.className = 'tvh-body vod grid posters';
    bodyEl.innerHTML = '';
    if (vodIndex[vodKind]) vodItems = vodIndex[vodKind].items;
    listCache = vodList();
    vodSeen = vodItems.length;
    shown = 0;
    if (!listCache.length) {
      const loading = vodIndex[vodKind]?.state === 'loading';
      bodyEl.innerHTML = loading ? `${heroWanted() && heroCache[vodKind]?.slides.length !== 0 ? '<div class="tvh-hero-ph"></div>' : ''}${vodSkeleton()}` : `<p class="tvh-empty">${vodItems.length ? 'Nothing matches these filters.' : 'Nothing here yet.'}</p>`;
      return;
    }
    addRows();
    if (vodRestore != null) {
      const i = vodRestore; vodRestore = null;
      while (shown <= i && shown < listCache.length) addRows();
      const row = bodyEl.querySelector(`.tvh-row[data-i="${i}"]`) || bodyEl.querySelector('.tvh-row');
      row?.focus(); row?.scrollIntoView({ block: 'center' });
    }
    mountHero();
  }
  function vodCard(item, i) {
    const b = el('button', 'tvh-row movie vod');
    b.dataset.i = i;
    fillVod(b, item);
    vodIO.observe(b);
    return b;
  }
  function fillVod(b, item) {
    const r = T().vod.peek(item), { title } = T().vod.title(item);
    const poster = item.logo || r?.poster;
    const badge = r?.rt != null ? `<span class="pc-rt"><i>🍅</i>${r.rt}%</span>` : r?.imdb ? `<span class="pc-rt"><i>★</i>${esc(r.imdb)}</span>` : +item.rating > 0 ? `<span class="pc-rt"><i>★</i>${(+item.rating).toFixed(1)}</span>` : '';
    const p = T().vod.progress(item);
    const meta = [tab === 'search' ? (kindOf(item) === 'series' ? 'Show' : 'Movie') : '', item.year || r?.year, String(item.genre || r?.genre || '').split(/[,/]/)[0].trim()].filter(Boolean).join(' · ');
    b.innerHTML = `<span class="pc-img">${poster ? `<img alt="" src="${esc(poster)}" referrerpolicy="no-referrer">` : `<em>${esc(title || item.name)}</em>`}${badge}</span>
      <b>${esc(title || item.name)}</b><small>${esc(meta)}</small>${p?.d ? `<i class="prog on"><u style="width:${Math.round(Math.min(100, (p.t / p.d) * 100))}%"></u></i>` : ''}<span class="star">★</span>`;
    const img = b.querySelector('img');
    if (img) img.onerror = () => { const em = el('em', '', esc(title || item.name)); img.replaceWith(em); };
    b.querySelector('.star').style.visibility = T().isFav(item.id) ? 'visible' : 'hidden';
  }
  function searchLiveCard(ch, i) {
    const b = el('button', 'tvh-row movie search-live');
    b.dataset.i = i;
    const nn = T().guide.peek(ch);
    const info = [ch.group, nn?.now?.title ? `Now · ${nn.now.title}` : ''].filter(Boolean).join(' · ');
    b.innerHTML = `<span class="pc-img">${ch.logo ? `<img alt="" src="${esc(ch.logo)}" referrerpolicy="no-referrer">` : `<em>${esc(ch.clean || cleanName(ch.name))}</em>`}</span>
      <b>${esc(ch.clean || cleanName(ch.name))}</b><small>${esc(`Live${info ? ` · ${info}` : ''}`)}</small><span class="star">★</span>`;
    const img = b.querySelector('img');
    if (img) img.onerror = () => { const em = el('em', '', esc(ch.clean || cleanName(ch.name))); img.replaceWith(em); };
    b.querySelector('.star').style.visibility = T().isFav(ch.id) ? 'visible' : 'hidden';
    return b;
  }
  function openVod(item, i) {
    if (tab === 'search') { searchRestoreI = i; vodRestore = null; }
    else vodRestore = i;
    vodReturn = true;
    closeHome();
    openDetail(item);
  }

  // ---------- No-sound detection ----------
  // Chromium counts the audio it has decoded. A stream that has played for a few seconds with the volume up and
  // nothing decoded has a sound track this device cannot play (DTS, TrueHD, sometimes AC-3 / E-AC-3).
  let silent = null, silentKey = '', playSince = 0;
  const notice = el('div', 'tv-notice hidden');
  document.body.append(notice);
  let noticeTimer = 0;
  const showNotice = (text, ms = 9000) => { notice.textContent = text; notice.classList.remove('hidden'); clearTimeout(noticeTimer); noticeTimer = setTimeout(() => notice.classList.add('hidden'), ms); };
  const fixTried = new Set(); // channels we have already tried to repair the sound of
  setInterval(() => {
    const v = T()?.video, c = O()?.state.current;
    if (!v || !c) return;
    const key = `${c.id}|${v.currentSrc || ''}`;
    if (key !== silentKey) { silentKey = key; silent = null; playSince = 0; }
    if (v.paused || v.readyState < 3 || !(v.currentTime > 0)) { playSince = 0; return; }
    if (!playSince) playSince = Date.now();
    // A Matroska file with sound the built-in player cannot decode: replay it through the MKV remuxer, which converts it
    if (Date.now() - playSince >= 3500 && !fixTried.has(c.id) && v.webkitAudioDecodedByteCount === 0 && v.webkitVideoDecodedByteCount > 0 && !v.muted && v.volume > 0 && /\.mkv(\?|$)/i.test(c.url || '') && T().fixAudio) {
      fixTried.add(c.id);
      T().probeStream?.().then((p) => logEvent('silent', 'no audio decoded; trying the MKV engine', { playlist: T().source?.()?.name || null, channel: c.name, fault: 'player', code: 'silent-audio', file: p.container, contains: (p.streams || []).join(' + '), problems: p.problems })).catch(() => {});
      showNotice('This file’s audio format isn’t supported here. Converting it so it plays (the first time this downloads the decoder, which can take a minute)…', 150000);
      T().fixAudio().then((ok) => { logEvent('fix', ok ? 'MKV engine took the file' : 'MKV engine could not take the file', { engine: T().streamInfo?.().engine }); if (ok) { notice.classList.add('hidden'); } else showNotice('Couldn’t convert this audio. Press OK, then Info, to see why.'); });
      return;
    }
    if (Date.now() - playSince < 6000 || silent !== null || v.webkitAudioDecodedByteCount === undefined) return;
    silent = !v.muted && v.volume > 0 && v.webkitAudioDecodedByteCount === 0 && v.webkitVideoDecodedByteCount > 0;
    if (silent) {
      showNotice('No sound from this stream. Press OK, then Info, to see why.');
      T().probeStream?.().then((p) => {
        const contains = (p.streams || []).join(' + ');
        const src = T().source?.();
        logEvent('silent', 'still no audio decoded', { playlist: src?.name || null, channel: c.name, fault: 'player', code: 'silent-audio', engine: T().streamInfo?.().engine, file: p.container, contains });
        if (src) T().audit?.recordSilent(src, { channel: c.name, engine: T().streamInfo?.().engine || '', detail: contains ? `No decoded audio (${p.container || 'stream'}: ${contains})` : 'No decoded audio' });
      }).catch(() => {});
    }
  }, 1500);

  // A small tag while the picture is paused with no other overlay.
  const pausedTag = el('div', 'tv-paused hidden', 'Paused · OK to play · ▲ controls');
  document.body.append(pausedTag);
  // A paused film or show gets a pause screen instead: the picture dims on the left, with what you're watching, its
  // plot and the cast (TMDB photos, else the provider's names). It stays up with the control bar open, and steps
  // aside for the Audio, Captions, Episodes and Info lists.
  const pauseCard = el('div', 'tv-pause hidden');
  document.body.append(pauseCard);
  let pauseFor = '', pauseInfo = null;
  function paintPause(c) {
    const { title, sub } = playLabels(c);
    const i = pauseInfo || {};
    const cast = i.cast?.length ? i.cast : String(i.names || '').split(',').map((x) => x.trim()).filter((x) => x && x !== 'N/A').slice(0, 8).map((name) => ({ name }));
    const initials = (n) => esc(n.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase());
    const meta = [!String(title).includes(String(i.year)) && i.year, i.genre].filter(Boolean).map(esc).join(' · ');
    pauseCard.innerHTML = `<div class="tvp-body">
      <small class="tvp-kicker">Paused</small>
      <h1>${esc(title)}</h1>
      ${sub ? `<div class="tvp-sub">${esc(sub)}</div>` : ''}
      ${meta ? `<div class="tvp-meta">${meta}</div>` : ''}
      ${i.plot ? `<p class="tvp-plot">${esc(i.plot)}</p>` : ''}
      ${cast.length ? `<div class="tvp-cast">${cast.slice(0, 6).map((p) => `<div class="tvp-person"><span class="ph">${p.photo ? `<img alt="" src="${esc(p.photo)}" referrerpolicy="no-referrer">` : `<em>${initials(p.name)}</em>`}</span><b>${esc(p.name)}</b>${p.role ? `<small>${esc(p.role)}</small>` : ''}</div>`).join('')}</div>` : ''}
    </div>`;
    for (const img of pauseCard.querySelectorAll('img')) img.onerror = () => img.remove();
  }
  // What the pause screen says about a title: plot, year, genre and cast, looked up once per title
  function loadPause(c) {
    pauseFor = c.id; pauseInfo = { plot: c.plot || '', names: c.cast || '' };
    paintPause(c);
    const ep = c.kind === 'episode';
    // A show's cast belongs to the show: look it up by the show's name (TMDB search), or its TMDB id if we have it
    const showName = ep ? (c.seriesName || playLabels(c).title) : '';
    const subject = ep ? (T().vod.show?.(c.seriesId) || { kind: 'series', id: `xtream-series:${c.seriesId}`, seriesId: c.seriesId, name: showName }) : c;
    const mine = () => pauseFor === c.id;
    T().vod.details?.(ep ? subject : c).then((d) => {
      if (!mine()) return;
      const info = d && !Array.isArray(d) ? d : subject; // a show's details land on the show itself
      pauseInfo = { ...pauseInfo, plot: pauseInfo.plot || info.plot || subject.plot || '', names: pauseInfo.names || info.cast || subject.cast || '', year: c.year || info.year || T().vod.title(subject).year || '', genre: info.genre || subject.genre || '' };
      paintPause(c);
      return T().vod.cast?.(subject, ep ? { tmdb: subject.tmdb, genre: subject.genre } : info);
    }).then((cast) => { if (mine() && cast?.length) { pauseInfo = { ...pauseInfo, cast }; paintPause(c); } }).catch(() => {});
  }
  setInterval(() => {
    const v = T()?.video, c = O()?.state.current, sc = screen();
    const paused = !!(v && c && v.paused && v.readyState >= 2);
    const vod = paused && kindOf(c) !== 'live' && !rc();
    const card = vod && (sc === 'player' || (sc === 'controls' && !controlsMenu));
    if (card && pauseFor !== c.id) loadPause(c);
    pauseCard.classList.toggle('hidden', !card);
    html.classList.toggle('pause-card', card);
    pausedTag.classList.toggle('hidden', !(paused && sc === 'player' && !card));
  }, 400);

  // ---------- Player controls ----------
  // Up opens the bar without interrupting playback. Audio and Captions open a short list; OK picks and Back goes up a level.
  let controlsMenu = '', controlsTick = 0;
  let epsData = null, epsSeason = 0, epsFocusNow = false; // the episode chooser
  const seekRange = () => { const v = T().video; return v.seekable?.length ? [v.seekable.start(0), v.seekable.end(v.seekable.length - 1)] : null; };
  function seekBy(seconds) {
    const v = T().video;
    // Steering the TV only when the picture really is there and not here: a Chromecast session can be joined in the
    // background (Chrome rejoins the last one) while this page plays, and ⏩ then went to whatever the TV had loaded
    if (T().cast?.state() === 'connected' && !localPicture()) { T().cast.seekBy(seconds); return; }
    const current = O().state.current;
    const live = !!current && kindOf(current) === 'live';
    const range = live ? seekRange() : null;
    if (live && !range) return;
    const [start, end] = range || [0, Number.isFinite(v.duration) && v.duration > 0 ? v.duration : Infinity];
    v.currentTime = Math.max(start, Math.min(end, v.currentTime + seconds));
    if (screen() === 'controls') paintControlsBar(); else showOsd();
  }
  function openControls() {
    const c = O().state.current;
    if (!c) { openHome(); return; }
    closeZap();
    hideOsd();
    controlsMenu = '';
    controls.classList.remove('hidden');
    paintControls();
    controls.querySelector('[data-k="primary"]')?.focus();
    clearInterval(controlsTick);
    controlsTick = setInterval(paintControlsBar, 500);
  }
  // Caption tracks often turn up a few seconds into a live channel: the Captions button follows
  (function hookTracks() { if (!T()?.onTracks) return setTimeout(hookTracks, 500); T().onTracks(() => { if (screen() === 'controls' && !controlsMenu) paintControls(); }); })();
  function closeControls() {
    clearInterval(controlsTick);
    controls.classList.add('hidden');
    controlsMenu = '';
    document.activeElement?.blur?.();
  }
  function paintControlsBar() {
    const v = T().video, c = O().state.current;
    if (!c || controls.classList.contains('hidden')) return;
    const live = kindOf(c) === 'live', r = seekRange();
    const bar = controls.querySelector('.tvc-bar u'), l = controls.querySelector('.tvc-l'), rr = controls.querySelector('.tvc-r');
    if (!bar) return;
    if (!live && v.duration > 0) { bar.style.width = `${(v.currentTime / v.duration) * 100}%`; l.textContent = fmtDur(v.currentTime); rr.textContent = fmtDur(v.duration); }
    else if (r && r[1] - r[0] > 1) { bar.style.width = `${((v.currentTime - r[0]) / (r[1] - r[0])) * 100}%`; l.textContent = `${Math.max(0, Math.round(r[1] - v.currentTime))}s behind live`; rr.textContent = 'LIVE'; }
    else { bar.style.width = '100%'; l.textContent = ''; rr.textContent = live ? 'LIVE' : ''; }
    const liveBtn = live ? controls.querySelector('[data-k="live"]') : null;
    if (liveBtn) {
      const behind = r && r[1] - r[0] > 1 ? Math.max(0, Math.round(r[1] - v.currentTime)) : 0;
      liveBtn.classList.toggle('behind', v.paused || behind >= 5);
      let sm = liveBtn.querySelector('small');
      if (behind >= 5) {
        if (!sm) { sm = document.createElement('small'); liveBtn.append(sm); }
        sm.textContent = `-${behind}s`;
      } else if (sm) {
        sm.remove();
      }
    }
    if (controlsMenu === 'info') {
      const si = T().streamInfo?.();
      const m = si?.metrics;
      const picEl = controls.querySelector('.tvi-pic');
      const frEl = controls.querySelector('.tvi-frames');
      const bufEl = controls.querySelector('.tvi-buf');
      if (picEl && si) picEl.textContent = si.w ? `${si.w}×${si.h}${m?.fps ? ` · ${m.fps.toFixed(1)} fps` : ''}${si.videoBytes > 0 ? ' · decoding' : ''}` : 'not started';
      if (frEl && m) {
        frEl.textContent = m.total > 0 ? `${m.dropped} dropped of ${m.total} (${m.dropPct.toFixed(1)}%)` : 'measuring…';
        frEl.className = `tvi-frames${m.total > 0 ? (m.dropPct < 2 ? ' good' : m.dropPct >= 5 ? ' bad' : '') : ''}`;
      }
      if (bufEl && m) bufEl.textContent = `${m.buffer.toFixed(1)} s${m.speedBps > 0 ? ` · ${(m.speedBps / 1e6).toFixed(1)} Mbit/s` : ''}${m.stalls ? ` · ${m.stalls} stall${m.stalls === 1 ? '' : 's'}` : ''}`;
    }
  }
  function paintControls() {
    const v = T().video, c = O().state.current;
    if (!c) return;
    const live = kindOf(c) === 'live';
    const nn = live ? T().guide.peek(c) : null;
    const lab = playLabels(c);
    const title = live ? (nn?.now?.title || lab.title) : lab.title;
    const sub = live ? `${lab.title}${nn?.now ? ` · until ${fmtClock(nn.now.stop)}` : ''}` : lab.sub;
    const tr = T().tracks?.() || { audio: [], text: [] };
    const on = (list) => list.find((x) => x.on)?.label;
    const ICON = {
      back: 'M11 18V6l-8.5 6 8.5 6zm.5-6 8.5 6V6l-8.5 6z', fwd: 'M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z', play: 'M8 5v14l11-7z',
      pause: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
      audio: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z',
      cc: 'M19 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm-8 7H9.5v-.5h-2v3h2V13H11v1a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1zm7 0h-1.5v-.5h-2v3h2V13H18v1a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1z',
      info: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm1 15h-2v-6h2v6zm0-8h-2V7h2v2z', warn: 'M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z',
      guide: 'M3 6h18v2H3V6zm0 5h18v2H3v-2zm0 5h18v2H3v-2z',
      live: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zm0-6C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8z',
      eps: 'M3 5h14v2H3V5zm0 4h14v2H3V9zm0 4h9v2H3v-2zm12 0 6 3.5-6 3.5v-7z',
      star: 'M22 9.2l-7.2-.6L12 2 9.2 8.6 2 9.2l5.5 4.7L5.8 21 12 17.3 18.2 21l-1.6-7.1L22 9.2zM12 15.4l-3.8 2.3 1-4.3-3.3-2.9 4.4-.4L12 6.1l1.7 4 4.4.4-3.3 2.9 1 4.3L12 15.4z',
      fsOn: 'M3 3h7v2H5v5H3V3zm11 0h7v7h-2V5h-5V3zM3 14h2v5h5v2H3v-7zm16 0h2v7h-7v-2h5v-5z',
      fsOff: 'M8 3h2v7H3V8h5V3zm6 0h2v5h5v2h-7V3zM3 14h7v7H8v-5H3v-2zm11 0h7v2h-5v5h-2v-7z',
      starOn: 'M12 17.3 18.2 21l-1.6-7.1L22 9.2l-7.2-.6L12 2 9.2 8.6 2 9.2l5.5 4.7L5.8 21z',
    };
    const btn = (k, icon, label, extra = '', disabled = false) => `<button class="tvc-btn" data-k="${k}"${disabled ? ' disabled' : ''}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICON[icon]}"/></svg><span>${esc(label)}</span>${extra ? `<small>${esc(extra)}</small>` : ''}</button>`;
    const r = seekRange(), canSeek = !live || (r && r[1] - r[0] > 12);
    let menu = '';
    if (controlsMenu === 'eps') {
      if (!epsData) {
        menu = '<div class="tvc-menu tvc-eps"><h3>Episodes</h3><div class="tvc-line">Loading episodes…</div></div>';
      } else {
        const list = epsData.list, seasons = [...new Set(list.map((e) => e.season))].sort((a, b) => a - b);
        if (!seasons.includes(epsSeason)) epsSeason = seasons[0];
        const cur = O().state.current;
        menu = `<div class="tvc-menu tvc-eps"><h3>${esc(epsData.series || 'Episodes')}</h3>
          <div class="tvd-seasons">${seasons.map((s) => `<button class="tvd-season${s === epsSeason ? ' on' : ''}" data-k="s${s}" data-s="${s}">Season ${s}</button>`).join('')}</div>
          <div class="tvd-eps">${list.filter((e) => e.season === epsSeason).map((ep) => {
            const p = T().vod.progress(ep), now = cur && ep.id === cur.id;
            const st = now ? 'Now playing' : p?.d ? (p.t > p.d - 60 ? 'Watched' : `${fmtDur(p.t)} / ${fmtDur(p.d)}`) : '';
            return `<button class="tvd-ep${now ? ' now' : ''}" data-k="e${list.indexOf(ep)}" data-e="${list.indexOf(ep)}"><span class="n">${ep.episode || ''}</span><span class="t"><b>${esc(epTitle(ep, epsData.series))}</b></span><span class="s">${esc(st)}</span><span class="p">▶</span></button>`;
          }).join('')}</div></div>`;
      }
    } else if (controlsMenu === 'info') {
      const si = T().streamInfo?.() || {};
      const ENG = { native: 'Built-in player', mkv: 'MKV engine', hlsjs: 'HLS', mpegts: 'MPEG-TS' };
      const PROXY_LABEL = { 'android-tv': 'built-in TV proxy', 'android-tv-intercept': 'built-in TV proxy (intercept)', server: 'home proxy', cloudflare: 'Cloudflare proxy' };
      const viaLabel = si.via === 'proxy' ? (PROXY_LABEL[si.proxyKind] || 'proxy') : (si.via || '');
      const m = si.metrics;
      const frText = m && m.total > 0 ? `${m.dropped} dropped of ${m.total} (${m.dropPct.toFixed(1)}%)` : 'measuring…';
      const frCls = m && m.total > 0 ? (m.dropPct < 2 ? 'good' : m.dropPct >= 5 ? 'bad' : '') : '';
      const bufText = m ? `${m.buffer.toFixed(1)} s${m.speedBps > 0 ? ` · ${(m.speedBps / 1e6).toFixed(1)} Mbit/s` : ''}${m.stalls ? ` · ${m.stalls} stall${m.stalls === 1 ? '' : 's'}` : ''}` : '—';
      const converted = (si.log || []).some((l) => /converting to AAC/i.test(l));
      // What the last attempt to fix the sound ran into (e.g. the MKV engine refusing the file)
      const problems = (si.log || []).filter((l) => /✗|switching|couldn.t convert|can.t play/i.test(l)).slice(-3).map((l) => l.replace(/^\S+ [AP]M /, '').replace(/https?:\/\/\S+/g, 'the file'));
      const heard = si.audioBytes === undefined ? null : si.audioBytes > 0;
      const row = (k, v, cls = '') => `<dt>${k}</dt><dd class="${cls}">${v}</dd>`;
      const labels = T().faultLabels || {};
      const diag = si.diagnosis;
      const altEng = live ? (T().altLiveEngine?.() || '') : '';
      menu = `<div class="tvc-menu tvc-info"><h3>Stream info <small>v${esc(VERSION)}</small></h3><dl class="tvi-grid">
        ${si.playlist ? row('Playlist', esc(si.playlist)) : ''}
        ${row('Playing with', `${esc(ENG[si.engine] || si.engine || 'Built-in player')}${viaLabel ? ` (${esc(viaLabel)})` : ''}${converted ? ' · audio converted for this TV' : ''}`)}
        ${row('Picture', si.w ? `${si.w}×${si.h}${m?.fps ? ` · ${m.fps.toFixed(1)} fps` : ''}${si.videoBytes > 0 ? ' · decoding' : ''}` : 'not started', 'tvi-pic')}
        ${row('Frames', esc(frText), `tvi-frames${frCls ? ` ${frCls}` : ''}`)}
        ${row('Buffer', esc(bufText), 'tvi-buf')}
        ${row('Sound', heard === null ? 'unknown on this browser' : heard ? '✓ playing' : '⚠ no audio decoded', heard === false ? 'bad' : heard ? 'good' : '')}
        ${row('Format', 'reading…', 'tvi-format')}
        ${diag ? row('Last fault', `${esc(labels[diag.fault] || diag.fault)} (${esc(diag.code)}): ${esc(diag.summary)}`, 'bad') : ''}
        ${(si.warnings || []).length ? row('Notes', (si.warnings || []).map(esc).join('<br>'), 'bad') : ''}
        ${problems.length ? row('Last problem', problems.map(esc).join('<br>'), 'bad') : ''}
      </dl><div class="tvi-actions">${altEng ? `<button class="tvc-opt" data-k="o:eng:${altEng}">Try ${altEng === 'hlsjs' ? 'HLS' : 'MPEG-TS'}</button>` : ''}<button class="tvc-opt" data-k="o:close">Close</button></div></div>`;
      T().probeStream?.().then((p) => {
        const f = controls.querySelector('.tvi-format');
        if (!f) return;
        if (p.error) { f.textContent = `couldn’t read (${p.error})`; return; }
        f.innerHTML = [p.container || 'unknown', ...(p.streams.length ? p.streams : ['nothing recognised'])].map(esc).join(' · ')
          + (p.problems.length ? `<br><span class="bad">⚠ ${p.problems.map(esc).join('<br>⚠ ')}</span>` : '');
      }).catch((e) => { const f = controls.querySelector('.tvi-format'); if (f) f.textContent = `couldn’t read: ${e.message}`; });
    } else if (controlsMenu) {
      const list = controlsMenu === 'audio' ? tr.audio : [{ key: 'off', label: 'Off', on: !tr.text.some((x) => x.on) }, ...tr.text];
      menu = `<div class="tvc-menu"><h3>${controlsMenu === 'audio' ? 'Audio' : 'Captions'}</h3>${list.map((o) => `<button class="tvc-opt${o.on ? ' on' : ''}" data-k="o:${esc(o.key)}">${o.on ? '✓ ' : ''}${esc(o.label)}</button>`).join('')}</div>`;
    }
    controls.innerHTML = `<div class="tvc-panel">${menu}
      <div class="tvc-head"><b>${esc(title)}</b><span>${esc(sub)}</span></div>
      <div class="tvc-bar"><u></u></div><div class="tvc-times"><span class="tvc-l"></span><span class="tvc-r"></span></div>
      <div class="tvc-row">
        ${btn('back', 'back', '10 s', '', !canSeek)}
        ${btn('primary', v.paused ? 'play' : 'pause', v.paused ? 'Resume' : 'Pause')}
        ${btn('fwd', 'fwd', '10 s', '', !canSeek)}
        ${live ? btn('live', 'live', 'Live') : ''}
        ${btn('audio', 'audio', 'Audio', tr.audio.length ? on(tr.audio) || '' : 'one track', !tr.audio.length)}
        ${btn('cc', 'cc', 'Captions', tr.text.length ? on(tr.text) || 'Off' : 'none', !tr.text.length)}
        ${c.kind === 'episode' && c.seriesId ? btn('eps', 'eps', 'Episodes', `S${pad2(c.season)}E${pad2(c.episode)}`) : ''}
        ${btn('info', silent ? 'warn' : 'info', 'Info', silent ? 'no sound' : '')}
        ${live ? btn('guide', 'guide', 'Guide') : ''}
        ${WEB && document.documentElement.requestFullscreen ? btn('fs', document.fullscreenElement ? 'fsOff' : 'fsOn', document.fullscreenElement ? 'Exit full' : 'Full screen') : ''}
        ${live ? btn('fav', T().isFav(c.id) ? 'starOn' : 'star', T().isFav(c.id) ? 'Favorite' : 'Favorite', T().isFav(c.id) ? '★ on' : '') : ''}
      </div></div>`;
    const q = (s) => controls.querySelector(s);
    q('[data-k="primary"]').onclick = () => { T().togglePlay(); paintControls(); controls.querySelector('[data-k="primary"]')?.focus(); };
    q('[data-k="fs"]')?.addEventListener('click', () => {
      (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {})
        .finally(() => setTimeout(() => { paintControls(); controls.querySelector('[data-k="fs"]')?.focus(); }, 120));
    });
    q('[data-k="fav"]')?.addEventListener('click', () => {
      T().toggleFav(c); T().toast(T().isFav(c.id) ? `★ ${c.clean || cleanName(c.name)} added to favorites` : 'Removed from favorites');
      paintControls(); controls.querySelector('[data-k="fav"]')?.focus();
    });
    q('[data-k="back"]').onclick = () => { const x = T().video, rg = seekRange(); x.currentTime = Math.max(rg && live ? rg[0] : 0, x.currentTime - 10); paintControlsBar(); };
    q('[data-k="fwd"]').onclick = () => { const x = T().video, rg = seekRange(); x.currentTime = Math.min(rg ? rg[1] : x.duration || x.currentTime + 10, x.currentTime + 10); paintControlsBar(); };
    q('[data-k="live"]')?.addEventListener('click', () => {
      const mode = T().goLive?.();
      if (mode === 'reload') { closeControls(); T().toast('Jumping back to live…'); }
      else { paintControls(); controls.querySelector('[data-k="live"]')?.focus(); }
    });
    q('[data-k="audio"]').onclick = () => { controlsMenu = 'audio'; paintControls(); controls.querySelector('.tvc-opt.on, .tvc-opt')?.focus(); };
    q('[data-k="cc"]').onclick = () => { controlsMenu = 'cc'; paintControls(); controls.querySelector('.tvc-opt.on, .tvc-opt')?.focus(); };
    q('[data-k="eps"]')?.addEventListener('click', () => {
      controlsMenu = 'eps'; epsData = null; epsFocusNow = true;
      paintControls();
      T().currentEpisodes?.().then((d) => {
        if (controlsMenu !== 'eps') return;
        epsData = d || { list: [], series: '' };
        epsSeason = O().state.current?.season ?? 0;
        paintControls();
      }).catch(() => { epsData = { list: [], series: '' }; paintControls(); });
    });
    for (const b of controls.querySelectorAll('.tvc-eps .tvd-season')) b.onclick = () => { epsSeason = +b.dataset.s; epsFocusNow = false; paintControls(); controls.querySelector(`.tvc-eps [data-k="s${epsSeason}"]`)?.focus(); };
    for (const b of controls.querySelectorAll('.tvc-eps .tvd-ep')) {
      b.onclick = () => {
        const ep = epsData.list[+b.dataset.e], p = T().vod.progress(ep);
        closeControls();
        T().vod.play(ep, p && p.t > 30 && p.t < p.d - 60 ? p.t : 0);
        backToGuideIfCasting();
      };
    }
    if (controlsMenu === 'eps' && epsData && epsFocusNow) { epsFocusNow = false; const row = controls.querySelector('.tvc-eps .tvd-ep.now') || controls.querySelector('.tvc-eps .tvd-ep'); row?.focus(); row?.scrollIntoView({ block: 'center' }); }
    q('[data-k="info"]').onclick = () => {
      controlsMenu = 'info';
      paintControls();
      controls.querySelector('[data-k="o:close"], .tvc-opt')?.focus({ preventScroll: true });
      const infoEl = controls.querySelector('.tvc-info');
      if (infoEl) infoEl.scrollTop = 0;
    };
    q('[data-k="guide"]')?.addEventListener('click', () => { closeControls(); openHome(); });
    for (const b of controls.querySelectorAll('.tvc-opt')) {
      b.onclick = () => {
        const key = b.dataset.k.slice(2);
        if (key.startsWith('eng:')) {
          const target = key.slice(4);
          controlsMenu = '';
          closeControls();
          T().toast(`Switching to ${target === 'hlsjs' ? 'HLS' : 'MPEG-TS'}…`);
          T().switchLiveEngine?.(target).then((ok) => {
            if (!ok) T().toast(`${target === 'hlsjs' ? 'HLS' : 'MPEG-TS'} didn’t play on this channel`, true);
          });
          return;
        }
        if (controlsMenu === 'audio') T().setAudio(key); else if (controlsMenu === 'cc') T().setText(key);
        const was = controlsMenu;
        controlsMenu = '';
        paintControls();
        controls.querySelector(`[data-k="${was === 'audio' ? 'audio' : was === 'info' ? 'info' : 'cc'}"]`)?.focus();
      };
    }
    paintControlsBar();
  }

  // ---------- A single movie or show ----------
  // Poster and scores on the left; plot, actions and, for a show, seasons and episodes on the right. Everything on it
  // is a button, so ▲▼◀▶ move between them and OK presses.
  // Below that, the cast (TMDB photos, else the provider's names) and "More like this": TMDB's picks that your
  // provider has (else the same genre or folder), each opening its own page; Back walks back through them. A show
  // keeps its episodes in view: Cast and More like this are chips after its seasons.
  let dItem = null, dData = null, dSeason = null, dSeq = 0, dCast = null, dMore = null, dPanel = 'eps', dStack = [];
  const pad2 = (n) => String(n ?? 0).padStart(2, '0');
  function openDetail(item, { stack = false } = {}) {
    if (!stack) dStack = [];
    dItem = item; dData = null; dSeason = null; dCast = null; dMore = null; dPanel = 'eps';
    const seq = ++dSeq;
    document.documentElement.classList.add('detail-open');
    detail.classList.remove('hidden');
    ready();
    paintDetail();
    syncPicture();
    detail.querySelector('[data-k="primary"]')?.focus();
    T().vod.rating(item);
    const extras = (d) => {
      if (seq !== dSeq) return;
      const info = d && typeof d === 'object' && !Array.isArray(d) ? d : {};
      const done = (k, v) => { if (seq !== dSeq) return; if (k === 'cast') dCast = v; else dMore = v; paintDetail(); };
      (T().vod.cast?.(item, info) || Promise.resolve([])).then((c) => done('cast', c)).catch(() => done('cast', []));
      (T().vod.moreLike?.(item, info, (n, total) => { if (seq === dSeq && !dMore?.items) { dMore = { loading: `Checking your library · ${n} of ${total} folders (once a day)` }; paintDetail(); } }) || Promise.resolve({ items: [] }))
        .then((m) => done('more', m)).catch((e) => done('more', { items: [], note: `Couldn’t get recommendations: ${e.message}` }));
    };
    T().vod.details(item).then((d) => { if (seq === dSeq) { dData = d; paintDetail(); extras(d); } })
      .catch((e) => { if (seq === dSeq) { dData = e.message; paintDetail(); extras(null); } });
  }
  function closeDetail(viaBack) {
    if (viaBack && dStack.length) { openDetail(dStack.pop(), { stack: true }); return; } // back to the title you came from
    dStack = [];
    dSeq++;
    detail.classList.add('hidden');
    document.documentElement.classList.remove('detail-open');
    document.activeElement?.blur?.();
    syncPicture();
    if (viaBack && vodReturn) { vodReturn = false; openHome({ keepTab: true }); }
  }
  const playFromDetail = (item, at) => { vodReturn = false; closeDetail(false); T().vod.play(item, at || 0); backToGuideIfCasting(); };
  function paintDetail() {
    const item = dItem;
    if (!item) return;
    const keep = document.activeElement?.closest?.('#tvDetail') ? document.activeElement.dataset.k : null;
    const series = kindOf(item) === 'series';
    const r = T().vod.peek(item) || {}, { title, year } = T().vod.title(item);
    const d = !series && dData && typeof dData === 'object' ? dData : {};
    const eps = series && Array.isArray(dData) ? dData : null;
    const poster = item.logo || r.poster || d.poster;
    const plot = d.plot || item.plot || r.plot || '';
    const meta = [item.year || year || r.year, d.runtime || r.runtime, d.genre || item.genre || r.genre, r.rated || d.age].filter((x) => x && x !== 'N/A').map(esc).join(' · ');
    const badges = [
      r.rt != null ? `<span class="tvd-badge ${r.rt >= 60 ? 'fresh' : 'rotten'}">${r.rt >= 60 ? '🍅' : '🤢'} ${r.rt}%</span>` : '',
      r.imdb ? `<span class="tvd-badge">IMDb ${esc(r.imdb)}</span>` : '',
      r.metacritic != null ? `<span class="tvd-badge">Metacritic ${r.metacritic}</span>` : '',
      !r.rt && !r.imdb && +item.rating > 0 ? `<span class="tvd-badge">★ ${(+item.rating).toFixed(1)}</span>` : '',
    ].join('');
    const people = [
      (d.director || item.director || r.director) && `<span><i>Director</i> ${esc(d.director || item.director || r.director)}</span>`,
    ].filter(Boolean).join('');
    // The cast: TMDB's (with photos and parts) once it is in, else the names the provider or OMDb lists
    const castNames = String(d.cast || item.cast || r.actors || '').split(',').map((x) => x.trim()).filter((x) => x && x !== 'N/A').slice(0, 12);
    const castList = dCast?.length ? dCast : castNames.map((name) => ({ name, role: '', photo: '' }));
    const initials = (n) => esc(n.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase());
    const castHtml = castList.length
      ? `<div class="tvd-cast">${castList.map((c) => `<div class="tvd-person"><span class="ph">${c.photo ? `<img alt="" src="${esc(c.photo)}" referrerpolicy="no-referrer">` : `<em>${initials(c.name)}</em>`}</span><b>${esc(c.name)}</b>${c.role ? `<small>${esc(c.role)}</small>` : ''}</div>`).join('')}</div>`
      : `<p class="tvd-note">${dCast === null ? 'Loading the cast…' : 'No cast listed for this title.'}</p>`;
    const more = dMore?.items || [];
    const moreHtml = more.length
      ? `<div class="tvd-more">${more.map((m, k) => {
        const mr = T().vod.peek(m) || {}, mt = T().vod.title(m), mp = m.logo || mr.poster;
        return `<button class="tvd-like" data-k="m${k}" data-m="${k}"><span class="pc">${mp ? `<img alt="" src="${esc(mp)}" referrerpolicy="no-referrer">` : ''}<em>${esc(mt.title || m.name)}</em></span><b>${esc(mt.title || m.name)}</b><small>${esc(String(m.year || mt.year || mr.year || ''))}</small></button>`;
      }).join('')}</div>`
      : `<p class="tvd-note">${esc(!dMore ? 'Finding titles like this…' : dMore.loading || dMore.note || 'Nothing like this in your library yet.')}</p>`;
    const moreHead = `More like this${dMore?.local && more.length ? ' <small>from your library</small>' : ''}`;
    const prog = T().vod.progress(item);
    const canResume = !series && prog && prog.t > 30 && prog.t < prog.d - 60;
    let actions = '', lower = '';
    if (!series) {
      actions = `<button class="btn" data-k="primary">${canResume ? `▶ Resume ${fmtDur(prog.t)}` : '▶ Play'}</button>${canResume ? '<button class="btn ghost" data-k="restart">From the start</button>' : ''}`;
    } else if (!eps) {
      actions = `<button class="btn" data-k="primary" disabled>${typeof dData === 'string' ? 'Couldn’t load episodes' : 'Loading episodes…'}</button>`;
    } else if (!eps.length) {
      actions = '<button class="btn" data-k="primary" disabled>No episodes listed</button>';
    } else {
      const seasons = [...new Set(eps.map((e) => e.season))].sort((a, b) => a - b);
      if (!seasons.includes(dSeason)) { const w = eps.filter((e) => T().vod.progress(e)).pop(); dSeason = w ? w.season : seasons[0]; }
      // Carry on where you were: the episode you were part-way through, else the one after the last you finished
      let next = eps[0], label = `▶ Play S${pad2(next.season)}E${pad2(next.episode)}`, at = 0;
      const i = prog?.season != null ? eps.findIndex((e) => e.season === prog.season && e.episode === prog.episode) : -1;
      if (i >= 0) {
        const ep = eps[i], p = T().vod.progress(ep) || prog;
        if (p.t < p.d - 60) { next = ep; at = p.t > 30 ? p.t : 0; label = `▶ Continue S${pad2(ep.season)}E${pad2(ep.episode)}${at ? ` · ${fmtDur(at)}` : ''}`; }
        else if (eps[i + 1]) { next = eps[i + 1]; label = `▶ Next: S${pad2(next.season)}E${pad2(next.episode)}`; }
        else label = '✓ Watched all · play S01E01 again';
      }
      detail._next = { next, at };
      actions = `<button class="btn" data-k="primary">${esc(label)}</button>`;
      lower = `<div class="tvd-seasons">${seasons.map((s) => `<button class="tvd-season${dPanel === 'eps' && s === dSeason ? ' on' : ''}" data-k="s${s}" data-s="${s}">Season ${s}</button>`).join('')}<button class="tvd-season tvd-panel${dPanel === 'cast' ? ' on' : ''}" data-k="pcast" data-p="cast">Cast</button><button class="tvd-season tvd-panel${dPanel === 'more' ? ' on' : ''}" data-k="pmore" data-p="more">More like this</button></div>
        ${dPanel === 'cast' ? `<div class="tvd-panel-body">${castHtml}</div>` : dPanel === 'more' ? `<div class="tvd-panel-body">${moreHead !== 'More like this' ? `<h2>${moreHead}</h2>` : ''}${moreHtml}</div>` : `<div class="tvd-eps">${eps.filter((e) => e.season === dSeason).map((ep, k) => {
          const p = T().vod.progress(ep);
          const st = p?.d ? (p.t > p.d - 60 ? 'Watched' : `${fmtDur(p.t)} / ${fmtDur(p.d)}`) : esc(ep.runtime || '');
          return `<button class="tvd-ep" data-k="e${k}" data-e="${eps.indexOf(ep)}"><span class="n">${ep.episode || ''}</span><span class="t"><b>${esc(epTitle(ep, T().vod.title(item).title))}</b>${ep.plot ? `<small>${esc(ep.plot)}</small>` : ''}</span><span class="s">${st}</span><span class="p">▶</span></button>`;
        }).join('')}</div>`}`;
    }
    const fav = T().isFav(item.id);
    detail.innerHTML = `<div class="tvd-card${series ? ' series' : ''}">
      <div class="tvd-side"><div class="tvd-poster">${poster ? `<img alt="" src="${esc(poster)}" referrerpolicy="no-referrer">` : `<em>${esc(title || item.name)}</em>`}</div></div>
      <div class="tvd-main">
        <h1>${esc(r.title || title || item.name)}</h1>
        <div class="tvd-meta">${meta}</div>
        <div class="tvd-badges">${badges}</div>
        <p class="tvd-plot">${esc(plot)}</p>
        ${series ? '' : `<div class="tvd-people">${people}</div>`}
        <div class="tvd-actions">${actions}<button class="btn ghost" data-k="fav">${fav ? '★ Favorite' : '☆ Favorite'}</button>${inContinue(item) ? '<button class="btn ghost" data-k="forget" aria-label="Remove from Continue watching">✕ Remove</button>' : ''}</div>
        ${lower}
        ${series ? '' : `<section class="tvd-sec"><h2>Cast</h2>${castHtml}</section><section class="tvd-sec"><h2>${moreHead}</h2>${moreHtml}</section>`}
      </div></div>`;
    const img = detail.querySelector('.tvd-poster img');
    if (img) img.onerror = () => img.replaceWith(el('em', '', esc(title || item.name)));
    const q = (s) => detail.querySelector(s);
    q('[data-k="primary"]').onclick = () => {
      if (series) { const { next, at } = detail._next || {}; if (next) playFromDetail(next, at); }
      else playFromDetail(item, canResume ? prog.t : 0);
    };
    q('[data-k="restart"]')?.addEventListener('click', () => playFromDetail(item, 0));
    q('[data-k="fav"]').onclick = () => { T().toggleFav(item); paintDetail(); };
    q('[data-k="forget"]')?.addEventListener('click', () => {
      const undo = T().vod.forget(item);
      lastForget = { key: `row:${item.id}`, undo, at: Date.now() };
      T().toast('Removed from Continue watching');
      paintDetail(); q('[data-k="fav"]')?.focus();
    });
    for (const b of detail.querySelectorAll('.tvd-season')) {
      b.onclick = () => {
        if (b.dataset.p) dPanel = b.dataset.p; else { dPanel = 'eps'; dSeason = +b.dataset.s; }
        paintDetail(); detail.querySelector(`[data-k="${b.dataset.k}"]`)?.focus();
      };
    }
    for (const img of detail.querySelectorAll('.tvd-person img, .tvd-like img')) img.onerror = () => img.remove();
    for (const b of detail.querySelectorAll('.tvd-like')) b.onclick = () => { dStack.push(dItem); openDetail(more[+b.dataset.m], { stack: true }); };
    for (const b of detail.querySelectorAll('.tvd-ep')) {
      b.onclick = () => { const ep = eps[+b.dataset.e], p = T().vod.progress(ep); playFromDetail(ep, p && p.t > 30 && p.t < p.d - 60 ? p.t : 0); };
    }
    if (keep) detail.querySelector(`[data-k="${CSS.escape(keep)}"]`)?.focus();
    else if (!detail.contains(document.activeElement)) detail.querySelector('[data-k="primary"]:not(:disabled)')?.focus(); // the episodes just arrived
  }

  // ---------- Setup: link a phone ----------
  const body = $('tvsBody');
  const fmt = (c) => `${c.slice(0, 4)} ${c.slice(4)}`;
  const needsSetup = () => !WEB && !dismissed && (!P().active() || !P().doc.playlists.length);
  function renderSetup(html, focusSel) {
    body.innerHTML = html;
    hideOsd();
    closeHome();
    setup.classList.remove('hidden');
    document.documentElement.classList.add('setup-open'); // keeps the app's toasts off the setup card
    ready();
    document.querySelector(focusSel || '#tvsSkip')?.focus();
  }
  // Same Wi-Fi: the phone finds this TV by itself. Anywhere else: scan the code with the phone's camera.
  const steps = (code) => `
    <h1>Set up Tuner on your phone</h1>
    <div class="tvs-split">
      <ol>
        <li>On your phone, open <b>${esc(host)}</b></li>
        <li>On the same Wi-Fi this TV appears there. Tap <b>Link</b>.</li>
        <li>Add your playlist. It shows up here by itself.</li>
      </ol>
      <div class="tvs-scan">
        <div class="tvs-qr" aria-hidden="true"></div>
        <div class="muted">Not on this Wi-Fi? Scan to link.</div>
        <div class="tvs-code">${code ? esc(fmt(code)) : '…'}</div>
      </div>
    </div>`;
  // The QR is drawn after the screen (the generator loads on demand and is small)
  const paintQr = (code) => import('./qr.js').then(({ styledQr }) => {
    const box = setup.querySelector('.tvs-qr');
    if (box && code) box.innerHTML = styledQr(`${location.origin}/?tv=${code}`);
  }).catch(() => { /* the typed code is still there */ });
  function confirmLink(name) {
    return new Promise((done) => {
      renderSetup(`<h1>Link this TV to “${esc(name)}”?</h1><p class="muted">A phone is asking to share its profile with this TV. Only allow it if that was you.</p>
        <div class="tvs-actions"><button id="tvsAllow" class="btn">Allow</button><button id="tvsDeny" class="btn ghost">Deny</button></div>`, '#tvsAllow');
      $('tvsAllow').onclick = () => done(true);
      $('tvsDeny').onclick = () => done(false);
    });
  }
  async function runSetup() {
    if (running) return;
    running = true;
    try {
      while (needsSetup()) {
        const p = P();
        if (p.active()) {
          renderSetup(`<h1>Linked to “${esc(p.active().name)}”</h1><p>Now add a playlist on your phone, under <b>Playlists</b>. It will appear here automatically.</p>`);
          await sleep(4000);
          await p.pull();
          continue;
        }
        let req;
        try { req = await p.tvRequest(); } catch (e) {
          renderSetup(`<h1>Can’t set up linking</h1><p class="muted">${esc(e.message)}</p>`);
          await sleep(8000);
          continue;
        }
        renderSetup(steps(req.code));
        paintQr(req.code);
        abort = new AbortController();
        liveCode = req.code;
        const got = await p.tvWait(req, abort.signal).catch(() => null);
        if (!got) { p.tvCancel(req.code); liveCode = null; continue; } // expired (new code next round) or Skip pressed
        liveCode = null;
        if (await confirmLink(got.name)) {
          try {
            await p.join(got.token, got.name);
            if (got.session) await O().account?.adoptSession(got.session); // linked by a signed-in phone: follow the whole account
          } catch (e) {
            renderSetup(`<h1>Couldn’t link</h1><p class="muted">${esc(e.message)}</p>`);
            await sleep(5000);
          }
        }
      }
    } finally {
      setup.classList.add('hidden');
      html.classList.remove('setup-open');
      running = false;
      // Playlists arrived but nothing is loaded yet (the phone hadn't set a "last playlist").
      const o = O(), first = o.profiles.doc.playlists[0];
      if (!dismissed && first && !o.state.channels.length) o.loadPlaylist(first.url, first.name, { fresh: false });
      settleOnHome();
    }
  }
  $('tvsSkip').onclick = () => { dismissed = true; abort?.abort(); setup.classList.add('hidden'); html.classList.remove('setup-open'); settleOnHome(); };

  // With nothing playing, the useful screen is the channel list, not a black picture.
  async function settleOnHome() {
    waitingFor = 'Loading your channels…'; // a card instead of a bare black screen while the playlist comes in
    try { for (let i = 0; i < 40 && !T().live().length && !O().state.channels.length; i++) await sleep(250); } finally { waitingFor = ''; }
    await sleep(300); // the playlist that just loaded may be starting what was playing when the app was last open
    if (O().state.current) return;
    if (screen() === 'player') {
      if (WEB && !O().state.channels.length) tab = 'phone';
      openHome();
    }
    // Back on the tab you were using (Movies, Shows, Search), unless Settings says open on the guide
    let last = null;
    try { last = localStorage.getItem('tuner.resumeLast') !== '0' ? (localStorage.getItem('tuner.lastTab') || 'dash') : null; } catch { /* fine */ }
    if (screen() === 'home' && tab === 'live' && last && last !== 'live' && tabsEl.querySelector(`.tvh-tab[data-tab="${last}"]`)) {
      goTab(last);
      tabsEl.querySelector(`.tvh-tab[data-tab="${last}"]`)?.focus();
    }
  }

  // ---------- Keys ----------
  const FOCUSABLE = 'button, a[href], input, select, textarea, summary, [tabindex], .channel-list li, .gcard';
  const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !e.disabled && getComputedStyle(e).visibility !== 'hidden' && !e.closest('.tvh-main.drawer .tvh-chips'); };
  // Nearest focusable in a direction; the off-axis gap counts double so rows don't jump to far-away controls.
  function move(root, dx, dy) {
    const cur = document.activeElement && root.contains(document.activeElement) ? document.activeElement : null;
    const items = [...root.querySelectorAll(FOCUSABLE)].filter(visible);
    if (!items.length) return false;
    if (!cur) { items[0].focus(); return true; }
    const a = cur.getBoundingClientRect(), ax = a.left + a.width / 2, ay = a.top + a.height / 2;
    let best = null, bestScore = Infinity;
    for (const e of items) {
      if (e === cur) continue;
      const r = e.getBoundingClientRect();
      const ex = r.left + r.width / 2 - ax, ey = r.top + r.height / 2 - ay;
      const along = dx ? ex * dx : ey * dy, across = Math.abs(dx ? ey : ex);
      if (along <= 1) continue;
      const score = along + across * 2;
      if (score < bestScore) { bestScore = score; best = e; }
    }
    if (best) {
      // Posters, tiles and settings glide to the next row instead of jumping (focus alone would jump, so it doesn't
      // scroll); the live channel list stays instant, it pages in rows as you go
      const glide = tab !== 'live';
      best.focus({ preventScroll: glide });
      best.scrollIntoView({ block: dy && tab !== 'sports' ? 'center' : 'nearest', inline: 'nearest', behavior: glide ? 'smooth' : 'auto' }); // Sports' short columns: no centring, so tops aren't cut
      if (best.classList.contains('tvh-row') && !best.nextElementSibling && shown < listCache.length) addRows();
      else if (best.classList.contains('tvh-row') && shown < listCache.length && !best.nextElementSibling?.nextElementSibling) addRows();
    }
    return !!best;
  }

  const DIR = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

  // Home is three sections: the tab bar on top, the group column on the left, the list on the right. Moving
  // between sections follows a fixed map instead of "nearest thing in that direction", which from the middle
  // of a long list never reached the tabs.
  //   tabs:    ◀ ▶ across the tabs (and the version tag), ▼ into the list
  //   groups:  ▶ to the list, ◀ or ▲ from the first group to the tabs
  //   list:    ◀ to the groups, ▲ from the first row to the tabs
  // Returns true when it handled the key; anything else (▲▼ inside a list) is left to the normal movement.
  function homeNav(key, e) {
    const t = document.activeElement;
    const picture = $('flatStage');
    if (guideOn() && tab === 'live' && t === picture) {
      if (key === 'ArrowLeft') {
        const target = guidePictureReturn && home.contains(guidePictureReturn) && visible(guidePictureReturn)
          ? guidePictureReturn
          : bodyEl.querySelector('.tvh-row.playing') || bodyEl.querySelector('.tvh-row') || chipsEl.querySelector('.tvh-chip');
        target?.focus();
      } else if (key === 'ArrowUp') (tabsEl.querySelector('.tvh-tab.on') || tabsEl.querySelector('.tvh-tab'))?.focus();
      return true;
    }
    const tabs = [...tabsEl.querySelectorAll('.tvh-tab'), ...(verEl?.isConnected ? [verEl] : [])];
    const toTabs = () => (tabsEl.querySelector('.tvh-tab.on') || tabs[0])?.focus();
    if (tabs.includes(t)) {
      const i = tabs.indexOf(t);
      if (key === 'ArrowLeft') tabs[Math.max(0, i - 1)].focus();
      else if (key === 'ArrowRight') tabs[Math.min(tabs.length - 1, i + 1)].focus();
      else if (key === 'ArrowDown') {
        if (tabPending) flushTab(); // ▼ straight away: open the page now
        commitView();
        if (t.dataset.tab === 'phone' && tab === 'phone') chipsEl.querySelector('.tvh-chip.on')?.focus(); // Settings: the sections first
        else focusFirstInBody();
      }
      return true; // ▲ stays on the tab bar
    }
    if (t?.classList.contains('tvh-chip')) {
      const chips = [...chipsEl.querySelectorAll('.tvh-chip')];
      if (key === 'ArrowRight') { if (tab === 'vod') (bodyEl.querySelector('.tvh-hero') || bodyEl.querySelector('.tvh-row:not(.skel)') || bodyEl.querySelector('button'))?.focus(); else focusFirstInBody(); return true; }
      if (key === 'ArrowLeft' || (key === 'ArrowUp' && chips[0] === t)) { toTabs(); return true; }
      return false;
    }
    if (tab === 'search' && (t?.classList.contains('tvh-search-input') || t?.matches('.tvh-search-form button'))) {
      if (key === 'ArrowDown') {
        const firstSugg = bodyEl.querySelector('.tvh-typeahead:not([hidden]) .tvh-sugg');
        if (firstSugg) { firstSugg.focus(); return true; }
        const firstResult = bodyEl.querySelector('.tvh-search-results .tvh-row');
        if (firstResult) firstResult.focus();
        else if (t.classList.contains('tvh-search-input')) bodyEl.querySelector('.tvh-search-form button')?.focus();
        return true;
      }
      if (key === 'ArrowUp' && t.classList.contains('tvh-search-input')) { toTabs(); return true; }
    }
    if (tab === 'search' && t?.classList.contains('tvh-sugg')) {
      const all = [...bodyEl.querySelectorAll('.tvh-sugg')], at = all.indexOf(t);
      if (key === 'ArrowUp') (all[at - 1] || bodyEl.querySelector('.tvh-search-input'))?.focus();
      else if (key === 'ArrowDown') (all[at + 1] || bodyEl.querySelector('.tvh-search-results .tvh-row'))?.focus();
      else if (key === 'ArrowLeft') toTabs();
      else bodyEl.querySelector('.tvh-search-results .tvh-row')?.focus(); // ▶ jumps to the posters
      return true;
    }
    // The trending banner: ◀ ▶ step through its titles (◀ from the first one opens the categories), ▼ the posters
    if (t?.classList.contains('tvh-hero')) {
      if (key === 'ArrowRight') heroStep(t, 1);
      else if (key === 'ArrowLeft') {
        if (+t.dataset.i > 0) heroStep(t, -1);
        else (chipsEl.querySelector('.tvh-chip.on:not(.mode)') || chipsEl.querySelector('.tvh-chip') || tabsEl.querySelector('.tvh-tab.on'))?.focus();
      } else if (key === 'ArrowUp') (tabsEl.querySelector('.tvh-tab.on') || tabsEl.querySelector('.tvh-tab'))?.focus();
      else if (key === 'ArrowDown') { const r = bodyEl.querySelector('.tvh-row'); r?.focus(); r?.scrollIntoView({ block: 'nearest' }); }
      return true;
    }
    if (t?.classList.contains('tvh-row')) {
      const chip = (tab === 'live' || tab === 'vod') && !chipsEl.classList.contains('hidden') ? (chipsEl.querySelector('.tvh-chip.on') || chipsEl.querySelector('.tvh-chip')) : null;
      const grid = bodyEl.classList.contains('grid');
      const first = bodyEl.querySelector('.tvh-row');
      if (key === 'ArrowLeft') {
        // In a grid, ◀ steps to the tile on the left; from the left-most column it opens the categories
        const prev = t.previousElementSibling;
        if (grid && prev?.classList.contains('tvh-row') && prev.offsetTop === t.offsetTop) { prev.focus(); return true; }
        (chip || tabsEl.querySelector('.tvh-tab.on'))?.focus();
        return true;
      }
      if (key === 'ArrowRight' && guideOn() && tab === 'live') {
        const rect = t.getBoundingClientRect();
        const hasTileToRight = grid && [...bodyEl.querySelectorAll('.tvh-row')].some((row) => row !== t && row.offsetTop === t.offsetTop && row.getBoundingClientRect().left > rect.left);
        if (!hasTileToRight && focusGuidePicture(t)) return true;
      }
      if (key === 'ArrowUp' && (grid ? first.offsetTop === t.offsetTop : first === t)) {
        const hero = bodyEl.querySelector('.tvh-hero');
        if (hero) { hero.focus({ preventScroll: true }); bodyEl.scrollTo({ top: 0, behavior: 'smooth' }); } else toTabs();
        return true;
      }
      if (key === 'ArrowUp' && tab === 'search' && first === t) { const s = [...bodyEl.querySelectorAll('.tvh-typeahead:not([hidden]) .tvh-sugg')].pop(); (s || bodyEl.querySelector('.tvh-search-input'))?.focus(); return true; }
      // ▲ ▼ stay in the list: from the whole of Home, a category in the folded drawer can be "nearer" than the row above
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        if (moveRepeated(bodyEl, key, e) === false && key === 'ArrowUp') toTabs();
        return true;
      }
      return false;
    }
    // Home's tiles: arrows move between them; above the top row is the tab bar, past the right edge the mini player
    if (tab === 'dash' && bodyEl.contains(t)) {
      const [dx, dy] = DIR[key];
      if (!move(bodyEl, dx, dy)) { if (key === 'ArrowUp') toTabs(); else if (key === 'ArrowRight') toMini(); }
      return true;
    }
    // Sports: arrows move between leagues, games and the game page's channels; above the top is the tab bar
    if (tab === 'sports' && bodyEl.contains(t)) {
      const [dx, dy] = DIR[key], detail = bodyEl.querySelector('.sp-detail');
      // The game page: ▲ ▼ go through its Watch buttons, then scroll the rest of it (box score, leaders, facts);
      // ◀ goes back to the game. With nothing to press on it, ▶ from a game lands on the page itself.
      if (detail && detail.contains(t)) {
        if (dx < 0) { (bodyEl.querySelector('.sp-card.on') || bodyEl.querySelector('.sp-card'))?.focus(); return true; }
        if (dx > 0) { toMini(); return true; }
        const step = Math.max(80, detail.clientHeight * 0.6);
        const room = dy > 0 ? detail.scrollHeight - detail.clientHeight - detail.scrollTop : detail.scrollTop;
        if (t !== detail && move(detail, 0, dy)) return true;
        if (room > 1) { detail.tabIndex = -1; detail.focus({ preventScroll: true }); detail.scrollBy({ top: dy * step, behavior: 'smooth' }); return true; }
        const watch = [...detail.querySelectorAll('.sp-watch')];
        if (dy < 0) { if (t === detail && watch.length) watch[watch.length - 1].focus(); else toTabs(); }
        return true;
      }
      if (dx > 0 && t.closest('.sp-card') && detail && !detail.querySelector('.sp-watch')) { detail.tabIndex = -1; detail.focus({ preventScroll: true }); return true; }
      if (!move(bodyEl, dx, dy)) { if (key === 'ArrowUp') toTabs(); else if (key === 'ArrowRight') toMini(); }
      return true;
    }
    // Settings: arrows move between the section's controls; past its left edge is the section list, past its top the tabs.
    if (tab === 'phone' && bodyEl.contains(t)) {
      const [dx, dy] = DIR[key];
      if (key === 'ArrowLeft' || key === 'ArrowUp') {
        if (!move(bodyEl, dx, dy)) {
          const chip = key === 'ArrowLeft' && chipsEl.querySelector('.tvh-chip.on');
          if (chip) chip.focus(); else toTabs();
        }
        return true;
      }
      if (moveRepeated(bodyEl, key, e) === false && key === 'ArrowRight') toMini();
      return true;
    }
    return false;
  }
  // ▶ past the right edge of Home or a title's page reaches the mini player's buttons
  function toMini() {
    if (!miniOn()) return false;
    miniReturn = document.activeElement;
    mini.querySelector('button').focus();
    return true;
  }
  let synthetic = false, heldDirection = '', heldDirectionAt = 0;
  function moveRepeated(root, key, e) {
    const [dx, dy] = DIR[key];
    if (key !== 'ArrowUp' && key !== 'ArrowDown') return move(root, dx, dy);
    if (!e.repeat || heldDirection !== key) { heldDirection = key; heldDirectionAt = Date.now(); }
    const steps = e.repeat && Date.now() - heldDirectionAt > 650 ? 3 : 1;
    let moved = false;
    for (let i = 0; i < steps; i++) moved = move(root, dx, dy) || moved;
    return moved;
  }
  const backKey = (k) => k === 'Escape' || k === 'GoBack' || k === 'BrowserBack';

  // On a TV, passing over a text field must not throw the on-screen keyboard up (Android raises it for any editable
  // field that gets focus). Fields stay read-only while the remote moves over them, and OK opens the keyboard, like
  // the TV's own settings. Back or leaving the field closes it again.
  const TEXTY = 'input:not([type]), input[type="text"], input[type="password"], input[type="url"], input[type="search"], input[type="email"], input[type="number"], textarea';
  const tvLock = (f) => { if (!f.readOnly || f.dataset.tvRo) { f.readOnly = true; f.dataset.tvRo = '1'; } };
  const tvEditing = (f) => !!f?.dataset?.tvRo && !f.readOnly;
  function tvEdit(f) {
    f.readOnly = false;
    f.blur(); f.focus(); // focus again now that it is editable, so the keyboard opens
    try { const n = f.value.length; f.setSelectionRange?.(n, n); } catch { /* number fields */ }
  }
  if (!WEB) {
    const lockAll = (root) => { if (root.matches?.(TEXTY)) tvLock(root); for (const f of root.querySelectorAll?.(TEXTY) || []) tvLock(f); };
    lockAll(document.body);
    new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) lockAll(n); }).observe(document.body, { childList: true, subtree: true });
    // Before the field's own Enter handler (which would submit an empty form): OK on a resting field opens the keyboard;
    // while typing, Back closes it
    addEventListener('keydown', (e) => {
      const f = document.activeElement;
      if (!f?.dataset?.tvRo) return;
      if (f.readOnly && e.key === 'Enter') { e.preventDefault(); e.stopImmediatePropagation(); if (!e.repeat) tvEdit(f); }
      else if (!f.readOnly && backKey(e.key)) { e.preventDefault(); e.stopImmediatePropagation(); f.readOnly = true; }
    }, true);
    document.addEventListener('focusout', (e) => { if (e.target.dataset?.tvRo && !e.target.readOnly) setTimeout(() => { if (document.activeElement !== e.target) e.target.readOnly = true; }, 0); }, true);
  }

  // "Leave Tuner?" Back again leaves (the native app closes when Back isn't used); OK, or waiting, stays.
  const exitCard = el('div', 'tv-exit hidden');
  exitCard.innerHTML = '<div class="tv-exit-card"><b>Leave Tuner?</b><small>Press Back again to exit</small><div class="tv-exit-btns"><button class="btn" data-k="stay">Keep watching</button></div></div>';
  document.body.append(exitCard);
  let exitTimer = 0, exitReturn = null;
  const exitOpen = () => !exitCard.classList.contains('hidden');
  function askExit() {
    exitReturn = document.activeElement;
    const stay = exitCard.querySelector('[data-k="stay"]');
    stay.textContent = O().state.current ? 'Keep watching' : 'Stay';
    exitCard.classList.remove('hidden');
    stay.focus();
    clearTimeout(exitTimer);
    exitTimer = setTimeout(closeExit, 6000);
  }
  function closeExit() {
    clearTimeout(exitTimer);
    if (!exitOpen()) return;
    exitCard.classList.add('hidden');
    if (isOpen.home() && html.classList.contains('tv-picture') && O().state.current) closeHome();
    else if (exitReturn?.isConnected) exitReturn.focus();
  }
  exitCard.querySelector('[data-k="stay"]').onclick = closeExit;
  function goBack() {
    if (tvEditing(document.activeElement)) { document.activeElement.readOnly = true; return true; } // Back closes the keyboard first
    if (exitOpen()) { clearTimeout(exitTimer); exitCard.classList.add('hidden'); return false; } // the second Back: leave
    const s = screen();
    if (s === 'setup') { $('tvsSkip').click(); return true; }
    if (s === 'gallery') {
      synthetic = true;
      (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      synthetic = false;
      return true;
    }
    if (s === 'controls') { if (controlsMenu) { controlsMenu = ''; paintControls(); controls.querySelector('[data-k="primary"]')?.focus(); } else closeControls(); return true; } // Back closes the bar without changing playback
    if (s === 'detail') { closeDetail(true); return true; }
    if (s === 'home') {
      if (tab === 'search' && document.activeElement === bodyEl.querySelector('.tvh-search-input')) {
        document.activeElement.blur();
        tabsEl.querySelector('.tvh-tab[data-tab="search"]')?.focus();
        return true;
      }
      // With a picture behind it, Back returns to the picture (no channel banner). With nothing playing there is
      // nowhere to return to, so Back asks before leaving the app.
      if (!document.documentElement.classList.contains('tv-picture') || !O().state.current) { if (WEB) return false; askExit(); return true; }
      // On the TV, Back from the menu that Back opened asks before leaving the app. In a browser there is no app to
      // leave, so it returns to the picture.
      if (!WEB && menuViaBack) { menuViaBack = false; askExit(); return true; }
      closeHome();
      return true;
    }
    if (s === 'player' && zapOpen()) { closeZap(); return true; }
    if (s === 'player') { openHome({ menu: true }); menuViaBack = true; return true; } // Back while watching opens the main menu (◀ opens the guide)
    return false;
  }

  let webFsKey = null; // web: F toggles full screen (set up with the full screen button)
  addEventListener('keydown', (e) => {
    lastKey = Date.now();
    if (synthetic) return;
    if (webFsKey?.(e)) return;
    // "Leave Tuner?": Back leaves (handled by goBack), anything else keeps watching
    if (exitOpen() && !backKey(e.key)) { e.preventDefault(); e.stopImmediatePropagation(); if (!e.repeat) closeExit(); return; }

    const s = screen();
    const typing = e.target.matches?.('input, textarea, select') && !(e.target.dataset?.tvRo && e.target.readOnly);
    if (backKey(e.key)) {
      if (s === 'gallery') return; // the gallery steps back out of a preview itself
      if (goBack()) { e.preventDefault(); e.stopImmediatePropagation(); }
      return;
    }
    // The mini player's buttons: ◀ ▶ along them, ▲ (or ◀ from the first) back to where you came from
    if (DIR[e.key] && mini.contains(document.activeElement)) {
      e.preventDefault(); e.stopImmediatePropagation();
      const bs = [...mini.querySelectorAll('button')], i = bs.indexOf(document.activeElement);
      if (e.key === 'ArrowRight') bs[Math.min(bs.length - 1, i + 1)].focus();
      else if (e.key === 'ArrowLeft' && i > 0) bs[i - 1].focus();
      else if (e.key !== 'ArrowDown') ((miniReturn?.isConnected && visible(miniReturn)) ? miniReturn : (s === 'detail' ? detail : bodyEl).querySelector('button'))?.focus();
      return;
    }
    if (s !== 'player') {
      const root = s === 'setup' ? setup : s === 'gallery' ? $('gallery') : s === 'detail' ? detail : s === 'controls' ? controls : home;
      if (typing && (!DIR[e.key] || e.key === 'ArrowLeft' || e.key === 'ArrowRight')) return; // let the keyboard type
      if (s === 'controls' && e.key === 'ArrowUp' && !isVod() && !controlsMenu) {
        e.preventDefault(); e.stopImmediatePropagation();
        closeControls();
        openHome();
        return;
      }
      if (s === 'home' && DIR[e.key] && homeNav(e.key, e)) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (DIR[e.key]) {
        e.preventDefault(); e.stopImmediatePropagation();
        const scroll = s === 'gallery' ? document.activeElement?.closest?.('.gallery-scroll') : null;
        const moved = moveRepeated(scroll || root, e.key, e);
        // Nothing further right: the mini player's controls
        if (moved === false && e.key === 'ArrowRight' && (s === 'home' || s === 'detail')) toMini();
        return;
      }
      if ((e.key === 'Enter' || (e.key === ' ' && document.activeElement === $('flatStage'))) && !typing) {
        const t = document.activeElement;
        if (s === 'home' && t?.matches?.('.dash-tile[data-go="resume"]')) {
          // Press resumes, hold takes it off Continue watching
          e.preventDefault(); e.stopImmediatePropagation();
          const hold = () => { if (!holdFired && rowPressed) { holdFired = true; forgetResumeTile(t); } };
          if (e.repeat) { hold(); return; }
          holdFired = false;
          rowPressed = true;
          armHold(hold);
          return;
        }
        if (s === 'home' && t?.classList.contains('tvh-row')) {
          // Press plays, hold favorites.
          e.preventDefault(); e.stopImmediatePropagation();
          const hold = () => { if (!holdFired && rowPressed && document.activeElement === t) { holdFired = true; toggleFavRow(t); } };
          if (e.repeat) { hold(); return; }
          holdFired = false;
          rowPressed = true; // the release that follows this press plays the row
          armHold(hold);
          return;
        }
        // OK on the picture window in the guide: full screen
        if (s === 'home' && t === $('flatStage') && guideOn() && O().state.current) { e.preventDefault(); e.stopImmediatePropagation(); if (!e.repeat) closeHome(); return; }
        if (t && t !== document.body) { e.preventDefault(); e.stopImmediatePropagation(); t.click(); }
        return;
      }
      if (!typing && e.key.length === 1 && e.key !== ' ') e.stopImmediatePropagation(); // no letter shortcuts while browsing
      return;
    }
    // The picture.
    const vod = isVod();
    if (zapOpen()) {
      const k = e.key;
      if (k === 'ArrowUp' || k === 'ChannelUp') { e.preventDefault(); e.stopImmediatePropagation(); zapMove(-1); return; }
      if (k === 'ArrowDown' || k === 'ChannelDown') { e.preventDefault(); e.stopImmediatePropagation(); zapMove(1); return; }
      if (k === 'ArrowLeft') { e.preventDefault(); e.stopImmediatePropagation(); closeZap(); openHome(); return; }
      if (k === 'ArrowRight') { e.preventDefault(); e.stopImmediatePropagation(); closeZap(); openHome(); return; }
      // OK watches on release; held, it favorites the highlighted channel instead (as in the Live list)
      if (k === 'Enter') {
        e.preventDefault(); e.stopImmediatePropagation();
        const zapHold = () => { if (zapPressed && !zapHeld) { zapHeld = true; const ch = zapList[zapI]; if (ch) { T().toggleFav(ch); T().toast(T().isFav(ch.id) ? `★ ${ch.clean || cleanName(ch.name)} added to favorites` : 'Removed from favorites'); paintZap(); paintCap(); } } };
        if (!e.repeat) { zapPressed = true; zapHeld = false; armHold(zapHold); return; }
        zapHold();
        return;
      }
    }
    switch (e.key) {
      // ▲ opens the controls; ▼ browses the playing channel's list. Channel buttons still zap directly.
      case 'ArrowUp':
        e.preventDefault(); e.stopImmediatePropagation();
        openControls();
        break;
      case 'ArrowDown':
        e.preventDefault(); e.stopImmediatePropagation();
        if (vod) showOsd(); else if (!openZap(1)) openHome({ browse: 1 });
        break;
      case 'ChannelUp':
        e.preventDefault(); e.stopImmediatePropagation();
        if (vod) showOsd(); else surf(1);
        break;
      case 'ChannelDown':
        e.preventDefault(); e.stopImmediatePropagation();
        if (vod) showOsd(); else surf(-1);
        break;
      case 'ArrowLeft':
        e.preventDefault(); e.stopImmediatePropagation();
        if (vod) seekBy(-10); else openHome();
        break;
      case 'ArrowRight':
        e.preventDefault(); e.stopImmediatePropagation();
        if (vod) seekBy(10); else showOsd();
        break;
      case 'Enter':
        e.preventDefault(); e.stopImmediatePropagation();
        if (e.repeat) break;
        if (!nativeAppleControls) { T().togglePlay(); showOsd(); } // Apple’s native media controls handle playback on iOS
        break;
      default:
        if (e.key.length === 1 && e.key !== ' ') e.stopImmediatePropagation(); // the phone UI's letter shortcuts open hidden panels
    }
  }, true);

  addEventListener('keyup', (e) => {
    if (e.key === heldDirection) { heldDirection = ''; heldDirectionAt = 0; }
    if (e.key !== 'Enter') return;
    clearTimeout(holdTimer);
    if (zapPressed) { const held = zapHeld; zapPressed = false; zapHeld = false; if (!held && zapOpen()) zapPick(); return; }
    const pressed = rowPressed;
    rowPressed = false;
    // Ignore the release of the press that opened Home: it didn't start on a row.
    if (!pressed || screen() !== 'home') { holdFired = false; return; }
    const t = document.activeElement;
    if (t?.matches?.('.dash-tile[data-go="resume"]') && !holdFired && !t.classList.contains('gone')) dashGo('resume');
    if (t?.classList.contains('tvh-row') && !holdFired) {
      const ch = listCache[+t.dataset.i];
      if (ch?._day) { showTomorrow = !showTomorrow; if (showTomorrow) sports.wantTomorrow(); computeNow(true); renderChips(); renderBody(false); bodyEl.querySelector('.tvh-row.daybtn')?.focus(); }
      else if (ch && (tab === 'vod' || (tab === 'search' && kindOf(ch) !== 'live'))) {
        if (tab === 'search') searchRestoreI = +t.dataset.i;
        openVod(ch, +t.dataset.i);
      }
      else if (ch) playFromHome(ch);
    }
    holdFired = false;
  }, true);

  // Hold OK on a title you're part-way through takes it off Continue watching; holding it again soon after puts it back.
  // (On any other movie or show, hold OK favorites it.)
  let lastForget = null; // { key, undo, at }
  const UNDO_MS = 8000;
  const inContinue = (it) => { const p = T().vod.progress(it); return !!(p?.d && (kindOf(it) === 'series' || p.t < p.d - 60)); };
  function forgetToggle(key, item) { // → 'removed' | 'restored' | ''
    if (lastForget?.key === key && Date.now() - lastForget.at < UNDO_MS) {
      lastForget.undo(); lastForget = null;
      T().toast('Back on Continue watching');
      return 'restored';
    }
    if (!inContinue(item) || !T().vod.forget) return '';
    lastForget = { key, undo: T().vod.forget(item), at: Date.now() };
    T().toast('Removed from Continue watching · hold OK again to undo');
    return 'removed';
  }
  function forgetResumeTile(tile) {
    if (lastForget?.key === 'tile' && Date.now() - lastForget.at < UNDO_MS) {
      forgetToggle('tile');
      renderBody(false);
      bodyEl.querySelector('.dash-tile[data-go="resume"]')?.focus({ preventScroll: true });
      return;
    }
    const last = resumeLast();
    if (!last || forgetToggle('tile', last.it) !== 'removed') return;
    // The tile stays for a moment, saying so, so a second hold can still undo it
    tile.classList.add('gone');
    const sm = tile.querySelector('.dt-resume small');
    if (sm) sm.textContent = 'Removed · hold OK to undo';
    setTimeout(() => {
      if (tab !== 'dash' || screen() !== 'home' || lastForget?.key !== 'tile') return;
      const was = document.activeElement?.closest?.('.dash-tile')?.dataset.go;
      renderBody(false);
      bodyEl.querySelector(`.dash-tile[data-go="${was === 'resume' ? 'resume' : was || ''}"]`)?.focus({ preventScroll: true });
      if (!bodyEl.contains(document.activeElement)) bodyEl.querySelector('.dash-tile')?.focus({ preventScroll: true });
    }, UNDO_MS);
  }
  function toggleFavRow(row) {
    const ch = listCache[+row.dataset.i];
    if (!ch || ch._day || ch._none) return;
    if ((tab === 'vod' || (tab === 'search' && kindOf(ch) !== 'live')) && forgetToggle(`row:${ch.id}`, ch)) { fillVod(row, ch); return; }
    T().toggleFav(ch._real || ch);
    row.querySelector('.star').style.visibility = T().isFav(ch.id) ? 'visible' : 'hidden';
    T().toast(T().isFav(ch.id) ? '★ Added to favorites' : 'Removed from favorites');
    paintCap();
    if (tab === 'vod') return;
    if (group === FAV) renderBody();
    else renderChips();
  }

  // ---------- Hooks for the Android activity ----------
  window.tunerTV = {
    key(action) {
      const v = T().video, c = O().state.current;
      if (action === 'playpause') { T().togglePlay(); if (screen() === 'controls') paintControls(); else showOsd(); }
      else if (action === 'play') { if (v.paused) T().togglePlay(); if (screen() === 'controls') paintControls(); else showOsd(); }
      else if (action === 'pause') { if (!v.paused) T().togglePlay(); if (screen() === 'controls') paintControls(); else showOsd(); }
      else if (action === 'next') { if (c && kindOf(c) === 'live') surf(1); else showOsd(); }
      else if (action === 'prev') { if (c && kindOf(c) === 'live') surf(-1); else showOsd(); }
      else if (action === 'ff') seekBy(10);
      else if (action === 'rw') seekBy(-10);
    },
    // Called by the activity on Back. True if the page used it; false means leave the app.
    back: () => goBack(),
  };

  addEventListener('pagehide', () => { if (liveCode) P().tvCancel(liveCode); });

  // ---------- Playlists arriving from the phone ----------
  // Edits made on the phone land here within a minute (or when Home opens); say so and show them.
  let seen = null;
  const sig = () => JSON.stringify(P().doc.playlists.map((l) => l.key));
  function watchPlaylists() {
    const now = sig();
    if (seen === null) { seen = now; return; }
    if (now === seen) return;
    const before = new Set(JSON.parse(seen));
    seen = now;
    const added = P().doc.playlists.filter((l) => !before.has(l.key));
    if (isOpen.home() && tab === 'phone' && setSec === 'playlists') renderBody(false);
    if (!added.length) return;
    const o = O();
    // Nothing on screen yet: just start the new playlist. Otherwise leave the picture alone and say it's there.
    if (added.some((l) => l.url === T().source()?.url)) return; // added here, and already showing
    if (!o.state.current && !o.state.channels.length) o.loadPlaylist(added[0].url, added[0].name, { fresh: false });
    else T().toast(`New from ${WEB ? 'another device' : 'your phone'}: ${added[0].name}. Settings → Playlists to switch.`);
  }
  // ---------- Touch (Tuner view in a browser) ----------
  if (WEB) {
    // The browser's Back button while watching opens the menu instead of leaving the site (the Quest app has its own Back).
    if (!/TunerQuest/.test(navigator.userAgent)) {
      installBackToMenu({
        watching: () => (screen() === 'player' || screen() === 'controls') && !!O()?.state.current,
        toMenu: () => { if (screen() === 'controls') closeControls(); openHome({ menu: true }); },
      });
    }
    // Rows play on a tap; a long press favorites (the remote's "hold OK")
    let pressTimer = 0, swallow = false;
    bodyEl.addEventListener('pointerdown', (e) => {
      const row = e.target.closest?.('.tvh-row');
      clearTimeout(pressTimer);
      if (!row || row.classList.contains('daybtn')) return;
      pressTimer = setTimeout(() => { swallow = true; toggleFavRow(row); navigator.vibrate?.(15); }, 650);
    });
    for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) bodyEl.addEventListener(ev, () => clearTimeout(pressTimer));
    bodyEl.addEventListener('scroll', () => clearTimeout(pressTimer), { passive: true });
    bodyEl.addEventListener('contextmenu', (e) => e.preventDefault());
    bodyEl.addEventListener('click', (e) => {
      const t = e.target.closest?.('.tvh-row');
      if (!t || screen() !== 'home') return;
      if (swallow) { swallow = false; return; }
      const ch = listCache[+t.dataset.i];
      if (ch?._day) { showTomorrow = !showTomorrow; if (showTomorrow) sports.wantTomorrow(); computeNow(true); renderChips(); renderBody(false); }
      else if (ch && (tab === 'vod' || (tab === 'search' && kindOf(ch) !== 'live'))) {
        if (tab === 'search') searchRestoreI = +t.dataset.i;
        openVod(ch, +t.dataset.i);
      }
      else if (ch) playFromHome(ch);
    });
    // Visible Back / Close, since there is no Back key
    const mkBtn = (cls, label, fn) => { const b = el('button', `web-btn ${cls}`, label); b.onclick = fn; document.body.append(b); return b; };
    mkBtn('web-menu', '☰ Menu', () => { if (screen() === 'controls') closeControls(); if (screen() === 'player') openHome({ menu: true }); });
    mkBtn('web-back', '‹ Back', () => goBack());
    // While a picture fills the window and plays, the pointer, Menu and full screen buttons and the controls bar get
    // out of the way after 3 s without the mouse moving; moving it brings them back
    if (!matchMedia('(hover: none)').matches) {
      let idleTimer = 0;
      const watching = () => { const v = T()?.video; return !!O()?.state.current && v && !v.paused && (screen() === 'player' || screen() === 'controls'); };
      const goIdle = () => {
        if (!watching()) return;
        html.classList.add('web-idle');
        if (screen() === 'controls' && !controls.contains(document.activeElement?.closest?.('.tvc-menu') || null)) closeControls();
      };
      const wake = () => { html.classList.remove('web-idle'); clearTimeout(idleTimer); idleTimer = setTimeout(goIdle, 3000); };
      for (const ev of ['mousemove', 'mousedown', 'wheel', 'keydown']) addEventListener(ev, wake, { passive: true, capture: true });
      document.addEventListener('playing', wake, true);
      wake();
    }
    // Full screen (the browser's own, so the tabs and bars go too): a button by the picture, double-click it, or F
    if (document.documentElement.requestFullscreen) {
      const FS_ON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
      const FS_OFF = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>';
      const toggleFs = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});
      const fs = el('button', 'web-fs', ''); // on the picture itself, so it is wherever the picture is
      fs.onclick = (e) => { e.stopPropagation(); toggleFs(); };
      fs.addEventListener('dblclick', (e) => e.stopPropagation());
      // The picture's element comes and goes with the player, so the button moves into it whenever something plays
      const placeFs = () => { const st = $('flatStage'); if (st && fs.parentElement !== st) st.append(fs); };
      placeFs();
      document.addEventListener('playing', placeFs, true);
      document.addEventListener('loadstart', placeFs, true);
      const paintFs = () => { const on = !!document.fullscreenElement; fs.innerHTML = on ? FS_OFF : FS_ON; fs.title = on ? 'Exit full screen (F)' : 'Full screen (F)'; fs.setAttribute('aria-label', fs.title); html.classList.toggle('web-full', on); };
      paintFs();
      document.addEventListener('fullscreenchange', paintFs);
      document.addEventListener('dblclick', (e) => { if (e.target.closest?.('#flatStage') && !e.target.closest('.web-fs')) { e.preventDefault(); toggleFs(); } });
      webFsKey = (e) => { // called first by the key handler below, which otherwise swallows letters while browsing
        if ((e.key !== 'f' && e.key !== 'F') || e.ctrlKey || e.metaKey || e.altKey) return false;
        const t = e.target;
        if (t?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t?.tagName || '')) return false;
        e.preventDefault(); e.stopImmediatePropagation();
        if (!e.repeat) toggleFs();
        return true;
      };
    }
    const x = el('button', 'tvh-x', '✕ Picture'); x.onclick = () => goBack(); tabsEl.append(x);
    new MutationObserver(() => { if (!tabsEl.contains(x)) tabsEl.append(x); }).observe(tabsEl, { childList: true });
    // Tap the picture for the controls (pause, seek, audio, captions, episodes, guide). In Quest Browser the trigger on
    // live TV opens the guide instead (the picture shrinks into its corner), and on a film the controls.
    // (on the document: the picture's element is replaced when a new stream starts, which dropped a listener on it)
    document.addEventListener('click', (e) => {
      if (!e.target.closest?.('#flatStage') || e.target.closest('.web-fs')) return;
      if (miniOn() && (screen() === 'home' || screen() === 'detail')) miniFull();
      else if (screen() === 'home' && guideOn() && tab === 'live' && O().state.current) closeHome();
      else if (QB && screen() === 'player' && O().state.current && !isVod()) openHome();
      else if (!nativeAppleControls && screen() === 'player' && O().state.current) openControls();
    });
    controls.addEventListener('click', (e) => { if (e.target === controls) goBack(); }); // tap outside the bar
    // Swipe up or down on the picture (or scroll over it) for the channel list; again to move through it
    let swipeY = null;
    document.addEventListener('touchstart', (e) => { if (!e.target.closest?.('#flatStage')) return; swipeY = screen() === 'player' ? e.touches[0].clientY : null; }, { passive: true });
    document.addEventListener('touchend', (e) => { if (!e.target.closest?.('#flatStage')) return;
      if (swipeY == null) return;
      const dy = e.changedTouches[0].clientY - swipeY;
      swipeY = null;
      if (Math.abs(dy) < 50 || isVod()) return;
      const d = dy < 0 ? 1 : -1;
      if (zapOpen()) zapMove(d); else openZap(d);
    }, { passive: true });
    let wheelAt = 0;
    if (!QB) document.addEventListener('wheel', (e) => { if (!e.target.closest?.('#flatStage')) return;
      if (screen() !== 'player' || isVod() || Math.abs(e.deltaY) < 4) return;
      e.preventDefault();
      if (Date.now() - wheelAt < 160) return;
      wheelAt = Date.now();
      const d = e.deltaY > 0 ? 1 : -1;
      if (zapOpen()) zapMove(d); else openZap(d);
    }, { passive: false });
    detail.addEventListener('click', (e) => { if (e.target === detail) goBack(); });
  }

  // ---------- Quest Browser (pointer + thumbstick) ----------
  // Always full screen. A page can only ask for it on a click, so the first trigger press anywhere does it, and any
  // later press does it again if the browser dropped out (the Meta button, a system dialog, the browser's own control).
  // Until then a hint says so. The press still does what it was aimed at.
  let fullScreenPending = false;
  function fullScreen() {
    if (!QB || fullScreenPending || document.fullscreenElement || !document.documentElement.requestFullscreen) return;
    fullScreenPending = true;
    document.documentElement.requestFullscreen({ navigationUI: 'hide' })
      .catch(() => {}) // refused: the next press tries again
      .finally(() => { fullScreenPending = false; });
  }
  if (QB) {
    html.classList.add('qb');
    document.addEventListener('fullscreenchange', () => html.classList.toggle('qb-full', !!document.fullscreenElement));
    document.body.append(el('div', 'qb-full-hint', 'Pull the trigger anywhere for full screen'));
    for (const ev of ['pointerdown', 'pointerup', 'click']) addEventListener(ev, () => fullScreen(), true);
    // Thumbstick. It never changes the channel by itself:
    //   picture, live TV  ▲▼ opens the guide on the playing channel's folder, one step from it (nothing is tuned yet)
    //   picture, film     ◀▶ (or ▲▼) skips 10 s
    //   guide / lists     ▲▼ moves the highlight one row at a time; the trigger on a channel watches it (the confirm)
    let stickAt = 0;
    const stickReady = (ms) => { const now = Date.now(); if (now - stickAt < ms) return false; stickAt = now; return true; };
    addEventListener('wheel', (e) => {
      const s = screen(), dx = e.deltaX, dy = e.deltaY;
      const vertical = Math.abs(dy) >= Math.abs(dx);
      if (s === 'player' && O().state.current) {
        e.preventDefault();
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 4) return;
        if (isVod()) { if (stickReady(300)) seekBy((vertical ? -dy : dx) > 0 ? 10 : -10); }
        else if (vertical) { if (zapOpen()) { if (stickReady(170)) zapMove(dy < 0 ? -1 : 1); } else if (stickReady(500) && !openZap(dy < 0 ? -1 : 1)) openHome({ browse: dy < 0 ? -1 : 1 }); }
        else if (stickReady(500)) showOsd();
        return;
      }
      if (s !== 'home' || !vertical || Math.abs(dy) < 4 || !e.target.closest?.('.tvh-body, #flatStage')) return;
      const rows = bodyEl.querySelector('.tvh-row');
      if (!rows) return; // nothing to highlight: let it scroll
      e.preventDefault();
      if (!stickReady(170)) return; // a held stick repeats, one row at a time
      const t = document.activeElement;
      if (t?.classList.contains('tvh-row') && bodyEl.contains(t)) move(bodyEl, 0, dy > 0 ? 1 : -1);
      else {
        const row = bodyEl.querySelector('.tvh-row.playing') || rows;
        row.focus();
        row.scrollIntoView({ block: 'center' });
      }
    }, { passive: false });
    // Moving the ray over the picture brings up what's playing and the controller hints.
    let movedAt = 0;
    addEventListener('pointermove', (e) => {
      if (screen() !== 'player' || e.target.closest?.('.web-btn') || Date.now() - movedAt < 1500) return;
      movedAt = Date.now();
      if (osd.classList.contains('hidden')) showOsd(3500);
    }, { passive: true });
  }

  // ---------- Boot ----------
  const boot = () => {
    nativeAppleControls = WEB && !!T().nativeVideoControls;
    T().onRating?.(onRatingArrived);
    T().vod?.onClosed((viaBack) => { if (viaBack && vodReturn) { vodReturn = false; openHome({ keepTab: true }); } });
    import('./qr.js').catch(() => {}); // warm the cache so the setup screen draws its code at once
    T().video.controls = nativeAppleControls;
    // Android WebView draws a large grey play icon on a <video> that has nothing to show; a transparent poster replaces it.
    T().video.poster = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
    checkUpdate('timer'); // sets the baseline
    watchPlaylists();
    setInterval(watchPlaylists, 4000);
    if (needsSetup()) runSetup(); else settleOnHome();
  };
  if (window.o3xr) boot(); else addEventListener('o3xr-ready', boot, { once: true });
}
