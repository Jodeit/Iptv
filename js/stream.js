// Attaches HLS, MPEG-TS/FLV or plain progressive streams to a <video> element,
// falling back through engines when one can't handle a URL.

/* global Hls, mpegts */

import { probe, describeProbe } from './diagnose.js';
import { classifyPlayback } from './audit.js';

// 'auto' | 'hlsjs' | 'native': which engine plays HLS first (Sources → Display).
let hlsPreference = 'auto';
export const setHlsPreference = (p) => { hlsPreference = p || 'auto'; };
// AirPlay sends the Apple TV a URL to fetch itself, so only Safari's own player (a plain src)
// can send video. MSE engines may play audio only on the Apple TV.
let airPlay = false;
export const setAirPlay = (on) => { airPlay = !!on; };

// Seconds to keep buffered ahead: a bigger cushion rides out slow providers and proxies.
// preroll = seconds to build up before a movie file starts playing.
const BUFFER_LEVELS = {
  normal: { ahead: 45, hls: 60, preroll: 0, tsPreroll: 2.5 },
  large: { ahead: 150, hls: 180, preroll: 20, tsPreroll: 4.5 },
  max: { ahead: 400, hls: 400, preroll: 45, tsPreroll: 7.0 },
};
let bufferLevel = BUFFER_LEVELS.normal;
export const setBufferLevel = (k) => { bufferLevel = BUFFER_LEVELS[k] || BUFFER_LEVELS.normal; };
let mpegtsWorker = true;
export const setMpegtsWorker = (on) => { mpegtsWorker = !!on; };

export class StreamPlayer {
  constructor(video, { onStatus = () => {}, onError = () => {}, onWarn = () => {}, onNote = () => {}, onProblem = () => {}, onLog = () => {}, onSlow = () => {}, onStall = () => {} } = {}) {
    this.video = video;
    this.onStatus = onStatus;
    this.onError = onError;
    this.onWarn = onWarn;
    this.onNote = onNote;
    this.onProblem = onProblem; // a ✗ or ⚠ line of the playback log (failures, warnings)
    this.onLog = onLog; // (report) after each new line, so the playback log stays live
    this.health = new Health(video, (line) => this.log(line), () => onSlow(), (secs) => onStall(secs));
    this.hls = null;
    this.ts = null;
    this.token = 0;
    this.report = [];
    this.lastDiagnosis = null;
    this.lastVia = '';
  }

  log(line) {
    const t = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    this.report.push(`${t} ${line}`);
    // Failures, warnings, reconnects and stalls of 2 s or more go to the problem log (and the server's /logs), so a
    // picture that jumps or freezes on a headset can be traced afterwards.
    if (/^[✗⚠↻]/.test(line) || /^MKV: (video|jumped|skipped)/.test(line) || /^⏸ buffering (?:[2-9]|\d{2,})/.test(line)) this.onProblem(line);
    if (this.report.length > 300) this.report.splice(0, this.report.length - 300);
    this.onLog(this.report);
  }

  metrics() { return this.health.metrics(); }

  cancelRebuffer() {
    if (this._rebufferTimer) { clearInterval(this._rebufferTimer); this._rebufferTimer = 0; }
    this._rebuffering = false;
  }

  holdLiveBuffer(token) {
    if (this._rebuffering) return;
    const target = Math.min(2.5, bufferLevel.tsPreroll || 2.5);
    this._rebuffering = true;
    this._lastRebufferAt = Date.now();
    const v = this.video;
    v.pause?.();
    const started = Date.now();
    this._rebufferTimer = setInterval(() => {
      if (token !== this.token || !this._rebuffering) { this.cancelRebuffer(); return; }
      if (this.bufferedAhead() >= target || Date.now() - started >= 3500) {
        this.cancelRebuffer();
        if (token === this.token) v.play?.()?.catch?.(() => {});
      }
    }, 150);
  }

  destroy() {
    clearInterval(this.watchdog);
    this.cancelRebuffer();
    this._rebufferCleanup?.();
    this._rebufferCleanup = null;
    this._cleanup?.();
    this._cleanup = null;
    this.mediaInfo = null;
    this.probeAc?.abort?.();
    this.probeAc = null;
    this.health.stop();
    if (this.mkvp) { this.mkvp.destroy(); this.mkvp = null; }
    // On AirPlay with Safari's own player, the next channel just takes over the src: emptying the element first can
    // end the AirPlay session, and the picture would drop back to the phone.
    const keepRoute = airPlay && this.video.webkitCurrentPlaybackTargetIsWireless && !this.mkvp && !this.hls && !this.ts;
    if (this.hls) { this.hls.destroy(); this.hls = null; }
    if (this.ts) {
      try { this.ts.pause(); this.ts.unload(); this.ts.detachMediaElement(); this.ts.destroy(); } catch { /* ignore */ }
      this.ts = null;
    }
    if (keepRoute) return;
    this.video.removeAttribute('src');
    this.video.load();
  }

