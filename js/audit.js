// Consistent playback & playlist auditing across playlists.
//
// Classifies every load error, tune failure, mid-stream drop, and silent-audio problem
// into one of four fault owners — provider, proxy, player, or network — and keeps a
// lightweight local ledger per playlist (with credentials stripped) so you can tell
// whether trouble comes from a specific playlist/provider, the proxy, or the player.

export const FAULT_LABELS = {
  provider: 'Provider / Playlist',
  proxy: 'Proxy',
  player: 'Player / Browser',
  network: 'Network',
  unknown: 'Unclassified',
};

const STORAGE_KEY = 'tuner.audit.v1';
const MAX_PLAYLISTS = 40;
const MAX_RECENT_PER_PLAYLIST = 12;
const MAX_GLOBAL_RECENT = 40;

const REFUSAL_RE = /^(401|403|406|451|456|458)$/;
const MISSING_RE = /^(404|410)$/;
const SERVER_ERR_RE = /^5\d\d$/;

// Strips passwords, tokens, and stream login paths before storing or displaying audit data.
export function redactAuditText(s) {
  return String(s ?? '')
    .replace(/https?:\/\/[^\s)'"”]+/g, (u) => {
      try {
        const x = new URL(u);
        const ext = x.pathname.match(/\.(\w{2,5})$/)?.[1];
        return `<${x.host}${ext ? ` .${ext}` : ''}>`;
      } catch {
        return '<url>';
      }
    })
    .replace(/\b(token|password|pass|key|apikey|api_key)=[^&\s]+/gi, '$1=…')
    .slice(0, 300);
}

// Canonical, credential-free key for a playlist source ({ url, name }).
export function playlistAuditKey(source) {
  const url = typeof source === 'string' ? source : source?.url || '';
  const name = typeof source === 'string' ? '' : source?.name || '';
  if (url) {
    try {
      const u = new URL(url, 'http://localhost');
      const user = u.searchParams.get('username') || '';
      const kept = new URLSearchParams();
      for (const [k, v] of u.searchParams) {
        if (/^(password|pass|token|key|apikey|api_key)$/i.test(k)) continue;
        kept.set(k, v);
      }
      // Collapse /get.php?username=x&type=m3u and type=m3u_plus under the same host+user key
      // when it's an Xtream-style playlist, so stats stay grouped with that account.
      if (user && /\/(get|player_api)\.php$/i.test(u.pathname)) {
        return `xt:${u.host.toLowerCase()}|${user}`;
      }
      const q = kept.toString();
      return `url:${u.origin.toLowerCase()}${u.pathname}${q ? `?${q}` : ''}`;
    } catch { /* fall through */ }
  }
  return `name:${(name || 'Unknown playlist').trim().toLowerCase()}`;
}

export function playlistHost(source) {
  const url = typeof source === 'string' ? source : source?.url || '';
  if (!url) return '';
  try { return new URL(url, 'http://localhost').host; } catch { return ''; }
}

