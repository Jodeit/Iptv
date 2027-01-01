import test from 'node:test';
import assert from 'node:assert/strict';
import { normalize, sportOf, mentions, confirms } from '../js/sports.js';

test('maps scoreboard leagues to their sport sections', () => {
  assert.equal(sportOf('basketball/wnba'), 'Basketball');
  assert.equal(sportOf('football/nfl'), 'Football');
  assert.equal(sportOf('soccer/uefa.champions'), 'Soccer');
  assert.equal(sportOf('baseball/mlb#20261116'), 'Baseball');
  assert.equal(sportOf('golf/pga'), 'Golf');
  assert.equal(sportOf('golf/lpga'), 'Golf');
});

test('normalizes golf tournaments as leaderboard entries', () => {
  const event = normalize({
    name: 'Austin Championship',
    date: '2026-11-15T12:00Z',
    status: { type: { state: 'in' } },
    competitions: [{
      status: { type: { shortDetail: 'Round 4' } },
      broadcasts: [{ names: ['ESPN+'] }],
      competitors: [
        { type: 'athlete', order: 1, score: '-14', athlete: { fullName: 'Player One' } },
        { type: 'athlete', order: 2, score: '-14', athlete: { fullName: 'Player Two' } },
      ],
    }],
  }, 'golf/pga');

  assert.equal(event.leaderboard, true);
  assert.equal(event.detail, 'Round 4');
  assert.deepEqual(event.standings.map(({ position, score }) => [position, score]), [['T1', '-14'], ['T1', '-14']]);
  assert.deepEqual([...event.nets], ['espnplus']);
});

test('a programme that names the teams picks that game, and another game or the news does not', () => {
  const g = { key: 'Notre Dame at Vanderbilt|1', when: 'live', sport: 'Basketball', away: { name: 'Notre Dame' }, home: { name: 'Vanderbilt' } };
  assert.equal(mentions(g, { title: 'College Basketball', desc: 'Notre Dame at Vanderbilt' }), 2);
  assert.equal(mentions(g, { title: 'NFL Football', desc: 'Bears at Packers' }), 0);
  const ch = { name: 'ESPN', group: 'Sports' };
  assert.equal(confirms(ch, g, null), true); // no guide: keep it
  assert.equal(confirms(ch, g, { title: 'Vanderbilt vs. Notre Dame', desc: '', start: 0, stop: 1 }), true);
  assert.equal(confirms(ch, g, { title: 'SportsCenter', desc: 'News and highlights', start: 0, stop: 1 }), false);
  assert.equal(confirms(ch, g, { title: 'NFL Football', desc: 'Bears at Packers', start: 0, stop: 1 }), false);
});

test('finished games, golf and streaming catch-alls need the guide or channel name to agree', async () => {
  const { isServiceChannel } = await import('../js/sports.js');
  assert.equal(isServiceChannel({ name: 'USA ESPN PLUS', group: 'USA SPORTS' }), true);
  assert.equal(isServiceChannel({ name: 'USA PRIME VIDEO', group: '' }), true);
  assert.equal(isServiceChannel({ name: 'ESPN 2', group: 'USA SPORTS' }), false);
  const fin = { key: 'k', when: 'final', sport: 'Basketball', away: { name: 'Duke' }, home: { name: 'South Carolina' } };
  assert.equal(confirms({ name: 'ESPN' }, fin, { title: 'College Basketball', desc: 'Notre Dame at Vanderbilt', start: 0, stop: 1 }), false);
  assert.equal(confirms({ name: 'ESPN' }, fin, null), false);
  const golf = { key: 'g', when: 'live', sport: 'Golf', title: 'Hero World Challenge' };
  assert.equal(mentions(golf, { title: 'PGA Tour Golf', desc: 'Hero World Challenge, third round' }), 1);
  assert.equal(confirms({ name: 'Golf Channel' }, golf, { title: 'Golf', desc: 'Australian Open, Melbourne', start: 0, stop: 1 }), false);
  const live = { key: 'l', when: 'live', sport: 'Hockey', away: { name: 'Blackhawks' }, home: { name: 'Predators' } };
  assert.equal(confirms({ name: 'USA ESPN PLUS', group: '' }, live, null), false);
  assert.equal(confirms({ name: 'Scripps Sports', group: '' }, live, null), true);
});