  // `sources` is a URL or a list of { src, hint } candidates tried in order. `hint` is the
  // original stream URL, used to pick engines when `src` is a proxied URL.
  // `startAt` (seconds) resumes a film part-way through.
  // engine / forceTranscode: play with that engine only (and, for the MKV engine, convert AC-3 / E-AC-3 / DTS / TrueHD audio
  // whatever the browser claims). They stay in force for reconnects of the same source, until the next fresh load.
  async load(sources, { reconnect = false, startAt = 0, keepReport = false, engine: only = null, forceTranscode = false, live = false } = {}) {
    const token = ++this.token;
    this.destroy();
    let list = (Array.isArray(sources) ? sources : [sources]).map((s) => (typeof s === 'string' ? { src: s, hint: s } : s));
    let switchedToHls = false;
    if (!reconnect) {
      this.sources = list;
      this.sticky = { engine: only, force: forceTranscode };
      this.reconnects = 0;
      this.live = live;
      this.resumeAt = live ? 0 : startAt;
      this.lastDiagnosis = null;
      this.lastVia = '';
      if (!keepReport) this.report = [];
    } else if (this.winner || (this.live && this.lastEngine === 'mpegts' && this.reconnects >= 2)) {
      // Go straight back to what worked, or switch to HLS after repeated MPEG-TS stalls.
      const reordered = reorderReconnectSources(list, {
        live: this.live,
        lastEngine: this.lastEngine,
        reconnects: this.reconnects,
        winnerSource: this.winner?.source || null,
      });
      list = reordered.list;
      switchedToHls = reordered.switchedToHls;
      if (switchedToHls) this.log('↻ switching from MPEG-TS to HLS for deeper buffering after repeated stalls');
      await new Promise((r) => setTimeout(r, 1500)); // give the provider a moment to release the old connection
      if (token !== this.token) return false;
    }
    this.winner = null;
    let plans = list.flatMap((source) => orderEngines(source.hint || source.src).map((engine) => ({ source, engine })));
    const wanted = this.sticky?.engine;
    if (wanted && plans.some((p) => p.engine === wanted)) plans = plans.filter((p) => p.engine === wanted);
    // Straight to the way that last worked with this provider (proxy or not, HLS / .ts / plain address / file type,
    // engine), instead of waiting out the same failed tries every time: for live channels, and for films and episodes
    // (a Matroska file the built-in player can't show went to it first, costing the account's one connection)
    if (!reconnect && !wanted) {
      const pref = streamPref(list[0]?.hint || list[0]?.src);
      const i = pref ? plans.findIndex((p) => planShape(p) === pref) : -1;
      if (i > 0) plans.unshift(...plans.splice(i, 1));
    }
    if (reconnect && this.lastEngine && !switchedToHls) {
      const i = plans.findIndex((p) => p.source === list[0] && p.engine === this.lastEngine);
      if (i > 0) plans.unshift(...plans.splice(i, 1));
    }
    let refused = false;
    let refusal = null;
    let directRefused = false;
    const refusedFormats = new Set();
    if (!plans.length) this.report.push(`✗ unsupported format: this browser can’t play ${list[0]?.hint?.split('?')[0].split('.').pop().toUpperCase() || 'this'} files`);
    const deadSources = new Set();
    let retried401 = false;
    let touched = reconnect || !!this.lastPlayedAt; // an earlier try, or the stream just replaced, may still hold the provider's connection
    for (const [i, plan] of plans.entries()) {
      const { source, engine } = plan;
      const { src, hint, label } = source;
      if (token !== this.token) return false;
      if (deadSources.has(source) || (directRefused && !label)) continue;
      if (label && refusedFormats.has(/\.m3u8(\?|$)/i.test(hint || src) ? 'hls' : 'other')) continue;
      this.step = `${ENGINE_NAMES[engine]}${label ? ' via proxy' : ''}${plans.length > 1 ? ` (try ${i + 1} of ${plans.length})` : ''}`;
      this.progress(token, reconnect ? 'Reconnecting' : 'Connecting');
      try {
        // A source that never answers (or streams endlessly where a playlist was expected)
        // shouldn't hold up the remaining tries.
        // The MKV engine may have to download the audio decoder first (about 32 MB), so it gets much longer when asked for
        const startLimit = engine === 'mkv' && this.sticky?.engine === 'mkv' ? 150000 : 15000;
        await withTimeout(this[engine](src, token), startLimit, `no response within ${startLimit / 1000}s`);
        if (token !== this.token) return false;
        this.progress(token, 'Starting video');
        await withTimeout(this.video.play().catch(async (e) => {
          // Interrupted, not refused: Safari aborts a pending play() when playback moves to
          // AirPlay (or the source reloads). Give it a moment and ask again.
          if (e?.name === 'AbortError') {
            await new Promise((r) => setTimeout(r, 800));
            if (token !== this.token) return;
            return this.video.play().catch((e2) => { if (e2?.name !== 'AbortError') throw e2; });
          }
          // Autoplay with sound can be blocked until the user interacts; retry muted.
          this.video.muted = true;
          return this.video.play();
        }), 25000, 'no video within 25s');
        if (token !== this.token) return false;
        await this.confirmPlaying(token);
        if (token !== this.token) return false;
        // The MKV remuxer starts at resumeAt itself; other engines jump once they're playing.
        if (!this.live && this.resumeAt > 0 && engine !== 'mkv' && Number.isFinite(this.video.duration) && this.resumeAt < this.video.duration - 5) {
          this.video.currentTime = this.resumeAt;
        }
        this.winner = { source };
        this.lastEngine = engine;
        this.lastVia = label ? 'proxy' : 'direct';
        this.lastDiagnosis = null;
        rememberStreamPref(hint || src, planShape({ source, engine }));
        this.lastPlayedAt = Date.now(); // lets a later refusal say whether other streams were working
        this.onStatus(`Playing · ${engine}${label ? ` · ${label}` : ''}`);
        this.log(`▶ playing with ${ENGINE_NAMES[engine]}${label ? ' via proxy' : ''}: ${hint || src}`);
        this.health.start(engine, this);
        this.watch(token);
        return true;
      } catch (err) {
        console.warn(`[stream] ${engine} failed for ${hint || src}`, err);
        if (airPlay && engine === 'native') this.log('ℹ AirPlay is on: the Apple TV fetched this stream itself and couldn’t play it');
        this.log(`✗ ${engine}${label ? ` (${label})` : ''} ${hint || src}: ${err.message}`);
        const v = this.video, rg = [...Array(v.buffered.length).keys()].map((i) => `${v.buffered.start(i).toFixed(1)}-${v.buffered.end(i).toFixed(1)}`).join(',');
        if (this.mkvp?.stateText) this.log(`✗ mkv buffers: ${this.mkvp.stateText()}`);
        this.log(`✗ video state: ready ${v.readyState}, network ${v.networkState}, error ${v.error ? `${v.error.code} ${v.error.message || ''}`.trim() : 'none'}, buffered [${rg}], ${v.videoWidth}×${v.videoHeight}`);
        this.destroy();
        // A refusal (bad login, connection limit) won't change with another variant, and
        // every extra try counts against the account.
        // A direct request can be refused just for coming from a browser (its Origin header or
        // user agent), so skip the other direct tries but still give the proxy its turn.
        // Accounts with one connection answer 401 while a previous try or reloaded page's connection is still closing:
        // once, give it a moment and ask again before calling it a refusal.
        if (/HTTP 401\b/.test(err.message) && !retried401) {
          retried401 = true;
          this.log('… 401: the provider may still be closing the previous connection, asking again in 2.5 s');
          await new Promise((r) => setTimeout(r, 2500));
          if (token !== this.token) return false;
          plans.splice(i + 1, 0, plan);
          continue;
        }
        touched = true;
        if (/HTTP (401|403|456|458)\b/.test(err.message)) {
          if (!label && plans.some((p) => p.source.label)) { directRefused = true; continue; }
          // Some accounts may only use one format (e.g. .ts but not HLS): give each format one go.
          const fmt = (u) => (/\.m3u8(\?|$)/i.test(u) ? 'hls' : 'other');
          refusedFormats.add(fmt(hint || src));
          if (plans.slice(i + 1).some((p) => p.source.label && !refusedFormats.has(fmt(p.source.hint || p.source.src)))) continue;
          refused = true; break;
        }
        // Not there at all: other engines would only ask again for the same missing file. The same for an address that
        // never answered, or answered but sent no video: the built-in player and MPEG-TS engine would each wait another
        // 15 s for nothing (the log had one .m3u8 cost 26 s with hls.js, then 15 s more with the built-in player).
        if (/HTTP (404|410)\b|manifestParsingError|manifestLoadTimeOut|no response within|no video within/.test(err.message)) deadSources.add(source);
      }
    }
    if (token !== this.token) return false;
    if (!refused && directRefused) refused = true; // the direct request was refused and the proxy tries found nothing better
    // Look at what each address actually returns (one probe per distinct source).
    const probeAc = new AbortController();
    this.probeAc = probeAc;
    const seen = new Set(), probed = [];
    const max = refused ? 1 : 4; // a refusal already tells us the status; one look at what the provider says (its own message, who answered)
    const probes = Math.min(max, new Set(list.map((x) => x.src)).size);
    for (const { src, hint } of list) {
      if (seen.has(src) || seen.size >= max || token !== this.token) continue;
      seen.add(src);
      this.onStatus(`Didn’t play. Checking why (${seen.size} of ${probes})…`, { loading: true, frac: (seen.size - 1) / probes });
      const pr = await probe(src, { signal: probeAc.signal });
      if (token !== this.token) return false;
      this.log(`? ${hint || src} → ${describeProbe(pr)}`);
      probed.push(pr);
    }
    // What the provider itself answered counts too: a player often reports only "format not supported" when the answer was a refusal
    const isRefusal = (x) => /^(401|403|406|451|456|458)$/.test(String(x.upstream || x.status));
    const bad = probed.find(isRefusal);
    if (bad && !probed.some((x) => !x.error && x.status < 400 && !isRefusal(x))) refused = true;
    if (refused) {
      const m = this.report.join('\n').match(/(?:provider answered|HTTP) (401|403|406|451|456|458)\b/);
      refusal = {
        status: bad ? String(bad.upstream || bad.status) : m?.[1] || '',
        message: bad?.content?.message || '',
        proxyKind: bad?.proxyKind || '',
        othersWorked: !!this.lastPlayedAt && Date.now() - this.lastPlayedAt < 30 * 60000,
      };
    }
    const diagnosis = classifyPlayback({ report: this.report, probes: probed, refused, refusal });
    this.lastDiagnosis = diagnosis;
    this.lastVia = probed.some((p) => p.proxyKind) || list.some((s) => s.label) ? 'proxy' : 'direct';
    this.log(`≡ diagnosis: ${diagnosis.fault} (${diagnosis.code}) — ${diagnosis.summary}`);
    if (token === this.token) this.onError(diagnosis.summary, this.report, { refused, refusal, diagnosis, probes: probed });
    return false;
  }

