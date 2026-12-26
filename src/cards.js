// Turns the text read off the screen into the augment cards being offered.
// Pure logic (no Electron, no screen access), so it can be tested on its own.
//
// A normal offer is 3 cards; with the Maestro Headliner it's 4. The cards are evenly
// spaced, centered on the game, and their names share one row and one text size. That
// layout is what separates an offer from other text that contains an augment's name,
// like an item tooltip.

const MIN_CARDS = 3;
const MAX_CARDS = 4;

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Edit distance, giving up (returning max + 1) once it can't be `max` or less.
const rowA = new Uint16Array(64);
const rowB = new Uint16Array(64);
function levenshtein(a, b, max = 64) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  if (b.length >= 64) return max + 1;
  let prev = rowA;
  let cur = rowB;
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    let low = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      let d = prev[j - 1] + (ca === b.charCodeAt(j - 1) ? 0 : 1);
      if (prev[j] + 1 < d) d = prev[j] + 1;
      if (cur[j - 1] + 1 < d) d = cur[j - 1] + 1;
      cur[j] = d;
      if (d < low) low = d;
    }
    if (low > max) return max + 1;
    const t = prev; prev = cur; cur = t;
  }
  return prev[b.length];
}

// Similarity 0..1, or 0 when it's below `floor`.
function similarity(a, b, floor = 0) {
  const n = Math.max(a.length, b.length);
  if (!a.length || !b.length) return 0;
  const max = Math.floor((1 - floor) * n + 1e-9);
  const d = levenshtein(a, b, max);
  return d > max ? 0 : 1 - d / n;
}

function makeVocabulary(names) {
  const seen = new Map();
  for (const name of names) {
    const key = norm(name);
    if (key.length >= 3 && !seen.has(key)) seen.set(key, { name, key });
  }
  return [...seen.values()];
}

const union = (a, b) => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
};
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const centerX = (r) => r.x + r.w / 2;
const lineOf = (c) => c.lineH || c.rect.h;
const byX = (a, b) => a.rect.x - b.rect.x;
const knownCount = (row) => row.filter((r) => !r.unknown).length;

// Is `rect` where card `card` has its name? (Names are centered, so a rerolled
// name of a different length still has the same center.)
const sameSpot = (card, rect) => Math.abs(centerX(card.rect) - centerX(rect)) < Math.max(card.rect.w, rect.w) * 0.6
  && Math.abs(card.rect.y - rect.y) < lineOf(card) * 1.5;

const sizeLike = (h, ref) => Math.abs(h - ref) <= Math.max(3, ref * 0.35);

// Could OCR line `l` be the first line of a name at card spot `card`?
const atSpot = (l, card) => {
  const h = lineOf(card);
  return Math.abs(l.y - card.rect.y) <= h * 1.1
    && sizeLike(l.h, h)
    && Math.abs(centerX(l) - centerX(card.rect)) <= Math.max(card.rect.w, l.w) * 0.6
    && norm(l.text).length >= 3 && l.text.length <= 32;
};

// The second line of a name that wraps: same size, right below, same center.
const wrapsOnto = (l, n) => n !== l && n.y > l.y && n.y - (l.y + l.h) < l.h * 0.9
  && sizeLike(n.h, l.h) && Math.abs(centerX(n) - centerX(l)) < Math.max(l.w, n.w) * 0.6;

// OCR lines -> lines that are (very likely) augment names.
function matchLines(lines, vocab) {
  const found = [];
  const consider = (text, rect, lineH) => {
    const k = norm(text);
    if (k.length < 3 || k.length > 45) return;
    let best = null;
    let bestS = 0;
    for (const v of vocab) {
      const len = v.key.length;
      if (Math.abs(len - k.length) > Math.max(3, len * 0.35)) continue;
      const need = len <= 5 ? 1 : len <= 9 ? 0.85 : 0.78;
      const s = similarity(k, v.key, Math.max(need, bestS));
      if (s >= need && s > bestS) { best = v; bestS = s; }
    }
    if (best) found.push({ name: best.name, score: bestS, rect, lineH, text });
  };
  for (const l of lines) {
    consider(l.text, { x: l.x, y: l.y, w: l.w, h: l.h }, l.h);
    for (const n of lines) if (wrapsOnto(l, n)) consider(`${l.text} ${n.text}`, union(l, n), l.h);
  }
  return found;
}

// The offered cards' names are the same size and lined up in one row.
function pickOfferRow(found) {
  const kept = [];
  for (const f of found.slice().sort((a, b) => b.score - a.score || b.lineH - a.lineH)) {
    if (!kept.some((k) => overlaps(k.rect, f.rect))) kept.push(f);
  }
  let best = [];
  let bestNames = 0;
  for (const f of kept) {
    const row = kept.filter((g) => Math.abs(g.rect.y - f.rect.y) <= Math.max(f.lineH, g.lineH) * 1.5
      && Math.abs(g.lineH - f.lineH) <= Math.max(4, f.lineH * 0.4));
    const names = new Set(row.map((r) => r.name)).size;
    if (names > bestNames) { best = row; bestNames = names; }
  }
  return best.sort(byX);
}