test('keeps what the game page needs: records, line scores, leaders, situation and networks', () => {
  const side = (homeAway, name, score, lines) => ({
    homeAway, score, team: { shortDisplayName: name, abbreviation: name.slice(0, 3).toUpperCase() },
    records: [{ name: 'overall', type: 'total', summary: '9-3' }],
    linescores: lines.map((value) => ({ value })),
    leaders: [{ shortDisplayName: 'PTS', leaders: [{ displayValue: '31', athlete: { shortName: 'J. Doe' } }] }, { shortDisplayName: 'REB', leaders: [] }],
  });
  const e = normalize({
    name: 'Bulls at Knicks', date: '2026-12-04T01:00Z', status: { type: { state: 'in', shortDetail: '5:12 - 3rd' } },
    competitions: [{
      broadcasts: [{ names: ['ESPN', 'ESPN'] }], geoBroadcasts: [{ media: { shortName: 'MSG' } }],
      venue: { fullName: 'Madison Square Garden', address: { city: 'New York' } },
      situation: { downDistanceText: '3rd & 7 at NYK 35' },
      competitors: [side('away', 'Bulls', '70', [25, 22, 23]), side('home', 'Knicks', '74', [20, 30, 24])],
    }],
  }, 'basketball/nba');
  assert.equal(e.detail, '3rd 5:12');
  assert.deepEqual(e.networks, ['ESPN', 'MSG']);
  assert.equal(e.venue, 'Madison Square Garden · New York');
  assert.equal(e.situation, '3rd & 7 at NYK 35');
  assert.equal(e.away.record, '9-3');
  assert.deepEqual(e.home.lines, ['20', '30', '24']);
  assert.deepEqual(e.home.leaders, [{ cat: 'PTS', value: '31', who: 'J. Doe' }]);
});

test('baseball situation reads like a broadcast', async () => {
  const { situation } = await import('../js/sports.js');
  assert.equal(situation({ balls: 2, strikes: 1, outs: 1, onFirst: true, onThird: true }), '2-1, 1 out, on 1st, 3rd');
  assert.equal(situation(null), '');
});

test('netKey normalizes IPTV channel feeds and ESPN network aliases', async () => {
  const { netKey } = await import('../js/sports.js');
  assert.equal(netKey('US - TNT EAST HD ◉'), 'tnt');
  assert.equal(netKey('TNT EAST'), 'tnt');
  assert.equal(netKey('US - TBS EAST HD ◉'), 'tbs');
  assert.equal(netKey('US - TBS WEST HD'), 'tbs');
  assert.equal(netKey('USA Network'), 'usa');
  assert.equal(netKey('USA Net'), 'usa');
  assert.equal(netKey('USA East HD'), 'usa');
  assert.equal(netKey('US - USA Network East HD'), 'usa');
  assert.equal(netKey('USA ESPN PLUS'), 'espnplus');
  assert.equal(netKey('US - TRU TV EAST HD'), 'trutv');
  assert.equal(netKey('NFLN'), 'nflnetwork');
  assert.equal(netKey('US - NFL NETWORK HD'), 'nflnetwork');
  assert.equal(netKey('HBO Max'), 'max');
  assert.equal(netKey('TNT Sports 1'), 'tntsports1');
});

test('resolveSportsFilter defaults to Live now when live games exist and honors user picks', async () => {
  const { SP_LIVE, resolveSportsFilter } = await import('../js/sports.js');
  assert.equal(resolveSportsFilter(SP_LIVE, { picked: false, liveCount: 3, leagues: ['NBA'] }), SP_LIVE);
  assert.equal(resolveSportsFilter('', { picked: false, liveCount: 2, leagues: ['NBA'] }), SP_LIVE);
  assert.equal(resolveSportsFilter(SP_LIVE, { picked: false, liveCount: 0, leagues: ['NBA'] }), '');
  assert.equal(resolveSportsFilter('', { picked: true, liveCount: 3, leagues: ['NBA'] }), '');
  assert.equal(resolveSportsFilter('NBA', { picked: true, liveCount: 3, leagues: ['NBA', 'NHL'] }), 'NBA');
  assert.equal(resolveSportsFilter('NFL', { picked: true, liveCount: 3, leagues: ['NBA'] }), '');
  assert.equal(resolveSportsFilter(SP_LIVE, { picked: true, liveCount: 0, leagues: ['NBA'] }), '');
  assert.equal(resolveSportsFilter(SP_LIVE, { picked: true, liveCount: 1, leagues: ['NBA'] }), SP_LIVE);
});

test('channelNetKey normalizes channel names and preserves ESPN PLUS feeds', async () => {
  const { channelNetKey } = await import('../js/sports.js');
  assert.equal(channelNetKey({ name: 'US - TNT EAST HD ◉', group: 'AM | USA | ENTERTAINMENT' }), 'tnt');
  assert.equal(channelNetKey({ name: 'US - TBS WEST HD', group: 'AM | USA | ENTERTAINMENT' }), 'tbs');
  assert.equal(channelNetKey({ name: 'ESPN', group: 'ESPN PLUS' }), 'espnplus');
  assert.equal(channelNetKey({ name: 'ESPN 2', group: 'USA SPORTS' }), 'espn2');
});
