// Functions that run INSIDE a metasrc.com page (via webContents.executeJavaScript).
// They must be self-contained: no closures over anything in this file.

function buildPageStatus() {
  const title = document.title || '';
  if (/just a moment|attention required|verify you are human/i.test(title)
    || document.querySelector('#challenge-form, #challenge-stage, .cf-turnstile, #cf-wrapper')) return 'challenge';
  if (/not found|404/i.test(title)) return 'notfound';
  const heads = [...document.querySelectorAll('main h2')].map((h) => h.textContent);
  if (heads.some((h) => /Augments/i.test(h)) && heads.some((h) => /Item/i.test(h))) return 'ready';
  return document.readyState === 'complete' ? 'loaded' : 'loading';
}

function tierListStatus() {
  const title = document.title || '';
  if (/just a moment|attention required|verify you are human/i.test(title)
    || document.querySelector('#challenge-form, #challenge-stage, .cf-turnstile, #cf-wrapper')) return 'challenge';
  if (document.querySelector('.ChampionTierlist section a[href*="/champions/"] img')) return 'ready';
  return document.readyState === 'complete' ? 'loaded' : 'loading';
}

function extractBuildPage() {
  const TIER = /^(S\+|S|A|B|C|D|F)$/;
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const main = document.querySelector('main') || document.body;
  const abs = (src) => { try { return new URL(src, location.href).href.split('?')[0]; } catch { return ''; } };

  const imgInfo = (img) => {
    const icon = abs(img.getAttribute('src') || img.dataset.src || '');
    const m = icon.match(/\/items\/[^/]*?-(\d+)\.png$/);
    const box = img.parentElement && img.parentElement.parentElement;
    const countText = box ? box.textContent.trim() : '';
    return {
      name: img.alt || '',
      icon,
      itemId: m ? Number(m[1]) : null,
      count: /^\d+$/.test(countText) ? Number(countText) : 1,
    };
  };

  // Each h2 sits in a <header>; the header's parent is the widget section.
  const sections = [...main.querySelectorAll('h2')].map((h) => {
    const header = h.closest('header');
    if (!header || !header.parentElement) return null;
    const sec = header.parentElement;
    const body = [...sec.children].filter((c) => c !== header);
    const labels = body
      .flatMap((b) => [...b.querySelectorAll('span,strong,div')])
      .filter((e) => e.children.length === 0 && TIER.test(e.textContent.trim()));
    const used = new Set();
    const rows = [];
    for (const t of labels) {
      if (used.has(t)) continue;
      // Climb from the tier label to the smallest box that also holds the icons.
      let a = t;
      while (a && a !== sec && !a.querySelector('img')) a = a.parentElement;
      if (!a || a === sec) continue;
      labels.filter((l) => a.contains(l)).forEach((l) => used.add(l));
      rows.push({ tier: t.textContent.trim(), entries: [...a.querySelectorAll('img')].map(imgInfo) });
    }
    const images = body.flatMap((b) => [...b.querySelectorAll('img')]).map(imgInfo);
    return { title: clean(h.textContent), rows, images, el: sec };
  }).filter(Boolean);

  const find = (re) => sections.find((s) => re.test(s.title));
  const isCoin = (im) => /gold coin/i.test(im.name) || /\/coin\.png$/.test(im.icon);
  const groupByCoins = (images) => {
    const groups = [];
    let cur = [];
    for (const im of images) {
      if (isCoin(im)) { if (cur.length) groups.push(cur); cur = []; } else cur.push(im);
    }
    if (cur.length) groups.push(cur);
    return groups;
  };
  const item = (e) => ({ name: e.name, icon: e.icon, itemId: e.itemId, count: e.count });

  // ---- Header info ----
  const mainText = main.innerText || '';
  const h1 = document.querySelector('h1');
  const champName = clean(h1 ? h1.textContent : '').replace(/\s+ARAM: Mayhem Build.*$/i, '').replace(/\s+Build.*$/i, '');
  const champImg = [...main.querySelectorAll('header img, article img')].find((i) => i.alt === champName);
  const tierMatch = mainText.match(/Tier:\s*(S\+|[SABCDF])(?!\w)/);
  const gamesMatch = mainText.match(/Games:\s*([\d,]+)/);
  const patchMatch = (document.title.match(/(\d+\.\d+)/) || mainText.match(/Patch\s+(\d+\.\d+)/) || []);

  // ---- Augments ----
  let augmentList = [];
  const json = [...document.querySelectorAll('script[type="application/json"]')]
    .find((s) => /_row_data$/.test(s.id) && s.textContent.includes('"augment-'));
  if (json) {
    try {
      augmentList = JSON.parse(json.textContent).map((r) => ({
        id: r.key,
        name: (r.displays && r.displays.name) || r.title,
        rarity: (r.displays && r.displays.rarity) || '',
        tier: (r.displays && r.displays.tier) || r.subtitle || '',
        icon: abs(r.image || ''),
      }));
    } catch { augmentList = []; }
  }
  const augByName = new Map(augmentList.map((a) => [a.name.toLowerCase(), a]));
  const augEntry = (row) => {
    const e = row.entries[0] || {};
    const known = augByName.get((e.name || '').toLowerCase());
    return { name: e.name, icon: e.icon || (known && known.icon) || '', tier: row.tier, rarity: known ? known.rarity : '' };
  };
  const augSections = sections.filter((s) => /Augments$/i.test(s.title));
  const topByRarity = augSections[0] ? augSections[0].rows.map(augEntry) : [];
  const topOverall = augSections[1] ? augSections[1].rows.map(augEntry) : [];

  // ---- Summoner spells ----
  const spellSec = find(/^Summoner Spells$/i);
  const spells = spellSec && spellSec.rows.length ? {
    recommended: spellSec.rows[0].entries.map((e) => ({ name: e.name, icon: e.icon })),
    tier: spellSec.rows[0].tier,
    alternatives: spellSec.rows.slice(1).map((r) => ({ name: (r.entries[0] || {}).name, icon: (r.entries[0] || {}).icon, tier: r.tier })),
  } : null;

  // ---- Items ----
  const startSec = find(/^Starting Items$/i);
  const startingItems = startSec ? startSec.rows.map((r) => ({ tier: r.tier, items: r.entries.map(item) })) : [];

  const orderSec = find(/Item Build Order/i);
  const buildOrder = orderSec
    ? groupByCoins(orderSec.images).map((g) => ({ item: item(g[g.length - 1]), components: g.slice(0, -1).map(item) }))
    : [];

  const itemsSec = sections.find((s) => /Items$/i.test(s.title) && !/^Starting Items$/i.test(s.title));
  const itemGroups = itemsSec ? groupByCoins(itemsSec.images) : [];
  const core = itemGroups.length ? itemGroups[0].map(item) : buildOrder.slice(0, 3).map((b) => b.item);

  const slotOptions = sections
    .filter((s) => /^Slot \d Item Options$/i.test(s.title))
    .map((s) => ({
      slot: Number(s.title.match(/\d/)[0]),
      options: s.rows.map((r) => ({ ...item(r.entries[0] || {}), tier: r.tier })),
    }));
  const rowsAsItems = (s) => (s ? s.rows.map((r) => ({ ...item(r.entries[0] || {}), tier: r.tier })) : []);
  const boots = rowsAsItems(find(/Boots$/i));
  const elixirs = rowsAsItems(find(/^Elixirs$/i));

  // ---- Skill order ----
  const skillSec = find(/Skill Order$/i);
  let skillOrder = [];
  let skillPriority = [];
  if (skillSec) {
    const table = skillSec.el.querySelector('.legacy-skill-order-table') || skillSec.el;
    const rows = [...table.querySelectorAll(':scope > div')].filter((r) => r.children.length >= 19);
    const levels = new Array(18).fill(null);
    for (const row of rows) {
      [...row.children].slice(1, 19).forEach((cell, i) => {
        const mark = cell.querySelector('[class*="text-lol-skill-"]');
        const k = mark && (String(mark.className).match(/text-lol-skill-([QWER])/) || [])[1];
        if (k) levels[i] = k;
      });
    }
    skillOrder = levels.some(Boolean) ? levels : [];
    // textContent, not innerText: the priority row is hidden by CSS in narrow windows.
    const text = skillSec.el.textContent || '';
    const pm = text.match(/Priority\s*([QWER](?:\s*>\s*[QWER])+)/);
    const sentence = text.match(/prioritize\s+([QWER]),\s*followed by\s+([QWER]),\s*and finally\s+([QWER])/i);
    skillPriority = pm ? pm[1].split(/\s*>\s*/) : sentence ? sentence.slice(1, 4) : [];
  }

  return {
    url: location.href,
    champion: { name: champName, icon: champImg ? abs(champImg.getAttribute('src')) : '' },
    patch: patchMatch[1] || '',
    tier: tierMatch ? tierMatch[1] : '',
    games: gamesMatch ? gamesMatch[1] : '',
    spells,
    startingItems,
    core,
    buildOrder,
    slotOptions,
    boots,
    elixirs,
    skillOrder,
    skillPriority,
    augments: { topByRarity, topOverall, all: augmentList },
    fetchedAt: Date.now(),
  };
}

