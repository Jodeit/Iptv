// Sends playback problems to the server's log (POST /api/log, read back at /logs), so a failure on the TV can be read
// without a photo of the screen. Stream addresses are reduced to "<url .mkv>" (they carry logins), and at most a few
// dozen distinct events are sent per session.
import { VERSION } from './version.js';

const SEEN = new Set();
let queue = [], timer = 0;
const sentBy = {}; // per kind: at most 40 events of most kinds a session, more for playback/playlist traces
const CAP = { switch: 250, play: 150, player: 80, playlist: 80 };
const device = (() => {
  try { let d = localStorage.getItem('tuner.device'); if (!d) { d = Math.random().toString(36).slice(2, 8); localStorage.setItem('tuner.device', d); } return d; } catch { return 'nostore'; }
})();

export const redact = (s) => String(s ?? '')
  .replace(/https?:\/\/[^\s)'"”]+/g, (u) => { try { const ext = new URL(u).pathname.match(/\.(\w{2,5})$/)?.[1]; return `<url${ext ? ` .${ext}` : ''}>`; } catch { return '<url>'; } })
  .replace(/\b(token|password|pass|key|apikey|api_key)=[^&\s]+/gi, '$1=…')
  .slice(0, 700);

function flush() {
  timer = 0;
  const entries = queue.splice(0);
  if (!entries.length) return;
  // The server takes 20 entries per request
  for (let i = 0; i < entries.length; i += 20) {
    try {
      fetch('/api/log', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ entries: entries.slice(i, i + 20) }), keepalive: true }).catch(() => {});
    } catch { /* logging must never get in the way */ }
  }
}

// kind: 'player' | 'playlist' | 'audio' | 'silent' | 'error' | …; extra: a small object of facts (playlist, fault, code, engine…)
export function logEvent(kind, message, extra, { dedupe = true, dedupeScope = '' } = {}) {
  try {
    const m = redact(message);
    const scope = dedupeScope || (extra && typeof extra === 'object' && extra.playlist ? String(extra.playlist) : '');
    const key = `${kind}|${scope}|${m}`;
    const k = String(kind).slice(0, 20);
    if ((dedupe && SEEN.has(key)) || (sentBy[k] || 0) >= (CAP[k] || 40)) return;
    if (dedupe) SEEN.add(key);
    sentBy[k] = (sentBy[k] || 0) + 1;
    queue.push({ t: Date.now(), v: VERSION, d: device, k, m, x: extra ? redact(JSON.stringify(extra)).slice(0, 500) : '', ua: navigator.userAgent.replace(/\s+/g, ' ').slice(0, 160) });
    if (!timer) timer = setTimeout(flush, 2500);
  } catch { /* ignore */ }
}

addEventListener('error', (e) => logEvent('error', `${e.message} @ ${String(e.filename || '').split('/').pop()}:${e.lineno}`));
addEventListener('unhandledrejection', (e) => logEvent('error', `unhandled: ${(e.reason && e.reason.message) || e.reason}`));
addEventListener('pagehide', flush);

// Playlist switches, step by step (logged as kind "switch", read at /logs?k=switch). Each load gets a number, and
// every step says how many ms after that load started it happened, so a slow or lost switch shows where the time went.
let loadSeq = 0, lastLoad = null;
const loads = new Map(); // id → { name, at }
const since = (l) => (l ? Math.round(performance.now() - l.at) : null);
export const trace = {
  start(name, extra) {
    const id = ++loadSeq;
    lastLoad = { name, at: performance.now() };
    loads.set(id, lastLoad);
    this.step(id, 'start', { name, alsoLoading: loads.size - 1, ...extra });
    return id;
  },
  step(id, what, extra) { logEvent('switch', `#${id} ${what}`, { ms: since(loads.get(id)), ...extra }, { dedupe: false }); },
  end(id, what, extra) { this.step(id, what, { superseded: id !== loadSeq, ...extra }); loads.delete(id); },
  // Something else timed against the latest load: the list on screen changing, a channel played
  note(what, extra) { logEvent('switch', `#${loadSeq} ${what}`, { ms: since(lastLoad), loading: loads.size, ...extra }, { dedupe: false }); },
  recent: (ms = 120000) => !!lastLoad && performance.now() - lastLoad.at < ms,
};
