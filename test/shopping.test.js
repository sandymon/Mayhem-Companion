// What to buy next, with real item prices and recipes (test/items.json, from the client).
const test = require('node:test');
const assert = require('node:assert');
const { makeItemBook, planBuys } = require('../src/shopping');
const { withItemSet, buildItemSet } = require('../src/itemset');

const list = require('./items.json');
const book = makeItemBook(list);
const total = (id) => book.get(id).total;
const order = [3084, 3111, 3065, 3075, 3119, 6665].map((itemId) => ({ itemId, name: book.get(itemId).name, icon: '' }));
const [HEARTSTEEL, MERCS, , , WINTERS] = order.map((o) => o.itemId);

test('nothing owned: the whole price is left, and the priciest affordable part is suggested', () => {
  const p = planBuys(order, [], 1000.9, book);
  assert.equal(p.gold, 1000);
  assert.equal(p.target.name, 'Heartsteel');
  assert.equal(p.target.left, total(HEARTSTEEL));
  assert.ok(p.buy.length >= 1 && p.buy.reduce((s, b) => s + b.cost, 0) <= 1000);
  assert.equal(p.next.length, 4);
});

test('parts you own come off the price', () => {
  const belt = list.find((i) => i.name === "Giant's Belt");
  assert.equal(planBuys(order, [belt.id, 2003], 0, book).target.left, total(HEARTSTEEL) - belt.priceTotal);
});

test('two copies of a part are not counted for one', () => {
  const ruby = list.find((i) => i.name === 'Ruby Crystal');
  const one = planBuys(order, [ruby.id], 0, book).target.left;
  assert.ok(planBuys(order, [ruby.id, ruby.id, ruby.id, ruby.id, ruby.id], 0, book).target.left >= total(HEARTSTEEL) - 5 * ruby.priceTotal);
  assert.equal(one, total(HEARTSTEEL) - ruby.priceTotal);
});

test('enough gold: buy the item itself', () => {
  assert.deepEqual(planBuys(order, [], 9000, book).buy, [{ name: 'Heartsteel', cost: total(HEARTSTEEL) }]);
});

test('finished items are skipped, in any order', () => {
  assert.equal(planBuys(order, [MERCS, HEARTSTEEL], 0, book).target.name, 'Spirit Visage');
  assert.equal(planBuys(order, [MERCS], 0, book).target.name, 'Heartsteel');
});

test('other finished boots count as the boots of the build, plain Boots do not', () => {
  assert.equal(planBuys(order, [HEARTSTEEL, 3047], 0, book).target.name, 'Spirit Visage');
  const p = planBuys(order, [HEARTSTEEL, 1001], 0, book);
  assert.equal(p.target.name, "Mercury's Treads");
  assert.equal(p.target.left, total(MERCS) - total(1001));
});

test("an item that upgraded itself counts (Winter's Approach became Fimbulwinter)", () => {
  assert.ok(!planBuys(order, [3121], 0, book).next.some((n) => n.name === book.get(WINTERS).name));
});

test('six finished items, or the whole build: done', () => {
  assert.ok(planBuys(order, order.map((o) => o.itemId), 500, book).done);
  assert.ok(planBuys(order, [3089, 3135, 4633, 4629, 3020, 3065], 500, book).done);
});

test('unknown items change nothing', () => {
  assert.equal(planBuys(order, [999999], 0, book).target.left, total(HEARTSTEEL));
  assert.ok(planBuys([{ itemId: 999999, name: 'x' }], [], 0, book).done);
});

test('the item set list stays under the size League accepts, and only our oldest sets go', () => {
  const item = { itemId: 3084, name: 'Heartsteel' };
  const build = { patch: '1', slotOptions: Array(20).fill({ slot: 4, options: Array(6).fill(item) }) };
  const mine = (id) => buildItemSet({ id, name: `C${id}` }, build);
  const theirs = Array.from({ length: 5 }, (_, i) => ({ ...mine(1), uid: `someone-else-${i}` }));
  let sets = theirs;
  for (let id = 1; id <= 60; id++) sets = withItemSet(sets, mine(id));
  assert.ok(Buffer.byteLength(JSON.stringify(sets)) <= 57000);
  assert.equal(sets[0].associatedChampions[0], 60);
  for (const t of theirs) assert.ok(sets.includes(t));
  const ours = sets.filter((s) => !theirs.includes(s)).map((s) => s.associatedChampions[0]);
  assert.deepEqual(ours, Array.from({ length: ours.length }, (_, i) => 60 - i));
  assert.equal(withItemSet(sets, mine(60)).length, sets.length);
});