// Classifies a playback failure or drop using structured probes, the player attempt log,
// and optional Xtream account info. Returns { fault, code, summary }.
export function classifyPlayback({ report = [], probes = [], error = '', refused = false, refusal = null, account = null, dropped = false } = {}) {
  const text = [...(Array.isArray(report) ? report : []), error].filter(Boolean).join('\n');
  const list = Array.isArray(probes) ? probes.filter(Boolean) : [];

  // 1. Account check after refusal gives the most specific provider diagnosis.
  if (account) {
    if (account.status && !/^active$/i.test(account.status)) {
      return {
        fault: 'provider',
        code: 'account-inactive',
        summary: `Provider account is “${account.status}”.`,
      };
    }
    if (account.max != null && account.active != null && account.active >= account.max) {
      return {
        fault: 'provider',
        code: 'account-limit',
        summary: `Provider connection limit reached (${account.active} of ${account.max} in use).`,
      };
    }
  }

  // 2. Explicit proxy errors (Cloudflare Workers socket/IP/port limits or proxy unable to reach host).
  const proxyProbe = list.find((p) => p.proxyError);
  const proxyErr = proxyProbe?.proxyError || text.match(/proxy error “([^”]+)”/)?.[1] || '';
  if (proxyErr === 'socket-failed') {
    return {
      fault: 'proxy',
      code: 'proxy-socket-failed',
      summary: 'Cloudflare couldn’t open a direct connection to this provider’s stream server. Run server.js at home and use it as the proxy (see README: Home proxy).',
    };
  }
  if (proxyErr === 'ip-unsupported' || /error code: 1003/.test(text)) {
    return {
      fault: 'proxy',
      code: 'proxy-ip-unsupported',
      summary: 'This provider sends streams from a bare IP address, which Cloudflare can’t connect to. Run server.js at home and use it as the proxy (see README: Home proxy).',
    };
  }
  if (proxyErr === 'port-unsupported') {
    return {
      fault: 'proxy',
      code: 'proxy-port-unsupported',
      summary: 'The stream server uses a port Cloudflare can’t connect to. Use server.js at home as the proxy for this provider.',
    };
  }
  if (proxyErr === 'origin-not-allowed') {
    return {
      fault: 'proxy',
      code: 'proxy-origin-blocked',
      summary: 'The proxy rejected this app’s origin (ALLOWED_ORIGINS).',
    };
  }
  if (proxyErr === 'upstream-unreachable') {
    return {
      fault: 'provider',
      code: 'upstream-unreachable',
      summary: 'The proxy couldn’t reach the provider’s stream server (offline, DNS failure, or connection refused).',
    };
  }

  // 3. Browser/player format or codec incompatibility (clearly a player/browser limit, not a dead link).
  const mkvErr = text.match(/✗ mkv[^\n]*?: ([^\n]+)/);
  if (mkvErr && !/HTTP \d/.test(mkvErr[1])) {
    return {
      fault: 'player',
      code: 'mkv-remux-error',
      summary: `Couldn’t play this MKV in the browser: ${mkvErr[1]}. Use one of the player apps below.`,
    };
  }
  const probeProblem = list.flatMap((p) => p.content?.problems || [])[0] || text.match(/⚠ ([^\n·]+)/)?.[1]?.trim() || '';
  if (/Matroska \(MKV\)[^\n]*⚠ this browser can’t play MKV/.test(text) || /✗ unsupported format/.test(text)) {
    return {
      fault: 'player',
      code: 'unsupported-container',
      summary: 'This movie is an MKV file, which this browser can’t play. Use one of the player apps below instead.',
    };
  }
  if (probeProblem) {
    return {
      fault: 'player',
      code: 'unsupported-codec',
      summary: `Stream found, but ${probeProblem}`,
    };
  }

  // 4. Provider HTTP refusals (401/403/406/451/456/458).
  const statusOf = (p) => String(p.upstream || p.status || '');
  const refusedProbe = list.find((p) => REFUSAL_RE.test(statusOf(p)));
  const refusedCode = refusal?.status || (refusedProbe ? statusOf(refusedProbe) : '') || text.match(/(?:provider answered|HTTP) (401|403|406|451|456|458)\b/)?.[1] || '';
  if (refused || refusedCode) {
    return {
      fault: 'provider',
      code: `http-${refusedCode || 'refused'}`,
      summary: `The provider answered HTTP ${refusedCode || 'refusal'} for this stream.`,
    };
  }

  // 5. Missing stream (404/410) or upstream server error (5xx).
  const missingProbe = list.find((p) => MISSING_RE.test(statusOf(p)));
  const missingCode = (missingProbe ? statusOf(missingProbe) : '') || text.match(/(?:provider answered|HTTP) (404|410)\b/)?.[1] || '';
  if (missingCode) {
    return {
      fault: 'provider',
      code: `http-${missingCode}`,
      summary: `The provider answered HTTP ${missingCode} — this channel link is missing or no longer on the server.`,
    };
  }

  const serverProbe = list.find((p) => SERVER_ERR_RE.test(statusOf(p)) && !p.proxyError);
  const serverCode = (serverProbe ? statusOf(serverProbe) : '') || text.match(/(?:provider answered|HTTP) (5\d\d)\b/)?.[1] || '';
  if (serverCode) {
    return {
      fault: 'provider',
      code: `http-${serverCode}`,
      summary: `The provider’s server answered HTTP ${serverCode}. The stream server appears down or overloaded.`,
    };
  }

  // 6. Provider returned HTML/JSON/plain text or 0 bytes on a 200 OK instead of media.
  const nonVideoProbe = list.find((p) => p.content && /^(HTML page|JSON|text) \(not video\)/.test(p.content.kind));
  const pageMsg = nonVideoProbe?.content?.message || text.match(/(?:HTML page|JSON|text) \(not video\) · “([^”]+)”/)?.[1] || '';
  if (nonVideoProbe || pageMsg) {
    return {
      fault: 'provider',
      code: 'non-video-response',
      summary: pageMsg
        ? `The provider sent a message instead of video: “${pageMsg.slice(0, 100)}”`
        : 'The provider returned a web page or text instead of video.',
    };
  }

  const emptyOkProbe = list.find((p) => !p.error && p.status >= 200 && p.status < 300 && p.content?.kind === 'empty');
  if (emptyOkProbe) {
    return {
      fault: 'provider',
      code: 'empty-stream',
      summary: `The stream connected (HTTP ${emptyOkProbe.status}) but sent no video data. The channel may be offline.`,
    };
  }

  // 7. Stream is reachable and valid media, yet the player still failed to play it → player/browser issue.
  const healthyProbe = list.find((p) => !p.error && p.status >= 200 && p.status < 300
    && p.content && /^(MPEG-TS|HLS (?:master )?playlist|MP4|Matroska \(MKV\)|WebM|FLV)$/.test(p.content.kind));
  const healthyText = healthyProbe
    ? `${healthyProbe.content.kind}${healthyProbe.content.streams?.length ? ` [${healthyProbe.content.streams.join(', ')}]` : ''}`
    : text.match(/· (MPEG-TS \[[^\]]+\]|HLS (?:master )?playlist)/)?.[1] || '';
  if (healthyText && !dropped) {
    return {
      fault: 'player',
      code: 'player-start-failed',
      summary: `The stream is reachable (${healthyText}), so the playlist link works—but the player couldn’t start it. Check Settings → Playback → Advanced.`,
    };
  }

  // 8. Mid-stream drops after retries.
  if (dropped) {
    if (/MEDIA_ERROR|decode error/i.test(text)) {
      return {
        fault: 'player',
        code: 'midstream-decode-error',
        summary: 'Playback stopped due to a media decode error in the player.',
      };
    }
    if (healthyText) {
      return {
        fault: 'network',
        code: 'midstream-stall',
        summary: 'The stream kept stalling or dropping even though the server still answers. The provider or connection may be overloaded.',
      };
    }
    return {
      fault: 'network',
      code: 'midstream-drop',
      summary: 'The stream keeps dropping. The provider or connection may be overloaded; try again later or another channel.',
    };
  }

  // 9. Network / timeout / CORS / blocked.
  if (/no data within/.test(text) || list.some((p) => /no data within/.test(p.error || ''))) {
    return {
      fault: 'provider',
      code: 'stream-timeout',
      summary: 'The stream connected or timed out with no data. The channel may be offline.',
    };
  }
  if (/request blocked or failed/.test(text) || list.some((p) => /request blocked or failed/.test(p.error || ''))) {
    return {
      fault: 'network',
      code: 'blocked-or-cors',
      summary: 'The browser couldn’t reach the stream (CORS, mixed content, or network). A proxy may be needed (Settings → Playback → Advanced).',
    };
  }
  if (/no response within|no video within|timeout/i.test(text)) {
    return {
      fault: 'network',
      code: 'timeout',
      summary: 'The stream timed out before starting. The provider or connection may be slow or offline.',
    };
  }
  if (/decode error|format not supported|hls\.js unsupported|mpegts\.js unsupported|no picture after/i.test(text)) {
    return {
      fault: 'player',
      code: 'player-decode-error',
      summary: 'The player couldn’t decode this stream. Check Settings → Playback → Advanced for details.',
    };
  }

  return {
    fault: 'unknown',
    code: 'stream-failed',
    summary: 'Stream failed to load. See Settings → Playback → Advanced for details.',
  };
}

