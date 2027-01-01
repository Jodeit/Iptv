// Turns a generic guide entry ("College Football") into the actual game ("Alabama at Georgia · 3rd 4:12 · 14–10").
// Programme guides rarely say who is playing, but ESPN's public scoreboard lists today's games per league with the
// network each one airs on, so a game is matched by league (from the programme text) and network (the channel).
// Everything here is best-effort: if the feed is unreachable the guide just keeps its own title.

const LEAGUES = [
  [/women'?s college basketball|wncaa/i, 'basketball/womens-college-basketball'],
  [/lpga|women'?s golf/i, 'golf/lpga'],
  [/college basketball|ncaa.*basketball|ncaab|march madness/i, 'basketball/mens-college-basketball'],
  [/college football|ncaa football|ncaaf/i, 'football/college-football'],
  [/\bnfl\b|monday night football|sunday night football|thursday night football|pro football/i, 'football/nfl'],
  [/\bwnba\b/i, 'basketball/wnba'],
  [/\bnba\b|pro basketball/i, 'basketball/nba'],
  [/\bmlb\b|major league baseball|baseball/i, 'baseball/mlb'],
  [/\bnhl\b|hockey/i, 'hockey/nhl'],
  [/premier league/i, 'soccer/eng.1'],
  [/\bmls\b|major league soccer/i, 'soccer/usa.1'],
  [/la ?liga/i, 'soccer/esp.1'],
  [/bundesliga/i, 'soccer/ger.1'],
  [/serie a\b/i, 'soccer/ita.1'],
  [/champions league/i, 'soccer/uefa.champions'],
  [/europa league/i, 'soccer/uefa.europa'],
  [/nations league/i, 'soccer/uefa.nations'],
  [/\bgolf\b|\bpga\b|masters|u\.s\. open|the open championship/i, 'golf/pga'],
];
// Scoreboard sections: each sport split by league, in this order
const LEAGUE_NAMES = [
  ['football/nfl', 'NFL'], ['football/college-football', 'College Football'],
  ['basketball/nba', 'NBA'], ['basketball/mens-college-basketball', "Men's College Basketball"], ['basketball/wnba', 'WNBA'],
  ['basketball/womens-college-basketball', "Women's College Basketball"],
  ['baseball/mlb', 'MLB'], ['hockey/nhl', 'NHL'],
  ['soccer/eng.1', 'Premier League'], ['soccer/uefa.champions', 'Champions League'], ['soccer/uefa.europa', 'Europa League'],
  ['soccer/usa.1', 'MLS'], ['soccer/esp.1', 'La Liga'], ['soccer/ger.1', 'Bundesliga'], ['soccer/ita.1', 'Serie A'], ['soccer/uefa.nations', 'Nations League'],
  ['golf/pga', 'PGA Tour'], ['golf/lpga', 'LPGA Tour'],
];
const leagueBase = (league) => String(league || '').split('#', 1)[0];
export const leagueName = (league) => LEAGUE_NAMES.find(([k]) => k === leagueBase(league))?.[1] || sportOf(league);
export const leagueRank = (league) => { const i = LEAGUE_NAMES.findIndex(([k]) => k === leagueBase(league)); return i < 0 ? 99 : i; };
const SPORT_NAMES = { baseball: 'Baseball', basketball: 'Basketball', football: 'Football', golf: 'Golf', hockey: 'Hockey', soccer: 'Soccer' };
const BASE = 'https://site.api.espn.com/apis/site/v2/sports/';
const FRESH = 60_000, RETRY = 5 * 60_000;
const boards = new Map(); // league -> { at, ok, events }
const pending = new Map();
const listeners = new Set();

export const leagueOf = (p) => {
  const text = `${p?.title || ''} ${p?.category || ''} ${p?.desc || ''}`;
  for (const [re, path] of LEAGUES) if (re.test(text)) return path;
  return '';
};
export const sportOf = (league) => {
  const key = String(league || '').split(/[\/#]/, 1)[0].toLowerCase();
  return SPORT_NAMES[key] || (key ? `${key[0].toUpperCase()}${key.slice(1)}` : 'Other');
};
// Channel names and ESPN's network names for the same channel, brought to one spelling
const ALIAS = {
  espn1: 'espn', foxsports1: 'fs1', foxsports2: 'fs2', bigtennetwork: 'btn', bigten: 'btn',
  accnetwork: 'accn', accnet: 'accn', cbssportsnetwork: 'cbssn', cbssports: 'cbssn',
  nbcsports: 'nbcsn', espnnews: 'espnews', secnetworkplus: 'secnetwork', secn: 'secnetwork', secnet: 'secnetwork',
  golfchnl: 'golfchannel', golf: 'golfchannel',
  nfln: 'nflnetwork', nflnet: 'nflnetwork', nhln: 'nhlnetwork', nhlnet: 'nhlnetwork',
  mlbn: 'mlbnetwork', mlbnet: 'mlbnetwork',
  usanet: 'usa', usanetwork: 'usa', thecw: 'cw', iontv: 'ion', tnttv: 'tnt', tbstv: 'tbs',
  hbomax: 'max', amazonprimevideo: 'primevideo', amazonprime: 'primevideo', appletv: 'appletvplus',
};
export function netKey(s) {
  let raw = String(s || '').toLowerCase().replace(/\+/g, 'plus');
  // Strip stacked leading region/country prefixes like "US -", "USA |", "AM |"
  for (let i = 0; i < 3; i++) raw = raw.replace(/^\s*(?:us|usa|am|ca|uk|en|eng)\s*[:|\-–]+\s+/, '');
  // Strip feed direction, quality, and encoding tokens (leaving non-alnum symbols for later)
  raw = raw.replace(/\b(?:east|west|pacific|atlantic|central|mountain|feed|hd|fhd|uhd|sd|4k|8k|raw|hevc|h\.?26[45]|60\s?fps|50\s?fps|vip|hq|lq|backup)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
  // Strip leading "us " (when followed by another word) and "usa " (unless it's "USA Network / Net / TV / Channel")
  raw = raw.replace(/^\s*us\s+(?=\S)/, '')
    .replace(/^\s*usa\s+(?!(?:network|net|tv|channel)\b)(?=\S)/, '');
  // Strip trailing " us" / " usa" only when preceded by another word
  raw = raw.replace(/(\S+)\s+(?:us|usa)\s*$/, '$1');
  const k = raw.replace(/[^a-z0-9]/g, '');
  return ALIAS[k] || k;
}
const net = netKey;

const ord = (n) => ['', '1st', '2nd', '3rd', '4th'][n] || `${n}th`;
export function normalize(ev, league = '') {
  const c = ev.competitions?.[0];
  if (!c) return null;
  const team = (t) => t?.team?.shortDisplayName || t?.team?.displayName || t?.team?.name || '';
  const nets = new Set();
  for (const b of c.broadcasts || []) for (const n of b.names || []) nets.add(net(n));
  for (const g of c.geoBroadcasts || []) if (g.media?.shortName) nets.add(net(g.media.shortName));
  const st = ev.status?.type || {};
  if (sportOf(league) === 'Golf') {
    const competitors = c.competitors?.filter((p) => p.athlete) || [];
    if (!competitors.length) return null;
    const counts = new Map(), ranks = new Map();
    competitors.forEach((p, i) => {
      const score = String(p.score ?? '');
      if (!score) return;
      counts.set(score, (counts.get(score) || 0) + 1);
      ranks.set(score, Math.min(ranks.get(score) || Infinity, +p.order || i + 1));
    });
    const standings = competitors.slice(0, 5).map((p, i) => {
      const score = String(p.score ?? 'E');
      const rank = +p.order || i + 1;
      return {
        position: counts.get(score) > 1 ? `T${ranks.get(score)}` : String(rank),
        name: p.athlete.shortName || p.athlete.displayName || p.athlete.fullName || 'Unknown',
        score,
      };
    });
    const state = st.state || c.status?.type?.state || 'pre';
    const detail = state === 'post' ? 'Final'
      : c.status?.type?.shortDetail || c.status?.type?.description || st.shortDetail || st.description
        || (state === 'in' ? 'In progress' : 'Upcoming');
    return {
      title: ev.name || ev.shortName || 'Golf leaderboard',
      state, start: Date.parse(ev.date || c.date) || 0, nets, detail,
      leaderboard: true, standings,
    };
  }
  const away = c.competitors?.find((t) => t.homeAway === 'away'), home = c.competitors?.find((t) => t.homeAway === 'home');
  if (!away || !home) return null;
  const live = st.state === 'in';
  // "13:52 - 3rd" -> "3rd 13:52"; "Halftime", "Top 5th", "67'" stay as they are
  const period = (() => {
    const d = String(st.shortDetail || '');
    if (/half/i.test(d)) return 'Halftime';
    const m = d.match(/^(\S+)\s+-\s+(.+)$/);
    return m && /[:'’]|^\d/.test(m[1]) ? `${m[2]} ${m[1]}` : d;
  })();
  const side = (t) => ({
    name: team(t), abbr: t?.team?.abbreviation || '', score: t?.score ?? '',
    logo: t?.team?.logo || t?.team?.logos?.[0]?.href || '',
    rank: t?.curatedRank?.current > 0 && t.curatedRank.current <= 25 ? t.curatedRank.current : 0,
    won: !!t?.winner,
    // For Sports mode's game page: the season record, points per period, and the game's top performers
    record: t?.records?.find((r) => r.type === 'total' || r.name === 'overall')?.summary || t?.records?.[0]?.summary || '',
    lines: (t?.linescores || []).map((l) => String(l.displayValue ?? l.value ?? '')),
    leaders: (t?.leaders || []).map((l) => ({ cat: l.shortDisplayName || l.abbreviation || l.displayName || '', value: l.leaders?.[0]?.displayValue || '', who: l.leaders?.[0]?.athlete?.shortName || l.leaders?.[0]?.athlete?.displayName || '' }))
      .filter((l) => l.value && l.who).slice(0, 3),
  });
  const score = live || st.state === 'post' ? `${away.score ?? 0}–${home.score ?? 0}` : '';
  return {
    title: `${team(away)} at ${team(home)}`,
    state: st.state, // pre | in | post
    start: Date.parse(ev.date) || 0,
    nets,
    detail: live ? period : st.state === 'post' ? (String(st.shortDetail || '').replace(/^Final\/?/i, 'Final ').trim() || 'Final') : '',
    away: side(away), home: side(home),
    odds: (() => { const o = c.odds?.[0]; return o && (o.details || o.overUnder) ? { line: o.details || '', total: o.overUnder || '' } : null; })(),
    score,
    networks: networkNames(c),
    venue: [c.venue?.fullName, c.venue?.address?.city].filter(Boolean).join(' · '),
    situation: live ? situation(c.situation) : '',
    note: c.headlines?.[0]?.shortLinkText || c.notes?.[0]?.headline || '',
  };
}

// The networks a game is on, as the scoreboard spells them ("ESPN", "ABC"), once each
function networkNames(c) {
  const out = [];
  for (const b of c?.broadcasts || []) for (const n of b.names || []) if (n && !out.includes(n)) out.push(n);
  for (const g of c?.geoBroadcasts || []) { const n = g.media?.shortName; if (n && !out.includes(n)) out.push(n); }
  return out;
}
// What's happening right now: "3rd & 7 at KC 35", "2-1, 1 out", "Bonus"
export function situation(x) {
  if (!x) return '';
  if (x.downDistanceText) return x.downDistanceText;
  if (x.balls != null || x.outs != null) {
    const on = [x.onFirst && '1st', x.onSecond && '2nd', x.onThird && '3rd'].filter(Boolean);
    return [x.balls != null && x.strikes != null ? `${x.balls}-${x.strikes}` : '', x.outs != null ? `${x.outs} out` : '', on.length ? `on ${on.join(', ')}` : ''].filter(Boolean).join(', ');
  }
  return x.lastPlay?.text ? String(x.lastPlay.text).slice(0, 90) : '';
}

async function get(url) {
  try { const r = await fetch(url); if (r.ok) return r.json(); } catch { /* fall through to the home proxy */ }
  const r = await fetch(`${location.origin}/proxy?url=${encodeURIComponent(url)}`);
  if (!r.ok) throw new Error(`scoreboard ${r.status}`);
  return r.json();
}

// Ask for a league's board (cached); listeners are told when new data lands so the screen can repaint.
export function want(league) {
  if (!league) return;
  const b = boards.get(league);
  if (b && Date.now() - b.at < (b.ok ? FRESH : RETRY)) return;
  if (pending.has(league)) return;
  const job = get(`${BASE}${league}/scoreboard`)
    .then((d) => boards.set(league, { at: Date.now(), ok: true, events: (d.events || []).map((ev) => normalize(ev, league)).filter(Boolean) }))
    .catch(() => boards.set(league, { at: Date.now(), ok: false, events: [] }))
    .finally(() => { pending.delete(league); index = null; for (const f of listeners) f(); });
  pending.set(league, job);
}
// Every league at once, for the scoreboard
export const wantAll = () => { for (const l of new Set(LEAGUES.map((x) => x[1]))) want(l); };
const CLOCK = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' }); // made once (cheaper than toLocaleTimeString)
const clock = (t) => CLOCK.format(t);
let index = null; // network -> games: live now, later today, final, and (once asked for) tomorrow
// "Today" runs until 3 am, so a late game is still tonight's
const cutoff = () => { const d = new Date(); d.setHours(27, 0, 0, 0); return d.getTime(); };
function games() {
  if (index) return index;
  index = new Map();
  const cut = cutoff(), seen = new Set();
  for (const [league, b] of boards) for (const e of b.events || []) {
    const key = `${e.title}|${e.start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const when = e.state === 'in' ? 'live' : e.state === 'post' ? 'final' : e.start < cut ? 'later' : e.start < cut + 864e5 ? 'tomorrow' : '';
    if (!when) continue;
    const g = { ...e, when, sport: sportOf(league), league: leagueName(league), leagueRank: leagueRank(league) };
    for (const n of e.nets) { if (!index.has(n)) index.set(n, []); index.get(n).push(g); }
  }
  const order = { live: 0, later: 1, final: 2, tomorrow: 3 };
  for (const list of index.values()) list.sort((a, b) => order[a.when] - order[b.when] || (a.when === 'final' ? b.start - a.start : a.start - b.start));
  return index;
}
// Tomorrow's slate is only fetched when asked for
const ymd = (t) => { const d = new Date(t); return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`; };
export function wantTomorrow() {
  const day = ymd(Date.now() + 864e5);
  for (const l of new Set(LEAGUES.map((x) => x[1]))) {
    const key = `${l}#${day}`, b = boards.get(key);
    if ((b && Date.now() - b.at < (b.ok ? FRESH * 5 : RETRY)) || pending.has(key)) continue;
    const job = get(`${BASE}${l}/scoreboard?dates=${day}`)
      .then((d) => boards.set(key, { at: Date.now(), ok: true, events: (d.events || []).map((ev) => normalize(ev, key)).filter(Boolean) }))
      .catch(() => boards.set(key, { at: Date.now(), ok: false, events: [] }))
      .finally(() => { pending.delete(key); index = null; for (const f of listeners) f(); });
    pending.set(key, job);
  }
}
const sameDay = (t) => new Date(t).toDateString() === new Date().toDateString();
const dayClock = (t) => (sameDay(t) ? clock(t) : `${new Date(t).toLocaleDateString([], { weekday: 'short' })} ${clock(t)}`);
// The scoreboard's name for a channel. Channels in an "ESPN PLUS" folder are ESPN+ feeds, not ESPN.
// Kept per channel (keyed on what it is made of): the Live guide asks for every channel's games each time it opens.
const chKeys = new WeakMap();
const chKey = (ch) => {
  const src = `${ch.net || ''}\u0001${ch.clean || ch.name || ''}\u0001${ch.group || ''}`;
  const had = typeof ch === 'object' && ch ? chKeys.get(ch) : null;
  if (had && had.src === src) return had.k;
  let k = ch.net ? net(ch.net) : net(ch.clean || ch.name);
  if (/\bPLUS\b|\+/i.test(String(ch.group || '')) && !k.endsWith('plus')) k += 'plus';
  if (typeof ch === 'object' && ch) chKeys.set(ch, { src, k });
  return k;
};
export const channelNetKey = (ch) => chKey(ch);
// Every game on today's boards (and tomorrow's once asked for), once each, in gamesFor's shape
export function allGames() {
  const seen = new Set(), out = [];
  for (const list of games().values()) for (const e of list) {
    const key = `${e.title}|${e.start}`;
    if (!seen.has(key)) { seen.add(key); out.push(entry(e)); }
  }
  return out;
}
// Every game this channel is carrying: live, later today, finished, and tomorrow's. [] if none.
export function gamesFor(ch) {
  return (games().get(chKey(ch)) || []).map(entry);
}
function entry(e) {
  return ({
    key: `${e.title}|${e.start}`,
    title: e.title, when: e.when, sport: e.sport, league: e.league, leagueRank: e.leagueRank, leaderboard: e.leaderboard, standings: e.standings,
    live: e.when === 'live', start: e.start, away: e.away, home: e.home, odds: e.odds,
    networks: e.networks || [], venue: e.venue || '', situation: e.situation || '', note: e.note || '',
    period: e.leaderboard ? e.detail : e.when === 'live' ? e.detail : e.when === 'final' ? e.detail || 'Final' : `Starts ${dayClock(e.start)}`,
    status: e.leaderboard ? `${e.detail}|${e.standings.map((p) => `${p.position}:${p.score}`).join(',')}` : e.when === 'live' ? [e.detail, e.score].filter(Boolean).join(' · ') : e.when === 'final' ? [e.detail || 'Final', e.score].filter(Boolean).join(' · ') : `starts ${dayClock(e.start)}`,
  });
}
export const onChange = (f) => { listeners.add(f); };

export const SP_LIVE = '__live';
export function resolveSportsFilter(current, { picked = false, liveCount = 0, leagues = [] } = {}) {
  if (!picked) return liveCount > 0 ? SP_LIVE : '';
  if (current === SP_LIVE) return liveCount > 0 ? SP_LIVE : '';
  if (current && !leagues.includes(current)) return '';
  return current || '';
}

// Whether the channel's guide agrees it's showing this game (a gamesFor entry) at game time: it names the teams, or it
// is that sport and doesn't point at another game, or there's no guide then. A different game or the news doesn't count.
export function confirms(ch, g, p) {
  if (!p) return mentions(g, { title: ch?.name || '' }) > 0 || (g.when !== 'final' && !isServiceChannel(ch));
  if (mentions(g, p) > 0) return true;
  // A finished game only while the channel still shows it; golf needs the event named, any golf isn't enough
  if (g.when === 'final' || g.sport === 'Golf') return false;
  const m = match(ch, p);
  if (m) return m.keys.includes(g.key);
  return sportOf(leagueOf(p)) === g.sport;
}

// How many of a game's teams the programme names ("Notre Dame at Vanderbilt" → 2). Golf: the event's own words
// ("Hero World Challenge" → "hero"), not the generic ones every event shares.
const GOLF_GENERIC = new Set(['world', 'challenge', 'championship', 'tour', 'open', 'golf', 'classic', 'invitational', 'group', 'presented', 'the', 'and', 'cup', 'series', 'final']);
export function mentions(e, p) {
  const text = ` ${p?.title || ''} ${p?.desc || ''} `.toLowerCase();
  if (!e?.away && !e?.home) {
    const words = String(e?.title || '').toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 4 && !GOLF_GENERIC.has(w));
    return words.filter((w) => text.includes(w)).length;
  }
  return [e?.away?.name, e?.home?.name].filter((n) => n && n.length >= 3 && text.includes(n.toLowerCase())).length;
}
// Catch-all channels for streaming services ("USA ESPN PLUS", "USA PRIME VIDEO") carry no guide and show a placeholder
// card, so a game on that service only goes on one when the channel name names it
export const isServiceChannel = (ch) => /\b(plus|prime|peacock|paramount|disney|max|netflix|apple|dazn|fubo|hulu|sling|youtube)\b|\+|✦/i
  .test(`${ch?.clean || ''} ${ch?.name || ''} ${ch?.group || ''}`);

// The game(s) this channel is showing for this programme. A network can carry several games at once (regional NFL on
// CBS and FOX, college games on ABC), so a game whose teams the guide names wins; otherwise the live ones, else the
// one starting nearest the programme's start. Returns null when there is no confident match.
export function match(ch, p) {
  const league = leagueOf(p);
  const b = league && boards.get(league);
  if (!b?.ok) return null;
  const me = chKey(ch);
  if (!me) return null;
  const here = b.events.filter((e) => e.nets.has(me) && e.state !== 'post' && e.start < p.stop + 30 * 60_000 && e.start > p.start - 4 * 3600_000);
  if (!here.length) return null;
  const named = here.map((e) => [e, mentions(e, p)]).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([e]) => e);
  const live = here.filter((e) => e.state === 'in');
  const pick = named.length ? [named[0]] : live.length ? live : [here.reduce((a, e) => (Math.abs(e.start - p.start) < Math.abs(a.start - p.start) ? e : a))];
  const first = pick[0];
  return {
    keys: pick.map((e) => `${e.title}|${e.start}`),
    title: pick.slice(0, 2).map((e) => e.title).join(' · ') + (pick.length > 2 ? ` +${pick.length - 2}` : ''),
    status: pick.length === 1 ? [first.detail, first.score].filter(Boolean).join(' · ') : `${pick.length} games`,
  };
}
