import test from 'node:test';
import assert from 'node:assert/strict';
import { createSearchIndex, normalizeSearchText, searchCatalog } from '../js/search.js';

test('normalizes accents and punctuation for voice-friendly matching', () => {
  assert.equal(normalizeSearchText('  Amélie: À Paris! '), 'amelie a paris');
  assert.equal(normalizeSearchText('東京 2025'), '東京 2025');
});

test('ranks title matches before metadata matches and requires every query term', () => {
  const items = [
    { name: 'Paris', group: 'Drama' },
    { name: 'Paris, Texas', group: 'Drama' },
    { name: 'Amélie', group: 'Paris films' },
    { name: 'Paris Nights', group: 'Drama' },
  ];

  const found = searchCatalog(items, 'paris', { fieldsOf: (item) => [item.group] });
  assert.deepEqual(found.map(({ item }) => item.name), ['Paris', 'Paris, Texas', 'Paris Nights', 'Amélie']);
  assert.deepEqual(searchCatalog(items, 'paris science fiction', { fieldsOf: (item) => [item.group] }), []);
});

test('matches multiword searches across title and catalog metadata', () => {
  const items = [
    { name: 'The Expanse', genre: 'Science Fiction' },
    { name: 'Expanse', genre: 'Drama' },
  ];

  assert.deepEqual(
    searchCatalog(items, 'expanse science', { fieldsOf: (item) => [item.genre] }).map(({ item }) => item),
    [items[0]],
  );
});

test('reuses normalized catalog fields while keeping dynamic fields current', () => {
  const item = { name: 'Channel One', group: 'News' };
  let now = 'Morning News';
  let fieldReads = 0;
  const index = createSearchIndex([item], {
    fieldsOf: (entry) => { fieldReads++; return [entry.group]; },
    dynamicFieldsOf: () => [now],
  });

  assert.deepEqual(index.search('morning').map(({ item: found }) => found), [item]);
  now = 'Evening News';
  assert.deepEqual(index.search('morning'), []);
  assert.deepEqual(index.search('evening').map(({ item: found }) => found), [item]);
  assert.equal(fieldReads, 1);
});

test('forgives a typo in a title word once exact matches run short', () => {
  const items = [{ name: 'Interstellar' }, { name: 'Breaking Bad' }, { name: 'The Bear' }, { name: 'Spider-Man: No Way Home' }];
  assert.deepEqual(searchCatalog(items, 'intersteller').map(({ item }) => item.name), ['Interstellar']);
  assert.deepEqual(searchCatalog(items, 'brekaing bad').map(({ item }) => item.name), ['Breaking Bad']);
  assert.deepEqual(searchCatalog(items, 'breaking ba').map(({ item }) => item.name), ['Breaking Bad']);
  assert.deepEqual(searchCatalog(items, 'spiderman').map(({ item }) => item.name), ['Spider-Man: No Way Home']);
  assert.deepEqual(searchCatalog(items, 'bea').map(({ item }) => item.name), ['The Bear']); // short words stay exact
});

test('a typo match ranks below exact matches', () => {
  const items = [{ name: 'Bears' }, { name: 'Beard' }];
  const found = searchCatalog(items, 'beard', { fuzzyBelow: 99 }).map(({ item }) => item.name);
  assert.deepEqual(found, ['Beard', 'Bears']);
});