  // play() can resolve while nothing is actually showing (a stalled connection, a codec the
  // browser accepts but can't decode). Count the engine as working only once the clock moves.
  async confirmPlaying(token, ms = 12000) {
    const v = this.video;
    const start = v.currentTime;
    const t0 = Date.now();
    while (token === this.token && Date.now() - t0 < ms) {
      // On AirPlay the Apple TV plays it; this page's clock may not move for a while.
      if (v.paused || v.currentTime - start >= 0.4 || v.webkitCurrentPlaybackTargetIsWireless) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (token !== this.token) return;
    const buf = this.bufferedAhead();
    throw new Error(`no picture after ${ms / 1000}s (ready state ${v.readyState}, ${v.videoWidth}×${v.videoHeight}, ${buf.toFixed(1)}s buffered)`);
  }

  // Reconnects when playback freezes for 20s (or the engine reports a fatal error), up to
  // three times per channel, instead of leaving a dead picture on screen.
  watch(token) {
    clearInterval(this.watchdog);
    let last = this.video.currentTime;
    let stalled = 0;
    this.watchdog = setInterval(() => {
      if (token !== this.token) return clearInterval(this.watchdog);
      const v = this.video;
      if ((v.paused && !this._rebuffering) || v.currentTime !== last || v.webkitCurrentPlaybackTargetIsWireless) { last = v.currentTime; stalled = 0; return; }
      stalled += 2;
      const limit = this.lastEngine === 'mpegts' ? 12 : 20;
      if (stalled >= limit) this.recover(token, 'stream stalled');
    }, 2000);
  }

  recover(token, reason) {
    if (token !== this.token) return;
    // Films resume where they were; live streams rejoin the live edge.
    if (this.live) this.resumeAt = 0;
    else if (this.video.duration && Number.isFinite(this.video.duration)) this.resumeAt = this.video.currentTime;
    clearInterval(this.watchdog);
    this.log(`↻ ${reason} after playing (reconnect ${this.reconnects + 1} of 3)`);
    if (this.reconnects >= 3) {
      const src = this.winner?.source?.src || this.sources?.[0]?.src || '';
      const hint = this.winner?.source?.hint || this.sources?.[0]?.hint || src;
      this.destroy();
      const finishDrop = (probes = []) => {
        if (token !== this.token) return;
        const diagnosis = classifyPlayback({ report: this.report, probes, error: reason, dropped: true });
        this.lastDiagnosis = diagnosis;
        this.log(`≡ diagnosis: ${diagnosis.fault} (${diagnosis.code}) — ${diagnosis.summary}`);
        this.onError(diagnosis.summary, this.report, { dropped: true, diagnosis, probes });
      };
      if (src && typeof fetch === 'function') {
        this.onStatus('Stream dropped. Checking why…', { loading: true });
        probe(src, { timeoutMs: 5000 }).then((pr) => {
          if (token !== this.token) return;
          this.log(`? ${hint || src} → ${describeProbe(pr)}`);
          finishDrop([pr]);
        }).catch(() => finishDrop([]));
      } else {
        finishDrop([]);
      }
      return;
    }
    this.reconnects++;
    this.onStatus(`Stream dropped (${reason}). Reconnecting ${this.reconnects} of 3…`, { loading: true });
    this.load(this.sources, { reconnect: true });
  }

  // Jumps a live stream back to the live edge: seeks directly when the player has a live edge
  // (HLS sync position or a live seekable range), otherwise reconnects cleanly to live.
  goLive() {
    if (!this.live) return null;
    this.cancelRebuffer();
    const v = this.video;
    if (this.hls && Number.isFinite(this.hls.liveSyncPosition) && this.hls.liveSyncPosition > 0) {
      v.currentTime = this.hls.liveSyncPosition;
      try { this.hls.startLoad(-1); } catch { /* ignore */ }
      if (v.paused) v.play?.()?.catch?.(() => {});
      return 'seek';
    }
    const sk = v.seekable;
    if (sk?.length && !v.ended) {
      const start = sk.start(0), end = sk.end(sk.length - 1);
      if (Number.isFinite(end) && end - v.currentTime > 2) {
        v.currentTime = Math.max(start, end - 0.5);
        if (v.paused) v.play?.()?.catch?.(() => {});
        return 'seek';
      }
    }
    if (this.sources?.length) {
      this.log('↻ jumping back to live');
      this.load(this.sources, { live: true });
      return 'reload';
    }
    return null;
  }

  // Status while tuning: current step, plus how much video has arrived.
  progress(token, phase, detail = '', frac = null) {
    if (token !== this.token) return;
    this.onStatus(`${phase} · ${this.step}${detail ? ` · ${detail}` : ''}…`, { loading: true, frac });
  }

  bufferedAhead() {
    const v = this.video;
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.end(i) >= v.currentTime) return v.buffered.end(i) - Math.max(v.currentTime, v.buffered.start(i));
    }
    return 0;
  }

  hlsjs(url, token) {
    return new Promise((resolve, reject) => {
      if (!window.Hls || !Hls.isSupported()) return reject(new Error('hls.js unsupported'));
      const lowRam = /TunerTV|Android|iPhone|iPad/i.test(typeof navigator !== 'undefined' ? navigator.userAgent : '');
      const hls = new Hls({
        enableWorker: true,
        // Buffer generously and sit further behind the live edge: every segment travels
        // provider → proxy → headset, so a deeper cushion absorbs slow ones.
        backBufferLength: 30,
        maxBufferLength: bufferLevel.hls,
        maxMaxBufferLength: Math.max(120, bufferLevel.hls),
        maxBufferSize: lowRam ? 60e6 : 150e6,
        liveSyncDurationCount: 5,
        liveMaxLatencyDurationCount: Infinity, // don't skip ahead after a stall
        startFragPrefetch: true,
        // Segments through the proxy sometimes take a long time to first byte; the 10s default
        // gave up and stalled playback even though the average download speed was fine.
        fragLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 30000,
            maxLoadTimeMs: 120000,
            timeoutRetry: { maxNumRetry: 4, retryDelayMs: 0, maxRetryDelayMs: 0 },
            errorRetry: { maxNumRetry: 6, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
          },
        },
        // A live stream re-reads its playlist every few seconds. Through the proxy one of those reads sometimes fails
        // (a timeout, a refused connection, a 401 while the provider counts connections); two failures in a row used to
        // be fatal and restart the channel. Keep trying for about half a minute instead, playing from the buffer.
        playlistLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 10000,
            maxLoadTimeMs: 20000,
            timeoutRetry: { maxNumRetry: 4, retryDelayMs: 500, maxRetryDelayMs: 4000 },
            errorRetry: { maxNumRetry: 6, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
          },
        },
        // Fail fast on the first playlist: other sources are waiting their turn.
        manifestLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 8000,
            maxLoadTimeMs: 12000,
            timeoutRetry: { maxNumRetry: 0, retryDelayMs: 0, maxRetryDelayMs: 0 },
            errorRetry: { maxNumRetry: 1, retryDelayMs: 500, maxRetryDelayMs: 1000 },
          },
        },
      });
      this.hls = hls;
      let ready = false;
      let bytes = 0;
      let inPlace = []; // times of in-place network recoveries (see ERROR below)
      let mediaRecoveries = [];
      hls.on(Hls.Events.MANIFEST_LOADED, () => this.progress(token, 'Channel found, loading video'));
      hls.on(Hls.Events.FRAG_LOADED, (_, data) => {
        bytes += data.payload?.byteLength || 0;
        const st = data.frag?.stats;
        // stats.loaded: the payload itself may already be handed to hls.js's worker (0 bytes here).
        if (st?.loading) this.health.fragment(st.loaded || st.total || 0, st.loading.end - st.loading.start, data.frag.duration);
        if (this.video.paused) this.progress(token, 'Buffering', mb(bytes), this.bufferedAhead() / 3);
      });
      const captureHlsInfo = () => {
        const lvl = hls.levels?.[hls.currentLevel >= 0 ? hls.currentLevel : 0];
        this.mediaInfo = {
          container: 'HLS',
          videoCodec: lvl?.videoCodec || '',
          audioCodec: lvl?.audioCodec || '',
          fps: Number(lvl?.frameRate) || 0,
          width: lvl?.width || 0,
          height: lvl?.height || 0,
        };
      };
      hls.on(Hls.Events.MANIFEST_PARSED, () => { captureHlsInfo(); ready = true; resolve(); });
      hls.on(Hls.Events.LEVEL_SWITCHED, captureHlsInfo);
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (!data.fatal) {
          if (ready && token === this.token) this.health.note(`hls.js: ${data.details}${data.response?.code ? ` (HTTP ${data.response.code})` : ''}`);
          return;
        }
        if (!ready) return reject(new Error(`${data.details}${data.response?.code ? ` (HTTP ${data.response.code})` : ''}`));
        if (token !== this.token) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          const now = Date.now();
          mediaRecoveries = mediaRecoveries.filter((t) => now - t < 60000);
          if (mediaRecoveries.length < 2) {
            mediaRecoveries.push(now);
            hls.recoverMediaError();
            return;
          }
          this.recover(token, `media decode error (${data.details})`);
          return;
        }
        // A network error that outlasted the retries above. Pick up again in place first: the buffer and the position
        // stay, so the picture doesn't blank and jump back the way a full reconnect does. Three tries a minute, then
        // the full reconnect.
        // internalException is fatal when a segment download fails with an exception rather than an HTTP error (a
        // dropped connection through the proxy): the same remedy.
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR || data.details === Hls.ErrorDetails.INTERNAL_EXCEPTION) {
          const now = Date.now();
          inPlace = inPlace.filter((t) => now - t < 60000);
          if (inPlace.length < 3) {
            inPlace.push(now);
            const wait = 1000 * 2 ** (inPlace.length - 1);
            this.log(`↻ ${data.details}${data.response?.code ? ` (HTTP ${data.response.code})` : ''}${data.error?.message ? ` (${data.error.message.slice(0, 80)})` : ''}: picking up again in place in ${wait / 1000}s (${this.bufferedAhead().toFixed(1)}s buffered)`);
            setTimeout(() => { if (token === this.token && this.hls === hls) hls.startLoad(-1); }, wait);
            return;
          }
        }
        this.recover(token, `${data.details}${data.error?.message ? ` (${data.error.message.slice(0, 80)})` : ''}`);
      });
      hls.loadSource(url);
      hls.attachMedia(this.video);
    });
  }

  // Reloads what is playing with one engine, from `at` seconds (e.g. the MKV remuxer, which can convert audio the
  // built-in player cannot decode). Resolves true if that engine took it.
  async switchEngine(engine, at = 0, { forceTranscode = false } = {}) {
    if (!this.sources) return false;
    this.log(`↻ switching to ${ENGINE_NAMES[engine] || engine} at ${Math.round(at)} s${forceTranscode ? ' (converting audio)' : ''}`);
    return this.load(this.sources, { startAt: at, keepReport: true, engine, forceTranscode, live: this.live });
  }

  // Remuxes MKV to fragmented MP4 in the browser (js/mkv), for Safari and anything else
  // that can't open Matroska itself.
  async mkv(url, token) {
    const { MkvPlayer } = await import('./mkv/player.js');
    if (token !== this.token) throw new Error('cancelled');
    const p = new MkvPlayer(this.video, url, {
      onWarn: (m) => { this.log(`⚠ ${m}`); this.onWarn(m); },
      onNote: (m) => { this.log(`ℹ ${m}`); this.onNote(m); },
      onProgress: (m) => this.progress(token, m),
      onLog: (m) => this.log(m),
      onFatal: (err) => this.recover(token, `MKV: ${err.message}`),
      startAt: this.resumeAt || 0,
      forceTranscode: !!this.sticky?.force,
      ahead: bufferLevel.ahead,
      preroll: bufferLevel.preroll,
    });
    this.mkvp = p;
    await p.start();
  }

  native(url) {
    return new Promise((resolve, reject) => {
      const v = this.video;
      const ok = () => {
        cleanup();
        if (this.resumeAt > 0 && this.resumeAt < v.duration - 5) v.currentTime = this.resumeAt; // before the first frame shows
        resolve();
      };
      // MediaError codes: 2 network, 3 decode, 4 source not supported; Safari adds a message.
      const bad = () => {
        cleanup();
        const e = v.error;
        reject(new Error(`native playback failed${e ? ` (${['', 'aborted', 'network error', 'decode error', 'format not supported'][e.code] || `code ${e.code}`}${e.message ? `: ${e.message}` : ''})` : ''}`));
      };
      const cleanup = () => {
        v.removeEventListener('loadedmetadata', ok);
        v.removeEventListener('error', bad);
        clearTimeout(t);
        if (this._cleanup === cleanup) this._cleanup = null;
      };
      this._cleanup = cleanup;
      const t = setTimeout(bad, 15000);
      v.addEventListener('loadedmetadata', ok);
      v.addEventListener('error', bad);
      v.src = url;
    });
  }

  mpegts(url, token) {
    return new Promise((resolve, reject) => {
      if (!window.mpegts || !mpegts.getFeatureList().mseLivePlayback) return reject(new Error('mpegts.js unsupported'));
      const type = /\.flv(\?|$)/i.test(url) ? 'flv' : 'mpegts';
      const p = mpegts.createPlayer({ type, isLive: true, url }, {
        enableWorker: mpegtsWorker,
        isLive: true,
        lazyLoad: false,
        // Disable mpegts.js's 1–5 MB IOController stash dam so bytes flow straight to MSE
        // instead of starving the video buffer between bursts.
        enableStashBuffer: false,
        liveBufferLatencyChasing: false,
        autoCleanupSourceBuffer: true,
        autoCleanupMaxBackwardDuration: 30,
        autoCleanupMinBackwardDuration: 15,
        fixAudioTimestampGap: true,
        reuseRedirectedURL: true,
      });
      this.ts = p;
      const v = this.video;
      const onWaitingRebuffer = () => {
        if (token === this.token && this.live && this.lastEngine === 'mpegts'
          && !this._rebuffering && !v.paused && this.bufferedAhead() < 0.6
          && Date.now() - (this._lastRebufferAt || 0) >= 8000) {
          this.holdLiveBuffer(token);
        }
      };
      this._rebufferCleanup?.();
      v.addEventListener('waiting', onWaitingRebuffer);
      this._rebufferCleanup = () => v.removeEventListener('waiting', onWaitingRebuffer);
      p.on(mpegts.Events.MEDIA_INFO, (info) => {
        if (token !== this.token || !info) return;
        this.mediaInfo = {
          container: 'MPEG-TS',
          videoCodec: info.videoCodec || '',
          audioCodec: info.audioCodec || '',
          fps: Number(info.fps) || 0,
          width: info.width || 0,
          height: info.height || 0,
        };
      });
      p.on(mpegts.Events.STATISTICS_INFO, (s) => {
        if (s.speed) this.health.speed(s.speed * 1024);
        if (v.paused && s.speed) this.progress(token, 'Receiving', `${Math.round(s.speed)} KB/s`, this.bufferedAhead() / 3);
      });
      let started = false;
      let settled = false;
      let poll = null;
      const cleanup = () => {
        v.removeEventListener('loadedmetadata', ok);
        clearTimeout(t);
        if (poll) { clearInterval(poll); poll = null; }
        if (this._cleanup === cleanup) this._cleanup = null;
      };
      this._cleanup = cleanup;
      const done = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const ok = () => {
        if (started) return;
        started = true;
        clearTimeout(t);
        v.removeEventListener('loadedmetadata', ok);
        const target = bufferLevel.tsPreroll || 0;
        const maxWait = Math.min(10000, target * 2500);
        if (!target || this.bufferedAhead() >= target) { done(); return; }
        const waitStart = Date.now();
        poll = setInterval(() => {
          if (token !== this.token || this.ts !== p) { done(); return; }
          if (this.bufferedAhead() >= target || Date.now() - waitStart >= maxWait) done();
        }, 150);
      };
      const t = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        this._rebufferCleanup?.();
        this._rebufferCleanup = null;
        reject(new Error('mpegts timeout'));
      }, 15000);
      p.on(mpegts.Events.ERROR, (type, detail, info) => {
        if (started && settled) return this.recover(token, `${type}: ${detail}`);
        if (settled) return;
        settled = true;
        cleanup();
        this._rebufferCleanup?.();
        this._rebufferCleanup = null;
        const extra = info?.code > 0 ? ` (HTTP ${info.code})` : info?.msg ? ` (${info.msg})` : '';
        reject(new Error(`${type}: ${detail}${extra}`));
      });
      v.addEventListener('loadedmetadata', ok);
      p.attachMediaElement(v);
      p.load();
    });
  }
}

