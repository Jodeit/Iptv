// How many people watch each US network, for the Live list's "Popular" order. Nielsen's numbers aren't open, so
// this is a hand-kept copy of published averages (P2+ viewers, thousands):
//   broadcast: 2025 full-year prime time, The Desk (Dec 2025), thedesk.net/2025/12/fox-news-nbc-end-2025-as-top-networks-in-prime-time/
//   cable:     National Media Spots network rankings, updated Nov 2026, nationalmediaspots.com/stats-us-cable-broadcast-tv-network-rankings
// Refresh it now and then; the order only needs to be roughly right.

// Broadcast networks: a city's station is recognised by normalize.js (ch.net), so "ABC KVUE AUSTIN" counts as ABC
const BROADCAST = { NBC: 4384, CBS: 4157, ABC: 3897, FOX: 2764, UNIVISION: 1079, TELEMUNDO: 908, ION: 703, CW: 643, METV: 566, GRIT: 397, PBS: 600, UNIMAS: 300, MYNETWORKTV: 150, MYNETWORK: 150, MNTV: 150, COZI: 150, LAFF: 100, BOUNCE: 120, ANTENNA: 100, COMET: 80, ESCAPE: 80, CHARGE: 60, HEROES: 60, GETTV: 60, ESTRELLA: 60, AZTECA: 40 };

// Cable and national channels: viewers, then the names a playlist uses for it (after tidying: capitals, no
// punctuation, "&" as AND, East / West / HD dropped). A trailing CHANNEL, NETWORK or TV is optional everywhere.
const CABLE = [
  [2280, 'FOX NEWS'], [965, 'MS NOW|MSNBC'], [761, 'HGTV|HOME AND GARDEN'], [668, 'CNN'], [667, 'ESPN'], [630, 'HALLMARK'],
  [571, 'USA'], [563, 'TBS'], [534, 'HISTORY|THE HISTORY'], [531, 'DISCOVERY'], [466, 'TLC'], [415, 'FOOD'],
  [412, 'GSN|GAME SHOW'], [370, 'INSP'], [366, 'TV ?LAND'], [322, 'BRAVO'], [306, 'A AND E|AE'], [306, 'AMC'],
  [295, 'ID|INVESTIGATION DISCOVERY'], [280, 'HALLMARK (MOVIES AND )?MYSTER(Y|IES)|HALLMARK MOVIES MYSTERIES'], [276, 'FX'], [276, 'TNT'],
  [270, 'LIFETIME'], [261, 'OXYGEN( TRUE CRIME)?'], [249, 'NICK AT NITE'], [216, 'WE ?TV|WE'], [211, 'FREEFORM'],
  [202, 'COMEDY CENTRAL'], [199, 'SYFY'], [198, 'NEWSMAX'], [198, 'PARAMOUNT'], [184, 'BET'], [181, 'ADULT SWIM|CARTOON NETWORK|CARTOON'],
  [176, 'REELZ'], [173, 'SUNDANCE'], [172, 'MAGNOLIA'], [169, 'FETV|FAMILY ENTERTAINMENT'], [167, 'E|E ENTERTAINMENT'],
  [163, 'LMN|LIFETIME MOVIES?( NETWORK)?'], [158, 'NAT ?GEO|NATIONAL GEOGRAPHIC'], [155, 'FXX'], [154, 'TRAVEL'], [151, 'MLB'],
  [147, 'IFC'], [144, 'HBO'], [141, 'ANIMAL PLANET'], [141, 'FS ?1|FOX SPORTS 1'], [136, 'ESPN ?2'], [134, 'BBC AMERICA'],
  [134, 'NEWS ?NATION'], [132, 'HLN|HEADLINE NEWS'], [132, 'UP ?TV|UP'], [124, 'CNBC'], [117, 'DISNEY'], [112, 'CMT'], [112, 'POP'],
  [110, 'FOX BUSINESS'], [108, 'MTV'], [107, 'NICKELODEON|NICK'], [107, 'OWN|OPRAH WINFREY'], [105, 'GOLF'],
  [99, 'GREAT AMERICAN FAMILY|GREAT AMERICAN COUNTRY|GAF'], [95, 'WEATHER|THE WEATHER'], [95, 'TRU ?TV'],
  [90, 'MOTOR ?TREND|DISCOVERY TURBO'], [74, 'HALLMARK (FAMILY|DRAMA)'], [72, 'DISNEY (JUNIOR|JR)'], [67, 'SMITHSONIAN'],
  [64, 'COOKING'], [64, 'NAT ?GEO WILD|NATIONAL GEOGRAPHIC WILD'], [63, 'TUDN'], [61, 'NICKTOONS'], [56, 'VH1'], [54, 'TV ONE'],
  [53, 'SCIENCE'], [52, 'OVATION'], [51, 'UNIVERSO|NBC UNIVERSO'], [46, 'FXM'], [46, 'SHOWTIME'], [40, 'DESTINATION AMERICA'],
  [40, 'MTV ?2'], [40, 'VICE'], [38, 'STARZ'], [37, 'BOOMERANG'], [36, 'NICK (JR|JUNIOR)'], [34, 'ESPNU'], [33, 'FYI'],
  [32, 'FOX DEPORTES'], [28, 'DISNEY XD'], [28, 'NFL'], [28, 'TENNIS'], [24, 'FS ?2|FOX SPORTS 2'], [22, 'GALAVISION'],
  [21, 'BET HER'], [20, 'AMERICAN HEROES'], [19, 'ESPN DEPORTES'], [16, 'DISCOVERY LIFE'], [17, 'DISCOVERY FAMILY'],
  [15, 'NBA'], [11, 'TEENNICK|TEEN NICK'], [10, 'CLEO'], [10, 'LOGO'], [7, 'CNN (EN )?ESPANOL'], [6, 'BIG TEN|BTN'],
  [4, 'BEIN SPORTS?'],
];
const RULES = CABLE.map(([v, p]) => [v, new RegExp(`^(?:${p})(?: (?:CHANNEL|NETWORK|TV))?$`)]);

// "US: Bravo East HD" → "BRAVO"; "A&E" → "A AND E"; "E!" → "E"
export function networkKey(name) {
  return String(name || '').toUpperCase()
    .replace(/&/g, ' AND ').replace(/[!'’.]/g, '').replace(/[^A-Z0-9]+/g, ' ')
    .replace(/\b(EAST|WEST|PACIFIC|ATLANTIC|FEED|HD|FHD|UHD|SD|4K)\b/g, ' ')
    .replace(/\s+/g, ' ').trim().replace(/^US /, '');
}

// Average viewers (thousands) of the network this channel carries, or 0 when it isn't one we know
const seen = new WeakMap(); // a few thousand channels × a hundred names: worked out once per channel
export function viewers(ch) {
  if (seen.has(ch)) return seen.get(ch);
  const v = viewersOf(ch);
  seen.set(ch, v);
  return v;
}
function viewersOf(ch) {
  if (ch.net && BROADCAST[ch.net]) return BROADCAST[ch.net];
  const k = networkKey(ch.clean || ch.name);
  if (!k) return 0;
  let best = 0;
  for (const [v, re] of RULES) if (v > best && re.test(k)) best = v;
  return best;
}

// Most-watched networks first; channels we can't place keep the playlist's order after them. Stable.
export function byPopularity(list) {
  return list.map((ch, i) => ({ ch, i, v: viewers(ch) })).sort((a, b) => b.v - a.v || a.i - b.i).map((x) => x.ch);
}
