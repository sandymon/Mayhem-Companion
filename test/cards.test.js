const test = require('node:test');
const assert = require('node:assert');
const { makeVocabulary, readCards, levenshtein, matchLines } = require('../src/cards');
const real = require('./real-offers.json');

const vocab = makeVocabulary(real.names);
const area = real.area;
const line = (text, cx, y, h = 21, w = Math.round(text.length * 12.5)) => ({ text, x: Math.round(cx - w / 2), y, w, h });
const names = (r) => r.cards.map((c) => (c.unknown ? `?${c.name}` : c.name));
const HUD = [
  { text: 'Gold / min', x: 1258, y: 152, w: 69, h: 12 }, { text: 'Shop[P]', x: 129, y: 471, w: 62, h: 15 },
  { text: 'BACK IN', x: 1250, y: 982, w: 75, h: 17 }, { text: 'Damage', x: 1743, y: 623, w: 54, h: 14 },
];

test('reads every 3-card offer seen in real games', () => {
  for (const offer of real.offers) {
    const r = readCards([...HUD, ...offer.map((o) => ({ ...o, text: o.name }))], vocab, area);
    assert.deepStrictEqual(names(r), offer.map((o) => o.name));
    assert.strictEqual(r.size, 3);
  }
});

const FOUR = ['Weapon of Destiny', 'Deft', 'No Mana, No Problem', 'Jeweled Gauntlet'];
for (const pitch of [490, 420, 360]) {
  const at = (i) => 1280 + (i - 1.5) * pitch;
  test(`reads a 4-card offer (cards ${pitch}px apart)`, () => {
    const r = readCards([...HUD, ...FOUR.map((n, i) => line(n, at(i), 580))], vocab, area);
    assert.deepStrictEqual(names(r), FOUR);
    assert.strictEqual(r.size, 4);
  });
  test(`knows a 4-card offer is missing a card (${pitch}px)`, () => {
    for (let gone = 0; gone < 4; gone++) {
      const r = readCards(FOUR.map((n, i) => line(n, at(i), 580)).filter((_, i) => i !== gone), vocab, area);
      assert.deepStrictEqual(names(r), FOUR.filter((_, i) => i !== gone));
      assert.strictEqual(r.size, 4, `card ${gone} missing`);
    }
  });
}

test('a rerolled 4th card is read in its old spot', () => {
  const at = (i) => 1280 + (i - 1.5) * 420;
  const before = readCards(FOUR.map((n, i) => line(n, at(i), 580)), vocab, area).cards;
  const now = ['Weapon of Destiny', 'Deft', 'No Mana, No Problem', 'Ethereal Weapom'].map((n, i) => line(n, at(i), 580));
  assert.deepStrictEqual(names(readCards(now, vocab, area, before)), ['Weapon of Destiny', 'Deft', 'No Mana, No Problem', 'Ethereal Weapon']);
});

test('a card with an unknown name still shows up', () => {
  const r = readCards([line('Typhoon', 790, 580), line('Brand New Thing', 1280, 580), line('FireFox', 1770, 580)], vocab, area);
  assert.deepStrictEqual(names(r), ['Typhoon', '?Brand New Thing', 'FireFox']);
});

test('one readable name counts only at a spot already showing', () => {
  const before = readCards([line('Typhoon', 790, 580), line('Deft', 1280, 580), line('FireFox', 1770, 580)], vocab, area).cards;
  assert.deepStrictEqual(names(readCards([line('FireFox', 1770, 580)], vocab, area)), []);
  assert.deepStrictEqual(names(readCards([line('FireFox', 1770, 580)], vocab, area, before)), ['FireFox']);
});

test('ignores augment names that are not on cards (all seen in real games)', () => {
  const tooltip = [{ text: '- Weapon of Destiny', x: 1385, y: 745, w: 238, h: 26 }, { text: '- The Collector', x: 1632, y: 745, w: 176, h: 19 },
    { text: 'Sells for: • 2100 (70%)', x: 1953, y: 744, w: 266, h: 28 }];
  assert.deepStrictEqual(names(readCards(tooltip, vocab, area)), []);
  const otherApp = [{ text: 'Circle of Death', x: 1299, y: 326, w: 79, h: 10 }, { text: 'Tank Engine', x: 1422, y: 326, w: 65, h: 12 },
    { text: 'Witchful Thinking', x: 1547, y: 326, w: 79, h: 10 }];
  assert.deepStrictEqual(names(readCards(otherApp, vocab, area)), []);
  const shop = [{ text: 'DOOM', x: 1041, y: 652, w: 44, h: 17 }, { text: 'Invulnerability', x: 1244, y: 659, w: 145, h: 24 }];
  assert.deepStrictEqual(names(readCards(shop, vocab, area)), []);
});

test('edit distance matches a plain implementation', () => {
  const plain = (a, b) => { const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]); for (let j = 0; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return d[a.length][b.length]; };
  let seed = 7; const rnd = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const word = () => Array.from({ length: 1 + rnd(18) }, () => 'abcde'[rnd(5)]).join('');
  for (let i = 0; i < 4000; i++) { const a = word(); const b = word(); const real2 = plain(a, b); assert.strictEqual(levenshtein(a, b), real2); const m = rnd(8); assert.strictEqual(levenshtein(a, b, m) <= m, real2 <= m); }
});

test('strict matching keeps short names exact', () => {
  assert.strictEqual(matchLines([line('Den', 790, 580)], vocab).length, 0);
  assert.strictEqual(matchLines([line('Deft', 790, 580)], vocab)[0].name, 'Deft');
});