const IOS = typeof navigator !== 'undefined' && (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
function canContainer(path) {
  const v = document.createElement('video');
  return path.endsWith('.mkv') ? !!(v.canPlayType('video/x-matroska') || v.canPlayType('video/webm')) && !IOS : false;
}

// True when no engine in this browser can even try the file (e.g. MKV in Safari).
export function unsupportedFormat(url) {
  return orderEngines(url).length === 0;
}

// What worked last per provider (host of the stream address), for live channels: 'proxy|hls|hlsjs' and the like.
const PREF_KEY = 'tuner.streamPref';
export function reorderReconnectSources(list, { live = false, lastEngine = null, reconnects = 0, winnerSource = null } = {}) {
  if (live && lastEngine === 'mpegts' && reconnects >= 2 && list.some((x) => formatOf(x.hint || x.src) === 'hls')) {
    const hls = list.filter((x) => formatOf(x.hint || x.src) === 'hls');
    const rest = list.filter((x) => formatOf(x.hint || x.src) !== 'hls');
    return { list: [...hls, ...rest], switchedToHls: true };
  }
  if (winnerSource) {
    return { list: [winnerSource, ...list.filter((x) => x !== winnerSource)], switchedToHls: false };
  }
  return { list, switchedToHls: false };
}

const formatOf = (u) => {
  const path = String(u || '').split('?')[0].toLowerCase();
  if (/\.m3u8?$/.test(path) || String(u).includes('m3u8')) return 'hls';
  return path.match(/\.(\w{2,4})$/)?.[1] || 'plain'; // ts, mkv, mp4…
};
const planShape = ({ source, engine }) => `${source.label ? 'proxy' : 'direct'}|${formatOf(source.hint || source.src)}|${engine}`;
const hostOfUrl = (u) => { try { return new URL(u).host; } catch { return ''; } };
function streamPref(url) {
  try { return JSON.parse(localStorage.getItem(PREF_KEY) || '{}')[hostOfUrl(url)]?.shape || null; } catch { return null; }
}
function rememberStreamPref(url, shape) {
  const host = hostOfUrl(url);
  if (!host) return;
  try {
    const all = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
    if (all[host]?.shape === shape) return;
    all[host] = { shape, at: Date.now() };
    const keep = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, 20); // a handful of providers
    localStorage.setItem(PREF_KEY, JSON.stringify(Object.fromEntries(keep)));
  } catch { /* storage blocked: just no shortcut */ }
}