// Classifies a playlist download/login error into { fault, code, message }.
export function classifyPlaylistLoad(err) {
  const message = String(err?.message || err || 'Unknown playlist error');
  const status = Number(err?.status) || Number(message.match(/\bHTTP (\d{3})\b/)?.[1]) || 0;
  if (/offline/i.test(message)) return { fault: 'network', code: 'offline', message };
  if (/refused the login|authentication error|credentials|username|password/i.test(message) || status === 401 || status === 403) {
    return { fault: 'provider', code: status ? `playlist-http-${status}` : 'playlist-auth', message };
  }
  if (status === 404 || status === 410 || /not found/i.test(message)) {
    return { fault: 'provider', code: `playlist-http-${status || 404}`, message };
  }
  if (status >= 500 && status < 600) {
    if (/proxy|cloudflare/i.test(message)) return { fault: 'proxy', code: `proxy-http-${status}`, message };
    return { fault: 'provider', code: `playlist-http-${status}`, message };
  }
  if (/sent JSON|empty|web page|HTML|no channels|not an M3U|not a playlist|no player_api/i.test(message)) {
    return { fault: 'provider', code: 'playlist-invalid', message };
  }
  if (/proxy/i.test(message) && /reach|blocked|origin|socket/i.test(message)) {
    return { fault: 'proxy', code: 'proxy-error', message };
  }
  if (err?.blocked || /CORS|mixed content|interrupted|timed out|timeout|network/i.test(message)) {
    return { fault: 'network', code: 'playlist-network', message };
  }
  return { fault: 'provider', code: 'playlist-load-failed', message };
}

