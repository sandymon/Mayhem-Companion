// What to buy next: the recommended build order, minus what you own, against your gold.
// Pure logic (no Electron, no network), so it can be tested on its own.

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// The client's item list (863 long entries) -> only what's needed here.
function makeItemBook(list) {
  const book = new Map();
  for (const i of list || []) {
    book.set(i.id, {
      id: i.id,
      key: norm(i.name),
      name: i.name,
      price: i.price || 0, // to combine it once you have the parts
      total: i.priceTotal || 0,
      // Items that upgrade themselves (Tear items) name what they come from differently.
      from: (i.from && i.from.length ? i.from : [i.specialRecipe]).filter(Boolean),
      boots: (i.categories || []).includes('Boots'),
    });
  }
  return book;
}

// Some modes use their own copy of an item under another id: the name is the same.
const same = (book, a, b) => a === b || Boolean(book.get(a) && book.get(b) && book.get(a).key === book.get(b).key);

function isMadeFrom(book, id, part, depth = 0) {
  const item = book.get(id);
  return Boolean(item) && depth < 5 && item.from.some((f) => same(book, f, part) || isMadeFrom(book, f, part, depth + 1));
}

// Gold still needed for `id`. Parts you own are taken out of `pool` as they're used.
// `missing` collects every part that isn't owned.
function costOf(book, id, pool, missing) {
  const at = pool.findIndex((p) => same(book, p, id));
  if (at >= 0) { pool.splice(at, 1); return 0; }
  const item = book.get(id);
  if (!item) return 0;
  const known = item.from.filter((f) => book.has(f));
  const cost = known.length && item.price < item.total
    ? item.price + known.reduce((sum, f) => sum + costOf(book, f, pool, missing), 0)
    : item.total;
  missing.push({ id, name: item.name, cost });
  return cost;
}

// order: [{ itemId, name, icon }], owned: item ids in your six slots (one per copy).
// -> { gold, target: { name, icon, total, left }, buy: [{ name, cost }], next: [...], done }
function planBuys(order, owned, gold, book) {
  const pool = owned.filter((id) => book.has(id));
  const big = (id) => book.get(id).boots ? book.get(id).total >= 900 : book.get(id).total >= 2000;
  const todo = [];
  if (pool.filter(big).length < 6) {
    for (const it of order) {
      if (!book.has(it.itemId)) continue;
      const at = pool.findIndex((p) => same(book, p, it.itemId) || isMadeFrom(book, p, it.itemId)
        || (book.get(it.itemId).boots && book.get(p).boots && big(p)));
      if (at >= 0) pool.splice(at, 1);
      else todo.push(it);
    }
  }
  const money = Math.floor(gold);
  if (!todo.length) return { gold: money, target: null, buy: [], next: [], done: true };

  const [first] = todo;
  const parts = [];
  const left = costOf(book, first.itemId, pool.slice(), parts);
  const buy = [];
  if (left <= money) buy.push({ name: first.name, cost: left });
  else {
    // The priciest part you can afford, then the next one with what remains.
    let purse = money;
    const have = pool.slice();
    while (buy.length < 3) {
      const missing = [];
      costOf(book, first.itemId, have.slice(), missing);
      const pick = missing.filter((m) => m.id !== first.itemId && m.cost > 0 && m.cost <= purse).sort((a, b) => b.cost - a.cost)[0];
      if (!pick) break;
      // Its own parts are used up in it.
      costOf(book, pick.id, have, []);
      have.push(pick.id);
      purse -= pick.cost;
      buy.push({ name: pick.name, cost: pick.cost });
    }
  }
  return {
    gold: money,
    target: { name: first.name, icon: first.icon, total: book.get(first.itemId).total, left },
    buy,
    next: todo.slice(1, 5).map((t) => ({ name: t.name, icon: t.icon })),
    done: false,
  };
}

module.exports = { makeItemBook, planBuys, costOf };
