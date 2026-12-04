// Small, pure helpers for the Live guide's channel details and the mini player (js/tv.js). Kept apart so they can be
// tested without a browser.

const DAY = 24 * 3600 * 1000;
const midnight = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

// Whole minutes left in a programme, at least 1 while it is still on ("24 min left", "1 h 10 min left").
export function minutesLeft(p, now = Date.now()) {
  if (!p || !(p.stop > now)) return 0;
  return Math.max(1, Math.ceil((p.stop - now) / 60000));
}
export function leftText(p, now = Date.now()) {
  const m = minutesLeft(p, now);
  if (!m) return '';
  return m < 60 ? `${m} min left` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''} left`;
}
// 0…1 through a programme
export function progressOf(p, now = Date.now()) {
  if (!p) return 0;
  return Math.min(1, Math.max(0, (now - p.start) / ((p.stop - p.start) || 1)));
}

// A channel's schedule for the details panel: a couple of programmes before the one on now (dimmed), the one on now
// (LIVE), then what follows, each tagged with its day ("Today", "Tomorrow", or a weekday) so the panel can put a
// heading where the day changes. `before` is how many past programmes to keep.
export function scheduleFor(programmes, now = Date.now(), { before = 2, max = 40 } = {}) {
  if (!programmes?.length) return [];
  const list = [...programmes].filter((p) => p && p.stop > p.start).sort((a, b) => a.start - b.start);
  let at = list.findIndex((p) => p.stop > now);
  if (at < 0) return [];
  const today = midnight(now);
  const out = [];
  for (let i = Math.max(0, at - before); i < list.length && out.length < max; i++) {
    const p = list[i];
    const d = Math.round((midnight(p.start) - today) / DAY);
    const day = d <= 0 ? 'Today' : d === 1 ? 'Tomorrow' : new Date(p.start).toLocaleDateString([], { weekday: 'long' });
    out.push({ p, day, past: p.stop <= now, live: p.start <= now && p.stop > now });
  }
  return out;
}

// The mini player sits in one of four corners. After a drag it snaps to the one nearest where it was let go.
export const CORNERS = ['br', 'bl', 'tl', 'tr'];
export function nearestCorner(cx, cy, w, h) {
  return `${cy < h / 2 ? 't' : 'b'}${cx < w / 2 ? 'l' : 'r'}`;
}
export function nextCorner(c) {
  const i = CORNERS.indexOf(c);
  return CORNERS[(i + 1) % CORNERS.length];
}
