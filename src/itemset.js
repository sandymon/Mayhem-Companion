// Turns a scraped metasrc build into a League client item set and spell IDs.

const SPELL_IDS_BY_NAME = {
  cleanse: 1, exhaust: 3, flash: 4, ghost: 6, heal: 7, smite: 11, teleport: 12,
  clarity: 13, ignite: 14, barrier: 21, 'to the king!': 30, 'poro toss': 31, mark: 32,
};
const SPELL_IDS_BY_ICON = {
  SummonerBoost: 1, SummonerExhaust: 3, SummonerFlash: 4, SummonerHaste: 6, SummonerHeal: 7,
  SummonerSmite: 11, SummonerTeleport: 12, SummonerMana: 13, SummonerDot: 14, SummonerBarrier: 21,
  SummonerSnowball: 32,
};

function spellId(spell) {
  if (!spell) return null;
  const byName = SPELL_IDS_BY_NAME[String(spell.name || '').toLowerCase()];
  if (byName) return byName;
  const file = (String(spell.icon || '').match(/\/(Summoner\w+)\.png$/) || [])[1];
  return (file && SPELL_IDS_BY_ICON[file]) || null;
}

function recommendedSpellIds(build) {
  const rec = build && build.spells && build.spells.recommended;
  if (!rec || rec.length < 2) return null;
  const ids = rec.slice(0, 2).map(spellId);
  return ids.every(Boolean) ? ids : null;
}

// A stable UUID-shaped id per champion, so importing again replaces our old set
// instead of adding another copy. Your own item sets are never touched.
function itemSetUid(championId) {
  return `6d617968-656d-4000-8000-${String(championId).padStart(12, '0')}`;
}

const OWN_UID = itemSetUid(0).slice(0, 24); // every set this app made starts with this

// League refuses the whole list once it passes 64 KB, and one set per champion played gets
// there. So the oldest sets made by this app go first, leaving some room for other apps.
// Sets made by you or by other apps are never removed.
const MAX_LIST_BYTES = 57000;
function withItemSet(sets, itemSet) {
  const next = [itemSet, ...sets.filter((s) => s.uid !== itemSet.uid)];
  const bytes = () => Buffer.byteLength(JSON.stringify(next));
  while (bytes() > MAX_LIST_BYTES) {
    const oldest = next.findLastIndex((s, i) => i > 0 && String(s.uid).startsWith(OWN_UID));
    if (oldest < 1) break;
    next.splice(oldest, 1);
  }
  return next;
}

function buildItemSet(champion, build) {
  const entry = (it, count) => ({ id: String(it.itemId), count: count || it.count || 1 });
  const withIds = (list) => list.filter((it) => it && it.itemId);
  const tierNote = (list) => {
    const tiers = [...new Set(list.map((x) => x.tier).filter(Boolean))];
    return tiers.length ? ` (${tiers.join('/')})` : '';
  };
  const blocks = [];

  (build.startingItems || []).slice(0, 2).forEach((row, i) => {
    const items = withIds(row.items).map((it) => entry(it));
    if (items.length) blocks.push({ type: `${i === 0 ? 'Starting items' : 'Alt start'} (${row.tier})`, items });
  });

  const first = (build.buildOrder || [])[0];
  if (first && withIds(first.components).length) {
    blocks.push({ type: `First item path: ${first.item.name}`, items: withIds([...first.components, first.item]).map((it) => entry(it, 1)) });
  }

  const order = withIds((build.buildOrder || []).map((b) => b.item));
  if (order.length) blocks.push({ type: 'Full build order', items: order.map((it) => entry(it, 1)) });
  else if (withIds(build.core || []).length) blocks.push({ type: 'Core items', items: withIds(build.core).map((it) => entry(it, 1)) });

  for (const s of build.slotOptions || []) {
    const opts = withIds(s.options);
    if (opts.length) blocks.push({ type: `Slot ${s.slot} options${tierNote(opts)}`, items: opts.map((it) => entry(it, 1)) });
  }
  if (withIds(build.boots || []).length) blocks.push({ type: 'Boots', items: withIds(build.boots).map((it) => entry(it, 1)) });
  if (withIds(build.elixirs || []).length) blocks.push({ type: 'Elixirs', items: withIds(build.elixirs).map((it) => entry(it, 1)) });

  return {
    title: `Mayhem ${champion.name} - metasrc ${build.patch || ''}`.trim(),
    uid: itemSetUid(champion.id),
    type: 'custom',
    map: 'any',
    mode: 'any',
    associatedChampions: [champion.id],
    associatedMaps: [],
    preferredItemSlots: [],
    sortrank: 0,
    startedFrom: 'blank',
    blocks: blocks.map((b) => ({ hideIfSummonerSpell: '', showIfSummonerSpell: '', ...b })),
  };
}

module.exports = { buildItemSet, withItemSet, recommendedSpellIds, spellId };
