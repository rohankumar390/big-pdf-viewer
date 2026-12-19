// Text matching for one page. Pure functions, no DOM.

const WORD_CHAR = /[\p{L}\p{N}\p{M}_]/u;   // \p{M} covers Hindi vowel signs

// Lower-case without ever changing the length, so positions stay valid.
function lower(text) {
  const result = text.toLowerCase();
  if (result.length === text.length) return result;
  return Array.from(text, (c) => (c.toLowerCase().length === c.length ? c.toLowerCase() : c)).join("");
}

export function normalizeQuery(text) {
  return lower(text.trim().replace(/\s+/g, " "));
}

/**
 * Join a page's text pieces into one line, with single spaces.
 * places[i] = [piece, position in piece] for character i (only if wanted).
 */
function joinItems(items, wantPlaces) {
  let line = "";
  const places = wantPlaces ? [] : null;
  items.forEach((item, piece) => {
    const text = lower(item.str ?? "") + (item.hasEOL ? " " : "");
    for (let i = 0; i < text.length; i++) {
      const space = /\s/.test(text[i]);
      if (space && (line === "" || line.endsWith(" "))) continue;
      line += space ? " " : text[i];
      places?.push([piece, i]);
    }
  });
  return { line, places };
}

/** Positions of every match on a page: [[start, end], ...]. */
export function findMatches(items, query, whole, wantPlaces = false) {
  const { line, places } = joinItems(items, wantPlaces);
  const matches = [];
  const charBefore = (i) => Array.from(line.slice(Math.max(0, i - 2), i)).pop() ?? "";
  const charAt = (i) => String.fromCodePoint(line.codePointAt(i) ?? 32);
  const queryStart = Array.from(query)[0];
  const queryEnd = Array.from(query).pop();
  let at = line.indexOf(query);
  while (at >= 0) {
    const end = at + query.length;
    const insideWord = whole && (
      (WORD_CHAR.test(charBefore(at)) && WORD_CHAR.test(queryStart)) ||
      (WORD_CHAR.test(charAt(end)) && WORD_CHAR.test(queryEnd)));
    if (!insideWord) matches.push([at, end]);
    at = line.indexOf(query, insideWord ? at + 1 : end);
  }
  return { matches, places, hasText: line.trim() !== "" };
}