function extractTierList() {
  const out = [];
  const seen = new Set();
  document.querySelectorAll('.ChampionTierlist section').forEach((sec) => {
    const header = sec.querySelector('header');
    const m = (header ? header.textContent : '').match(/^\s*(S\+|[SABCDF])(?=\s*Tier)/);
    const tier = m ? m[1] : '';
    sec.querySelectorAll('a[href*="/champions/"]').forEach((a) => {
      const img = a.querySelector('img');
      const slug = (a.getAttribute('href').match(/champions\/([^/?#]+)/) || [])[1];
      if (!img || !slug || seen.has(slug)) return;
      seen.add(slug);
      out.push({ slug, name: img.alt, tier, icon: new URL(img.getAttribute('src'), location.href).href.split('?')[0] });
    });
  });
  const patch = (document.title.match(/(\d+\.\d+)/) || [])[1] || '';
  return { patch, champions: out, fetchedAt: Date.now() };
}

function augmentTierListStatus() {
  const title = document.title || '';
  if (/just a moment|attention required|verify you are human/i.test(title)
    || document.querySelector('#challenge-form, #challenge-stage, .cf-turnstile, #cf-wrapper')) return 'challenge';
  if (document.querySelector('[data-ssf-target="item"][data-name] img')) return 'ready';
  return document.readyState === 'complete' ? 'loaded' : 'loading';
}

function extractAugmentTierList() {
  const RARITY = { 0: 'Silver', 1: 'Silver', 2: 'Gold', 3: 'Prismatic' };
  const out = [];
  const seen = new Set();
  document.querySelectorAll('[data-ssf-target="item"][data-name]').forEach((el) => {
    const name = el.getAttribute('data-name');
    if (!name || seen.has(name)) return;
    // The innermost section's header says the tier ("S+ Tier").
    const sec = el.closest('section');
    const header = sec && sec.querySelector('header, h2, h3');
    const m = (header ? header.textContent : '').match(/^\s*(S\+|[SABCDF])(?=\s*Tier)/);
    const img = el.querySelector('img');
    seen.add(name);
    out.push({
      name,
      rarity: RARITY[el.getAttribute('data-rarity')] || '',
      tier: m ? m[1] : '',
      icon: img ? new URL(img.getAttribute('src'), location.href).href.split('?')[0] : '',
    });
  });
  const patch = (document.title.match(/(\d+\.\d+)/) || [])[1] || '';
  return { patch, augments: out, fetchedAt: Date.now() };
}

module.exports = {
  buildPageStatus, tierListStatus, augmentTierListStatus,
  extractBuildPage, extractTierList, extractAugmentTierList,
};