// Which 3- or 4-card layout do these names fit? Tries every pair of readable names in
// every pair of card positions; the cards must be centered on `area` (the game).
// Returns { size, pitch, cards } with the names that sit on a card, or null.
function fitLayout(cards, area) {
  const known = cards.filter((c) => !c.unknown).sort(byX);
  if (known.length < 2) return null;
  const middle = area.x + area.w / 2;
  let best = null;
  for (let a = 0; a < known.length; a++) {
    for (let b = a + 1; b < known.length; b++) {
      const xa = centerX(known[a].rect);
      const dx = centerX(known[b].rect) - xa;
      const h = (lineOf(known[a]) + lineOf(known[b])) / 2;
      for (let size = MIN_CARDS; size <= MAX_CARDS; size++) {
        for (let i = 0; i < size; i++) {
          for (let j = i + 1; j < size; j++) {
            const pitch = dx / (j - i);
            if (pitch < h * 15 || pitch > h * 35) continue; // cards are ~20 name-heights apart
            const first = xa - i * pitch;
            const off = Math.abs(first + ((size - 1) / 2) * pitch - middle);
            if (off > Math.max(area.w * 0.015, h)) continue;
            // Every name on its own card, within a fifth of the card spacing.
            const bySlot = new Map();
            for (const c of cards) {
              const slot = Math.round((centerX(c.rect) - first) / pitch);
              const miss = Math.abs(centerX(c.rect) - first - slot * pitch);
              if (slot < 0 || slot >= size || miss > pitch * 0.2) continue;
              const old = bySlot.get(slot);
              if (!old || (old.unknown && !c.unknown)) bySlot.set(slot, c);
            }
            const on = [...bySlot.values()];
            const score = knownCount(on) * 100 + on.length * 10 - (size - on.length) - off / area.w;
            if (!best || score > best.score) best = { score, size, pitch, first, cards: on.sort(byX) };
          }
        }
      }
    }
  }
  return best;
}

// Best vocabulary name for text we already believe is a card title.
function looseMatch(text, vocab) {
  const k = norm(text);
  if (k.length < 3) return null;
  let best = null;
  let bestS = 0;
  let second = 0;
  for (const v of vocab) {
    const s = similarity(k, v.key, 0.4);
    if (s > bestS) { second = bestS; best = v; bestS = s; } else if (s > second) second = s;
  }
  return best && bestS >= 0.5 && bestS - second >= 0.1 ? best.name : null;
}

// Text in a card's name spot -> a card (with the wrapped second line, if any).
function readSpot(l, lines, vocab) {
  const one = { x: l.x, y: l.y, w: l.w, h: l.h };
  const next = lines.find((n) => wrapsOnto(l, n));
  if (next) {
    const both = looseMatch(`${l.text} ${next.text}`, vocab);
    if (both) return { name: both, rect: union(one, next), read: `${l.text} ${next.text}`, lineH: l.h };
  }
  const guess = looseMatch(l.text, vocab);
  return guess
    ? { name: guess, rect: one, read: l.text, lineH: l.h }
    : { name: l.text.trim(), rect: one, read: l.text, lineH: l.h, unknown: true };
}

// The offered cards, left to right. Strict matches first; then other text of the same
// size in the same row (a misread like "Den" for "Deft", a freshly rerolled card, or a
// name metasrc doesn't know). `hints`: the cards shown after the last scan. `area`: the
// game's rectangle. Returns { cards, size, strict }; size is 3 or 4 (0 = not known).
function readCards(lines, vocab, area, hints = []) {
  const strict = pickOfferRow(matchLines(lines, vocab));
  const none = { cards: [], size: 0, strict: strict.length };
  if (!strict.length) return none; // no name read at all: not an offer screen (or it closed)
  const row = strict.map((f) => ({ name: f.name, rect: f.rect, read: f.text, lineH: f.lineH }));
  const free = (rect) => row.every((r) => !sameSpot(r, rect));

  // 1. Where a card's name was a moment ago (catches the new name after a reroll).
  const anchored = strict.some((s) => hints.some((c) => sameSpot(c, s.rect)));
  if (anchored) {
    for (const h of hints) {
      if (!free(h.rect)) continue;
      const spot = lines.filter((l) => atSpot(l, h)).sort((a, b) => Math.abs(a.y - h.rect.y) - Math.abs(b.y - h.rect.y))[0];
      if (spot) row.push(readSpot(spot, lines, vocab));
    }
  }
  // 2. Same-size text in the same row as the names we did read.
  const { lineH: h, rect: { y } } = row[0];
  for (const l of lines) {
    if (Math.abs(l.y - y) > h * 0.6 || Math.abs(l.h - h) > Math.max(3, h * 0.3)) continue;
    if (norm(l.text).length < 3 || l.text.length > 32) continue;
    if (!row.every((r) => Math.abs(centerX(r.rect) - centerX(l)) > Math.max(r.rect.w, l.w) * 0.8)) continue;
    row.push(readSpot(l, lines, vocab));
  }

  // 3. Two readable names have to sit where cards sit. One name is enough only when it's
  // exactly where a card of the offer we're already showing has its name.
  const fit = fitLayout(row, area);
  if (fit) return { cards: fit.cards, size: fit.size, strict: strict.length };
  if (anchored) return { cards: row.filter((r) => hints.some((c) => sameSpot(c, r.rect))).sort(byX), size: 0, strict: strict.length };
  return none;
}

module.exports = {
  MIN_CARDS, MAX_CARDS, norm, levenshtein, makeVocabulary, matchLines, pickOfferRow, fitLayout, readCards, sameSpot, overlaps, knownCount, byX,
};