const ENGINE_NAMES = { hlsjs: 'HLS', mpegts: 'MPEG-TS', native: 'built-in player', mkv: 'MKV remux' };

export function tuningOverlayState(prev, { channelId = null, channelName = '', hasPicture = false, canShow = false, now = Date.now() } = {}) {
  let state = prev ? { ...prev } : { channelId: null, hadPicture: false, waitStartedAt: 0 };
  if (channelId !== state.channelId) {
    state = { channelId, hadPicture: false, waitStartedAt: 0 };
  }
  if (hasPicture) {
    return { state: { ...state, hadPicture: true, waitStartedAt: 0 }, show: false, title: '', detail: '' };
  }
  if (!channelId || !canShow) {
    return { state: { ...state, waitStartedAt: 0 }, show: false, title: '', detail: '' };
  }
  const waitStartedAt = state.waitStartedAt || now;
  const nextState = { ...state, waitStartedAt };
  const elapsedMs = Math.max(0, now - waitStartedAt);
  const secs = Math.floor(elapsedMs / 1000);
  if (!nextState.hadPicture) {
    return {
      state: nextState,
      show: true,
      title: `Tuning to ${channelName}…`,
      detail: secs >= 8 ? `Still connecting · ${secs} s · provider or network may be slow` : '',
    };
  }
  if (elapsedMs < 1000) {
    return { state: nextState, show: false, title: '', detail: '' };
  }
  return {
    state: nextState,
    show: true,
    title: `Buffering ${channelName}…`,
    detail: secs >= 5 ? `Waiting on provider or network · ${secs} s` : '',
  };
}

