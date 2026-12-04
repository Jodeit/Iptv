import test from 'node:test';
import assert from 'node:assert/strict';
import { minutesLeft, leftText, progressOf, scheduleFor, nearestCorner, nextCorner } from '../js/schedule.js';

const M = 60000;

test('minutes left rounds up and never says 0 while on', () => {
  const p = { start: 0, stop: 30 * M };
  assert.equal(minutesLeft(p, 6 * M + 1), 24);
  assert.equal(minutesLeft(p, 30 * M - 1000), 1);
  assert.equal(minutesLeft(p, 30 * M), 0);
  assert.equal(leftText(p, 6 * M), '24 min left');
  assert.equal(leftText({ start: 0, stop: 130 * M }, 0), '2 h 10 min left');
  assert.equal(leftText({ start: 0, stop: 120 * M }, 0), '2 h left');
  assert.equal(leftText(p, 31 * M), '');
});

test('progress is clamped', () => {
  assert.equal(progressOf({ start: 0, stop: 100 }, 50), 0.5);
  assert.equal(progressOf({ start: 0, stop: 100 }, 500), 1);
  assert.equal(progressOf({ start: 100, stop: 200 }, 0), 0);
});

test('schedule keeps two earlier programmes, marks LIVE, and labels tomorrow', () => {
  const day = new Date(2026, 11, 3, 20, 0).getTime(); // 8 PM local
  const list = [];
  for (let t = day - 3 * 60 * M; t < day + 8 * 60 * M; t += 60 * M) list.push({ start: t, stop: t + 60 * M, title: `P${list.length}` });
  const now = day + 10 * M;
  const s = scheduleFor(list, now);
  assert.equal(s[0].p.title, 'P1');
  assert.ok(s[0].past && s[1].past);
  assert.ok(s[2].live);
  assert.equal(s.filter((x) => x.live).length, 1);
  assert.equal(s[2].day, 'Today');
  const firstTomorrow = s.find((x) => x.day === 'Tomorrow');
  assert.equal(new Date(firstTomorrow.p.start).getHours(), 0);
});

test('schedule with nothing current starts at what is next', () => {
  const s = scheduleFor([{ start: 100, stop: 200 }, { start: 300, stop: 400 }], 250, { before: 0 });
  assert.equal(s.length, 1);
  assert.equal(s[0].live, false);
  assert.deepEqual(scheduleFor([{ start: 0, stop: 10 }], 20), []);
  assert.deepEqual(scheduleFor(null), []);
});

test('mini player corners', () => {
  assert.equal(nearestCorner(10, 10, 100, 100), 'tl');
  assert.equal(nearestCorner(90, 90, 100, 100), 'br');
  assert.equal(nextCorner('br'), 'bl');
  assert.equal(nextCorner('tr'), 'br');
});