// Classifies an individual StreamPlayer log line (✗ / ⚠ / ↻ / ⏸) for consistent /logs telemetry.
export function classifyProblemLine(line) {
  const s = String(line || '');
  if (/proxy error “(?:socket-failed|ip-unsupported|port-unsupported|origin-not-allowed)”/.test(s)) {
    return { fault: 'proxy', code: 'proxy-error' };
  }
  if (/HTTP (401|403|406|451|456|458)\b/.test(s)) return { fault: 'provider', code: `http-${RegExp.$1}` };
  if (/HTTP (404|410)\b/.test(s)) return { fault: 'provider', code: `http-${RegExp.$1}` };
  if (/HTTP (5\d\d)\b/.test(s)) return { fault: 'provider', code: `http-${RegExp.$1}` };
  if (/manifestParsingError|HTML page|JSON \(not video\)/.test(s)) return { fault: 'provider', code: 'invalid-media' };
  if (/unsupported format|can’t decode|can’t play|decode error|format not supported|MKV:|no picture after/i.test(s)) {
    return { fault: 'player', code: 'player-decode' };
  }
  if (/^⏸ buffering|stream stalled|LoadTimeOut|timeout|no response within|no data within|no video within/i.test(s)) {
    return { fault: 'network', code: 'stall-or-timeout' };
  }
  return { fault: 'unknown', code: 'problem' };
}