export function computeFrameStats(prev, curr) {
  const total = Math.max(0, Number(curr?.total) || 0);
  const dropped = Math.max(0, Number(curr?.dropped) || 0);
  const dropPct = total > 0 ? (dropped / total) * 100 : 0;
  if (prev && curr && curr.at > prev.at && curr.total >= prev.total && curr.dropped >= prev.dropped) {
    const dt = (curr.at - prev.at) / 1000;
    const dTotal = curr.total - prev.total;
    const dDropped = curr.dropped - prev.dropped;
    const fps = dt >= 0.25 && dTotal > 0 ? dTotal / dt : null;
    const recentDropPct = dTotal > 0 ? (dDropped / dTotal) * 100 : 0;
    return { fps, total, dropped, dropPct, recentTotal: dTotal, recentDropped: dDropped, recentDropPct };
  }
  return { fps: null, total, dropped, dropPct, recentTotal: 0, recentDropped: 0, recentDropPct: 0 };
}

// Playback health for the log: every stall with its length and the buffer it ran down from,
// and every 30 s the buffer, resolution, fps, download speed vs bitrate, and dropped frames.
class Health {
  constructor(video, log, onSlow, onStall = () => {}) {
    this.video = video;
    this.log = log;
    this.onSlow = onSlow;
    this.onStall = onStall;
    this.onWaiting = () => {
      if (this.stallStart) return;
      this.stallStart = performance.now();
      this.stalls++;
    };
    this.onPlaying = () => {
      if (!this.stallStart) return;
      const secs = (performance.now() - this.stallStart) / 1000;
      this.stallStart = 0;
      this.stallTime += secs;
      if (secs >= 0.3) this.log(`⏸ buffering ${secs.toFixed(1)}s (stall #${this.stalls}${this.rateText()})`);
      if (secs >= 2) this.onStall(secs);
      // Three stalls adding up to 8 s: the connection isn't keeping up, so say so once.
      if (!this.slowSaid && this.stalls >= 3 && this.stallTime >= 8) { this.slowSaid = true; this.onSlow(); }
    };
  }

