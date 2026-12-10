export function normalizeSearchText(value) {
  return String(value ?? '').toLowerCase()
    .normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// Edit distance between a and b, or Infinity once it is past max (so a typo check over a big catalog stays cheap).
export function editDistance(a, b, max = 2) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return Infinity;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let low = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v);
      if (v < low) low = v;
    }
    if (low > max) return Infinity;
    prev = cur;
  }
  return prev[b.length] <= max ? prev[b.length] : Infinity;
}
// Typos allowed in a word of this length: none for short words, one from 4 letters, two from 8
const typoBudget = (n) => (n >= 8 ? 2 : n >= 4 ? 1 : 0);
// Does a typed term nearly match one of the title's words (or the start of one, for a word still being typed)?
function nearWord(term, words) {
  const max = typoBudget(term.length);
  if (!max) return false;
  for (const w of words) {
    if (w.length < 2 || (w[0] !== term[0] && w[1] !== term[1])) continue; // typos rarely hit the first two letters both
    if (editDistance(term, w, max) <= max) return true;
    if (w.length > term.length && editDistance(term, w.slice(0, term.length), max) <= max) return true;
  }
  return false;
}

export function createSearchIndex(items, { titleOf = (item) => item?.name, fieldsOf = () => [], dynamicFieldsOf = null, fuzzyBelow = 12 } = {}) {
  const rows = items.map((item, index) => {
    const fields = fieldsOf(item);
    const title = normalizeSearchText(titleOf(item));
    return {
      item,
      index,
      title,
      titleWords: title.split(' '),
      squashed: title.replace(/ /g, ''),
      metadata: normalizeSearchText(Array.isArray(fields) ? fields.join(' ') : fields),
    };
  });

  return {
    size: rows.length,
    search(query) {
      const needle = normalizeSearchText(query);
      if (!needle) return [];
      const terms = needle.split(/\s+/);
      const squashedNeedle = needle.replace(/ /g, '');
      const scoreRow = (row, fuzzy) => {
        const dynamicFields = dynamicFieldsOf?.(row.item);
        const dynamicMetadata = dynamicFields == null ? '' : normalizeSearchText(Array.isArray(dynamicFields) ? dynamicFields.join(' ') : dynamicFields);
        const metadata = dynamicMetadata ? `${row.metadata} ${dynamicMetadata}` : row.metadata;
        let score = row.title === needle ? 1000 : row.title.startsWith(needle) ? 850 : row.title.includes(needle) ? 700 : 0;
        // "spiderman" finds "Spider-Man", "fox news" finds "FoxNews"
        if (!score && squashedNeedle.length >= 4 && row.squashed.includes(squashedNeedle)) {
          return { item: row.item, score: row.squashed.startsWith(squashedNeedle) ? 800 : 650, index: row.index };
        }
        for (const term of terms) {
          if (row.title.includes(term)) score += row.titleWords.some((word) => word.startsWith(term)) ? 80 : 50;
          else if (metadata.includes(term)) score += 10;
          else if (fuzzy && nearWord(term, row.titleWords)) score += 30; // a typo: "intersteller", "brekaing bad"
          else return null; // every word has to be somewhere
        }
        return { item: row.item, score, index: row.index };
      };
      let found = rows.map((row) => scoreRow(row, false)).filter(Boolean);
      // Few or no exact hits: allow a typo or two in the title's words as well
      if (found.length < fuzzyBelow && terms.some((t) => typoBudget(t.length))) found = rows.map((row) => scoreRow(row, true)).filter(Boolean);
      return found.sort((a, b) => b.score - a.score || a.index - b.index)
        .map(({ item, score }) => ({ item, score }));
    },
  };
}

export function searchCatalog(items, query, options) {
  return createSearchIndex(items, options).search(query);
}