function emptyEntry(key, name, host) {
  return {
    key,
    name: name || host || 'Playlist',
    host: host || '',
    updatedAt: Date.now(),
    loads: { ok: 0, fail: 0, lastAt: 0, lastError: '', lastFault: '', lastCode: '', channels: 0 },
    plays: { ok: 0, fail: 0, drops: 0, stalls: 0, silent: 0, totalStartMs: 0, startCount: 0 },
    faults: { provider: 0, proxy: 0, player: 0, network: 0, unknown: 0 },
    recent: [],
  };
}

export function createAuditStore(storage = defaultStorage()) {
  let data = loadData(storage);
  const listeners = new Set();

  function emit() {
    for (const fn of listeners) {
      try { fn(); } catch { /* ignore listener errors */ }
    }
  }

  function save() {
    // Keep only the most recently touched playlists so storage stays tiny.
    const keys = Object.keys(data.playlists);
    if (keys.length > MAX_PLAYLISTS) {
      keys.sort((a, b) => (data.playlists[b].updatedAt || 0) - (data.playlists[a].updatedAt || 0));
      for (const k of keys.slice(MAX_PLAYLISTS)) delete data.playlists[k];
    }
    if (storage) {
      try { storage.setItem(STORAGE_KEY, JSON.stringify(data)); } catch { /* quota or blocked */ }
    }
    emit();
  }

  function touch(source) {
    const key = playlistAuditKey(source);
    const name = typeof source === 'object' ? (source?.name || '') : '';
    const host = playlistHost(source);
    let entry = data.playlists[key];
    if (!entry) {
      entry = emptyEntry(key, name, host);
      data.playlists[key] = entry;
    } else {
      if (name) entry.name = name;
      if (host) entry.host = host;
    }
    entry.updatedAt = Date.now();
    return entry;
  }

  function pushRecent(entry, item) {
    entry.recent.unshift(item);
    if (entry.recent.length > MAX_RECENT_PER_PLAYLIST) entry.recent.length = MAX_RECENT_PER_PLAYLIST;
    data.recent.unshift({ ...item, playlist: entry.name, playlistKey: entry.key });
    if (data.recent.length > MAX_GLOBAL_RECENT) data.recent.length = MAX_GLOBAL_RECENT;
  }

  function bumpFault(entry, fault) {
    const f = FAULT_LABELS[fault] ? fault : 'unknown';
    entry.faults[f] = (entry.faults[f] || 0) + 1;
    return f;
  }

  return {
    recordLoad(source, { ok = true, channels = 0, error = '', fault = '', code = '' } = {}) {
      const entry = touch(source);
      entry.loads.lastAt = Date.now();
      if (ok) {
        entry.loads.ok++;
        entry.loads.channels = Number(channels) || 0;
        entry.loads.lastError = '';
        entry.loads.lastFault = '';
        entry.loads.lastCode = '';
      } else {
        entry.loads.fail++;
        const f = bumpFault(entry, fault || 'provider');
        const cleanErr = redactAuditText(error || 'Playlist failed to load');
        entry.loads.lastError = cleanErr;
        entry.loads.lastFault = f;
        entry.loads.lastCode = code || 'playlist-load-failed';
        pushRecent(entry, {
          t: Date.now(),
          kind: 'load',
          channel: '',
          fault: f,
          code: entry.loads.lastCode,
          summary: cleanErr,
          engine: '',
          via: '',
        });
      }
      save();
      return entry;
    },

    recordPlay(source, { channel = '', ok = false, durationMs = 0, engine = '', via = '', fault = '', code = '', summary = '', dropped = false } = {}) {
      const entry = touch(source);
      if (ok) {
        entry.plays.ok++;
        if (durationMs > 0 && Number.isFinite(durationMs)) {
          entry.plays.totalStartMs += Math.round(durationMs);
          entry.plays.startCount++;
        }
      } else {
        if (dropped) entry.plays.drops++;
        else entry.plays.fail++;
        const f = bumpFault(entry, fault || 'unknown');
        pushRecent(entry, {
          t: Date.now(),
          kind: dropped ? 'drop' : 'play',
          channel: String(channel || '').slice(0, 120),
          fault: f,
          code: code || (dropped ? 'midstream-drop' : 'stream-failed'),
          summary: redactAuditText(summary || 'Stream failed'),
          engine: engine || '',
          via: via || '',
        });
      }
      save();
      return entry;
    },

    // Updates the latest failure entry for a playlist/channel when async info (e.g. Xtream account check)
    // sharpens the diagnosis right after a refusal.
    refineLatestFailure(source, channel, { fault, code, summary }) {
      const key = playlistAuditKey(source);
      const entry = data.playlists[key];
      if (!entry || !entry.recent.length) return;
      const item = entry.recent.find((r) => r.channel === channel && Date.now() - r.t < 20000);
      if (!item) return;
      const nextFault = FAULT_LABELS[fault] ? fault : item.fault;
      if (nextFault !== item.fault) {
        entry.faults[item.fault] = Math.max(0, (entry.faults[item.fault] || 1) - 1);
        entry.faults[nextFault] = (entry.faults[nextFault] || 0) + 1;
        item.fault = nextFault;
      }
      if (code) item.code = code;
      if (summary) item.summary = redactAuditText(summary);
      const g = data.recent.find((r) => r.playlistKey === key && r.t === item.t && r.channel === channel);
      if (g) { g.fault = item.fault; g.code = item.code; g.summary = item.summary; }
      save();
    },

    recordStall(source, { channel = '', seconds = 0, engine = '' } = {}) {
      const entry = touch(source);
      entry.plays.stalls++;
      if (seconds >= 8) {
        pushRecent(entry, {
          t: Date.now(),
          kind: 'stall',
          channel: String(channel || '').slice(0, 120),
          fault: 'network',
          code: 'long-stall',
          summary: `Buffered for ${Number(seconds).toFixed(1)}s`,
          engine: engine || '',
          via: '',
        });
      }
      save();
    },

    recordSilent(source, { channel = '', engine = '', detail = '' } = {}) {
      const entry = touch(source);
      entry.plays.silent++;
      bumpFault(entry, 'player');
      pushRecent(entry, {
        t: Date.now(),
        kind: 'silent',
        channel: String(channel || '').slice(0, 120),
        fault: 'player',
        code: 'silent-audio',
        summary: redactAuditText(detail || 'Video played with no decoded audio'),
        engine: engine || '',
        via: '',
      });
      save();
    },

    getPlaylist(source) {
      return data.playlists[playlistAuditKey(source)] || null;
    },

    list() {
      return Object.values(data.playlists).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    },

    recent(limit = 20) {
      return data.recent.slice(0, limit);
    },

    // Short one-line health summary for a playlist row in Settings → Playlists.
    summarizePlaylist(entry) {
      if (!entry) return null;
      const { loads, plays, faults } = entry;
      const attempts = plays.ok + plays.fail;
      if (loads.lastError && !attempts) {
        return {
          cls: 'bad',
          text: `Last load failed (${FAULT_LABELS[loads.lastFault] || 'Error'}): ${loads.lastError.slice(0, 90)}`,
        };
      }
      const parts = [];
      if (attempts > 0) {
        const pct = Math.round((plays.ok / attempts) * 100);
        parts.push(`${plays.ok}/${attempts} played (${pct}%)`);
      } else if (loads.ok > 0) {
        parts.push(`Loaded ${loads.ok}× · no streams tested yet`);
      }
      if (plays.startCount > 0) {
        parts.push(`avg ${(plays.totalStartMs / plays.startCount / 1000).toFixed(1)}s start`);
      }
      const breakdown = [];
      if (faults.provider) breakdown.push(`${faults.provider} provider`);
      if (faults.proxy) breakdown.push(`${faults.proxy} proxy`);
      if (faults.player) breakdown.push(`${faults.player} player`);
      if (faults.network) breakdown.push(`${faults.network} network`);
      if (plays.drops) breakdown.push(`${plays.drops} drop${plays.drops === 1 ? '' : 's'}`);
      if (plays.stalls) breakdown.push(`${plays.stalls} stall${plays.stalls === 1 ? '' : 's'}`);
      if (breakdown.length) parts.push(breakdown.join(' · '));
      if (loads.lastError) parts.push(`last load failed`);

      const totalIssues = plays.fail + plays.drops + loads.fail + plays.silent;
      let cls = 'dim';
      if (loads.lastError || (attempts >= 2 && plays.ok / attempts < 0.5)) cls = 'bad';
      else if (totalIssues > 0 || plays.stalls >= 3) cls = 'warn';
      else if (plays.ok > 0) cls = 'ok';
      return { cls, text: parts.join(' · ') };
    },

    // Cross-playlist verdict answering "is it the player or the playlists?"
    overallVerdict() {
      const lists = this.list();
      const totals = { provider: 0, proxy: 0, player: 0, network: 0, unknown: 0 };
      let ok = 0, fail = 0, drops = 0, listsWithPlayerIssues = 0, listsWithProviderIssues = 0;
      for (const e of lists) {
        ok += e.plays.ok;
        fail += e.plays.fail;
        drops += e.plays.drops;
        for (const k of Object.keys(totals)) totals[k] += e.faults[k] || 0;
        if (e.faults.player > 0) listsWithPlayerIssues++;
        if (e.faults.provider > 0) listsWithProviderIssues++;
      }
      const totalFaults = totals.provider + totals.proxy + totals.player + totals.network + totals.unknown;
      if (!lists.length || (!ok && !totalFaults)) {
        return {
          tone: 'dim',
          headline: 'No playback or playlist results recorded yet.',
          detail: 'Load a playlist and play a few channels to compare Provider / Playlist vs. Proxy vs. Player reliability.',
          totals,
        };
      }
      if (!totalFaults) {
        return {
          tone: 'ok',
          headline: `All ${ok} play${ok === 1 ? '' : 's'} succeeded with no recorded faults.`,
          detail: `Tracked across ${lists.length} playlist${lists.length === 1 ? '' : 's'}.`,
          totals,
        };
      }
      const ranked = [
        ['provider', totals.provider],
        ['proxy', totals.proxy],
        ['player', totals.player],
        ['network', totals.network],
      ].sort((a, b) => b[1] - a[1]);
      const [topKind, topCount] = ranked[0];
      if (topKind === 'provider' && topCount > totals.player) {
        return {
          tone: 'warn',
          headline: `Mostly playlist / provider issues (${totals.provider} provider vs. ${totals.player} player).`,
          detail: `${listsWithProviderIssues} of ${lists.length} playlist${lists.length === 1 ? '' : 's'} returned refusals, dead links, or invalid responses. The player itself looks healthy.`,
          totals,
        };
      }
      if (topKind === 'player' && topCount > 0) {
        return {
          tone: 'bad',
          headline: `Mostly player / browser compatibility issues (${totals.player} player vs. ${totals.provider} provider).`,
          detail: listsWithPlayerIssues > 1
            ? `Happening across ${listsWithPlayerIssues} playlists — streams are reachable, so check codec support, HLS engine, or an external player.`
            : 'Streams were reachable, but this browser/player struggled to decode or start them.',
          totals,
        };
      }
      if (topKind === 'proxy' && topCount > 0) {
        return {
          tone: 'bad',
          headline: `Mostly proxy issues (${totals.proxy} proxy faults).`,
          detail: 'Streams are being blocked by Cloudflare Worker limits or missing proxy setup. Check Settings → Playback → Advanced.',
          totals,
        };
      }
      if (topKind === 'network' && topCount > 0) {
        return {
          tone: 'warn',
          headline: `Mostly network / stall issues (${totals.network} network faults, ${drops} drop${drops === 1 ? '' : 's'}).`,
          detail: 'Connections are timing out, blocked by CORS, or downloading slower than real time.',
          totals,
        };
      }
      return {
        tone: 'warn',
        headline: `Mixed failures (${ok} played, ${fail} failed, ${drops} dropped).`,
        detail: `Provider ${totals.provider} · Proxy ${totals.proxy} · Player ${totals.player} · Network ${totals.network}.`,
        totals,
      };
    },

    formatReport(ctx = {}) {
      const verdict = this.overallVerdict();
      const lists = this.list();
      const lines = [
        'Tuner Cross-Playlist Audit Report',
        `Generated: ${new Date().toISOString()}`,
        ...(ctx.version ? [`App: v${ctx.version}${ctx.origin ? ` (${ctx.origin})` : ''}`] : []),
        ...(ctx.proxy ? [`Proxy: ${ctx.proxy}`] : []),
        ...(ctx.engine ? [`Player: ${ctx.engine}`] : []),
        ...(ctx.ua ? [`Browser: ${ctx.ua}`] : []),
        '',
        `Verdict: ${verdict.headline}`,
        verdict.detail,
        `Totals: provider=${verdict.totals.provider}, proxy=${verdict.totals.proxy}, player=${verdict.totals.player}, network=${verdict.totals.network}, unknown=${verdict.totals.unknown}`,
        '',
        'Playlists:',
      ];

      if (!lists.length) {
        lines.push('  (none recorded yet)');
      } else {
        for (const e of lists) {
          const avg = e.plays.startCount ? `${(e.plays.totalStartMs / e.plays.startCount / 1000).toFixed(1)}s` : 'n/a';
          lines.push(
            `- ${e.name}${e.host ? ` (${e.host})` : ''}: `
            + `loads ${e.loads.ok} ok / ${e.loads.fail} fail, `
            + `plays ${e.plays.ok} ok / ${e.plays.fail} fail / ${e.plays.drops} drops / ${e.plays.stalls} stalls (avg start ${avg}) | `
            + `faults: provider=${e.faults.provider}, proxy=${e.faults.proxy}, player=${e.faults.player}, network=${e.faults.network}`,
          );
          if (e.loads.lastError) lines.push(`    last load error [${e.loads.lastFault}]: ${e.loads.lastError}`);
        }
      }

      if (data.recent.length) {
        lines.push('', 'Recent errors across playlists (newest first):');
        for (const r of data.recent.slice(0, 20)) {
          const ts = new Date(r.t).toISOString().replace('T', ' ').slice(0, 19) + 'Z';
          const who = r.channel ? `${r.playlist} / ${r.channel}` : r.playlist;
          const meta = [FAULT_LABELS[r.fault] || r.fault, r.code, r.engine, r.via].filter(Boolean).join(', ');
          lines.push(`  ${ts}  [${meta}]  ${who}  — ${r.summary}`);
        }
      }
      return lines.join('\n');
    },

    clear(key = null) {
      if (key) {
        delete data.playlists[key];
        data.recent = data.recent.filter((r) => r.playlistKey !== key);
      } else {
        data = { playlists: {}, recent: [] };
      }
      save();
    },

    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

function defaultStorage() {
  if (typeof window === 'undefined') return null;
  try { return window.localStorage || null; } catch { return null; }
}

function loadData(storage) {
  if (!storage) return { playlists: {}, recent: [] };
  try {
    const raw = JSON.parse(storage.getItem(STORAGE_KEY) || 'null');
    if (raw && typeof raw === 'object' && raw.playlists && Array.isArray(raw.recent)) return raw;
  } catch { /* start fresh */ }
  return { playlists: {}, recent: [] };
}

export const audit = createAuditStore();