  start(engine, player) {
    this.stop();
    Object.assign(this, {
      engine, player, stalls: 0, stallTime: 0, slowSaid: false, stallStart: 0,
      bytes: 0, loadMs: 0, media: 0, lastSpeed: 0, bufMark: null, notes: new Map(),
      began: performance.now(), framePrev: null, frameCurr: null, reportFrameMark: null, lastDropWarnAt: 0,
      timer: 0, sampleTimer: 0,
    });
    this.sampleFrames();
    this.reportFrameMark = this.readQuality();
    this.video.addEventListener('waiting', this.onWaiting);
    this.video.addEventListener('playing', this.onPlaying);
    this.sampleTimer = setInterval(() => this.sampleFrames(), 2000);
    this.timer = setInterval(() => this.report(), 30000);
  }

  stop() {
    if (this.sampleTimer) { clearInterval(this.sampleTimer); this.sampleTimer = 0; }
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = 0;
    this.video.removeEventListener('waiting', this.onWaiting);
    this.video.removeEventListener('playing', this.onPlaying);
  }

  readQuality() {
    const q = this.video.getVideoPlaybackQuality?.();
    return q ? { total: q.totalVideoFrames || 0, dropped: q.droppedVideoFrames || 0, at: performance.now() } : null;
  }

  sampleFrames() {
    if (this.video.paused || (typeof document !== 'undefined' && document.hidden)) return;
    const q = this.readQuality();
    if (!q) return;
    if (!this.frameCurr || q.total < this.frameCurr.total) {
      this.framePrev = q;
      this.frameCurr = q;
      return;
    }
    if (q.at - this.frameCurr.at >= 1500) {
      this.framePrev = this.frameCurr;
      this.frameCurr = q;
    }
  }

