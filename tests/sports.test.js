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