  metrics() {
    const nowQ = this.readQuality() || this.frameCurr;
    const f = nowQ && this.framePrev && nowQ.at - this.framePrev.at < 250
      ? computeFrameStats(this.framePrev, this.frameCurr)
      : computeFrameStats(this.framePrev, nowQ);
    const speedBps = this.loadMs && this.bytes ? (this.bytes * 8) / (this.loadMs / 1000) : (this.lastSpeed ? this.lastSpeed * 8 : 0);
    return { ...f, buffer: this.player ? this.player.bufferedAhead() : 0, speedBps, stalls: this.stalls || 0 };
  }

  // A downloaded segment: bytes, milliseconds it took, seconds of media it holds.
  fragment(bytes, ms, mediaSecs) {
    this.bytes += bytes;
    this.loadMs += ms;
    this.media += mediaSecs || 0;
  }

  speed(bytesPerSec) { this.lastSpeed = bytesPerSec; }

  // Non-fatal engine trouble: logged once per kind per report period, with a count.
  note(what) { this.notes.set(what, (this.notes.get(what) || 0) + 1); }

  rateText() {
    if (this.loadMs && this.media && this.bytes) {
      const speed = (this.bytes * 8) / (this.loadMs / 1000);
      const bitrate = (this.bytes * 8) / this.media;
      return ` · download ${mbps(speed)} for a ${mbps(bitrate)} stream (${(speed / bitrate).toFixed(1)}× real time)`;
    }
    if (this.lastSpeed) return ` · download ${mbps(this.lastSpeed * 8)}`;
    // The built-in player hides its downloads, so measure how fast the buffered end moves:
    // below 1× real time, the connection can't keep up with the file's bitrate.
    const v = this.video, b = v.buffered;
    let end = 0;
    for (let i = 0; i < b.length; i++) if (b.start(i) <= v.currentTime + 1 && b.end(i) > end) end = b.end(i);
    const now = performance.now(), prev = this.bufMark;
    this.bufMark = { end, at: now };
    if (!prev || end < prev.end || now - prev.at < 2000) return '';
    return ` · downloading at ${((end - prev.end) / ((now - prev.at) / 1000)).toFixed(1)}× real time`;
  }

  report() {
    const v = this.video;
    const q = this.readQuality();
    const win = computeFrameStats(this.reportFrameMark, q);
    this.reportFrameMark = q;
    const m = this.metrics();
    const fps = win.fps ?? m.fps;
    const fpsText = fps ? ` @ ${fps.toFixed(1)} fps` : '';
    const dropped = q && q.total ? ` · dropped frames ${q.dropped}/${q.total} (${((q.dropped / q.total) * 100).toFixed(1)}%)` : '';
    const mins = (performance.now() - this.began) / 60000;
    this.log(`ℹ ${ENGINE_NAMES[this.engine]} · ${v.videoWidth}×${v.videoHeight}${fpsText} · buffer ${this.player.bufferedAhead().toFixed(1)}s · ${this.stalls} stall(s), ${this.stallTime.toFixed(1)}s in ${mins.toFixed(1)} min${this.rateText()}${dropped}`);
    if (win.recentTotal >= 60 && win.recentDropPct >= 5 && performance.now() - this.lastDropWarnAt >= 60000) {
      this.lastDropWarnAt = performance.now();
      this.log(`⚠ dropping frames: ${win.recentDropped}/${win.recentTotal} (${win.recentDropPct.toFixed(1)}%)${fps ? ` · ${fps.toFixed(1)} fps` : ''} · ${v.videoWidth}×${v.videoHeight}`);
    }
    for (const [what, n] of this.notes) this.log(`  ${what}${n > 1 ? ` ×${n}` : ''}`);
    this.notes.clear();
    this.bytes = 0; this.loadMs = 0; this.media = 0; // speeds per period
  }
}

const mbps = (bps) => `${(bps / 1e6).toFixed(1)} Mbit/s`;
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;

function withTimeout(promise, ms, message) {
  let t;
  return Promise.race([promise, new Promise((_, reject) => { t = setTimeout(() => reject(new Error(message)), ms); })])
    .finally(() => clearTimeout(t));
}

function orderEngines(url) {
  const path = url.split('?')[0].toLowerCase();
  // Don't fall back to MSE during AirPlay: it can appear to work while sending audio only.
  if (airPlay) return ['native'];
  const canNativeHls = document.createElement('video').canPlayType('application/vnd.apple.mpegurl');
  if (path.endsWith('.m3u8') || path.endsWith('.m3u') || url.includes('m3u8')) {
    const hlsjs = !!(window.Hls && Hls.isSupported());
    // hls.js first wherever it runs (its buffering is tuned for slow proxied segments);
    // Safari's own player is the fallback, or first if chosen in Sources → Display. On iPhone
    // and iPad it's first by default: only it can be sent to an Apple TV over AirPlay.
    const apple = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (canNativeHls && (hlsPreference === 'native' || !hlsjs || (apple && hlsPreference === 'auto'))) return ['native', 'hlsjs'];
    return ['hlsjs', 'native', 'mpegts'];
  }
  if (path.endsWith('.ts') || path.endsWith('.flv')) return ['mpegts', 'native'];
  // MKV/AVI only when the browser says it might cope (Chrome often can; Safari never does):
  // a doomed attempt would still cost a connection against the account.
  const mse = !!(window.ManagedMediaSource || window.MediaSource);
  if (path.endsWith('.mkv')) return canContainer(path) ? ['native', ...(mse ? ['mkv'] : [])] : mse ? ['mkv'] : [];
  if (path.endsWith('.avi')) return canContainer(path) ? ['native'] : [];
  if (/\.(mp4|webm|mov|m4v|ogv)$/.test(path)) return ['native'];
  // Extension-less IPTV URLs (e.g. Xtream /user/pass/123) are usually raw MPEG-TS.
  return ['mpegts', 'hlsjs'];
}
