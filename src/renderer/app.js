/* global window, document */
const api = window.mayhem;

const S = {
  lcu: null,
  view: null,
  tierList: null,
  settings: {},
  tab: 'build',
  offer: null,
  augQuery: '',
  augRarity: 'all',
  lastPhase: null,
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const TIER_RANK = { 'S+': 0, S: 1, A: 2, B: 3, C: 4, D: 5, F: 6 };
const rank = (t) => (t in TIER_RANK ? TIER_RANK[t] : 9);
const rarityKey = (r) => String(r || '').toLowerCase();

const PHASES = {
  None: 'Connected',
  Lobby: 'In lobby',
  Matchmaking: 'In queue',
  ReadyCheck: 'Match found',
  ChampSelect: 'Champion select',
  GameStart: 'Loading into game',
  InProgress: 'In game',
  Reconnect: 'Reconnecting',
  WaitingForStats: 'Game over',
  PreEndOfGame: 'Game over',
  EndOfGame: 'Post-game',
};

// ---------- small HTML helpers ----------

function tierBadge(t, cls = '') {
  if (!t) return '';
  return `<span class="tier t-${esc(String(t).toLowerCase().replace('+', 'plus'))} ${cls}">${esc(t)}</span>`;
}

function ico(src, name, cls = '', extra = '') {
  const initial = esc(String(name || '?').trim().charAt(0) || '?');
  return `<span class="ico ${cls} ${src ? '' : 'broken'}" title="${esc(name)}" data-initial="${initial}">`
    + `${src ? `<img src="${esc(src)}" alt="">` : ''}${extra}</span>`;
}

function card(title, right, body) {
  return `<section class="card"><h3><span>${title}</span>${right || ''}</h3>${body}</section>`;
}

function tierFor(name) {
  const list = (S.tierList && S.tierList.champions) || [];
  const n = norm(name);
  return list.find((c) => norm(c.name) === n) || null;
}

// ---------- status bar ----------

function renderStatus() {
  const l = S.lcu;
  const dot = $('clientDot');
  const text = $('clientText');
  dot.className = 'dot';
  if (!l || !l.connected) {
    text.textContent = 'League is not open';
    $('status').title = 'Connects as soon as League is open';
    return;
  }
  dot.classList.add(l.phase === 'ChampSelect' || l.phase === 'InProgress' ? 'busy' : 'on');
  const parts = [PHASES[l.phase] || l.phase];
  if (l.queue && l.queue.name) parts.push(l.queue.name);
  text.textContent = parts.join(' · ');
  $('status').title = text.textContent;
}

// ---------- main content ----------

function render() {
  renderStatus();
  const active = document.activeElement;
  const keepFocus = active && active.id === 'augSearch' ? [active.selectionStart, active.selectionEnd] : null;

  const v = S.view;
  const c = $('content');
  const tabs = v && v.champion && v.build ? tabList(v.build) : [];
  if (tabs.length && !tabs.some((t) => t.key === S.tab)) S.tab = 'build';
  renderTabs(tabs);
  $('refreshBtn').classList.toggle('spin', Boolean(v && v.status === 'loading'));
  if (!v || !v.champion) {
    c.innerHTML = offerCard() + emptyHtml();
    return;
  }

  let body = queueNotice();
  if (v.status === 'error') {
    body += `<div class="notice error">Couldn't load the build: ${esc(v.error)} `
      + '<button class="link-btn" data-act="refresh">Try again</button></div>';
  }
  if (v.status === 'loading' && !v.build) body += '<div class="skeleton"></div><div class="skeleton"></div>';
  if (v.build) body += tabBody(v.build);
  c.innerHTML = `${offerCard()}<div class="layout"><aside class="rail">${champHeader(v)}${v.build ? railHtml(v.build) : ''}</aside><div class="body">${body}</div></div>`;

  if (keepFocus) {
    const input = $('augSearch');
    if (input) { input.focus(); input.setSelectionRange(keepFocus[0], keepFocus[1]); }
  }
}

function emptyHtml() {
  const connected = S.lcu && S.lcu.connected;
  const top = ((S.tierList && S.tierList.champions) || []).filter((c) => c.tier === 'S+').slice(0, 20);
  return `<div class="empty">
      <div class="big">${connected ? 'Waiting for champion select' : 'League client not running'}</div>
      <div>${connected
        ? 'Queue up for ARAM: Mayhem. Your build shows up here as soon as you get a champion.'
        : 'Start League of Legends and this window connects by itself. You can still look up any champion above.'}</div>
    </div>
    ${top.length ? card('Best ARAM: Mayhem champions right now', tierBadge('S+'),
      `<div class="top-picks">${top.map((c) => `<button class="top-pick" data-act="lookup" data-name="${esc(c.name)}">${ico(c.icon, c.name)}<span class="nm">${esc(c.name)}</span></button>`).join('')}</div>`) : ''}`;
}

// The augments the game is offering right now (read from the screen), best one marked.
function offerCard() {
  const o = S.offer;
  if (!o || !o.items.length) return '';
  const best = o.items.find((a) => a.best);
  const sameTier = best ? o.items.filter((a) => a.tier === best.tier).length : 0;
  const head = best
    ? `Pick <b>${esc(best.name)}</b>${o.champion ? ` for ${esc(o.champion)}` : ''}`
      + (sameTier > 1 ? ` <span class="muted small">· close call, ${sameTier} are ${esc(best.tier)}</span>` : '')
    : 'No metasrc rating for these augments';
  return `<section class="offer">
      <div class="offer-head">${head}</div>
      <div class="offer-items n${o.items.length}">${o.items.map((a) => `
        <div class="offer-item ${a.best ? 'best' : ''}">
          ${ico(a.icon, a.name, 'lg')}
          <div class="info">
            <div class="nm" title="${esc(a.name)}">${esc(a.name)}</div>
            <div class="src">${a.best ? '<span class="pick-tag">BEST PICK</span>' : a.source === 'champion' ? esc(a.rarity || '') : esc(a.source)}</div>
          </div>
          ${a.tier ? tierBadge(a.tier, 'big') : '<span class="tier big">?</span>'}
        </div>`).join('')}
      </div>
    </section>`;
}

function champHeader(v) {
  const b = v.build;
  const meta = [];
  if (b && b.patch) meta.push(`Patch ${esc(b.patch)}`);
  if (b && b.games) meta.push(`${esc(b.games)} games`);
  const l = S.lcu;
  const mine = l && l.connected && l.champion;
  const showBack = mine && v.source === 'manual' && norm(mine.name) !== norm(v.champion.name);
  return `<div class="champ">
      <div class="portrait">${v.champion.icon ? `<img src="${esc(v.champion.icon)}" alt="">` : ''}</div>
      <div class="info">
        <div class="name">${esc(v.champion.name)} ${b ? tierBadge(b.tier, 'big') : ''}</div>
        <div class="meta">${meta.join(' · ')}${v.status === 'loading' ? ' · loading…' : ''}</div>
        <div class="links">
          ${b ? `<a href="#" data-act="open" data-url="${esc(b.url)}">Open on metasrc ↗</a>` : ''}
          ${showBack ? `<a href="#" data-act="lookup" data-name="${esc(mine.name)}">Back to ${esc(mine.name)}</a>` : ''}
        </div>
      </div>
    </div>`;
}

function queueNotice() {
  const l = S.lcu;
  if (!l || !l.connected || !l.queue) return '';
  const inMatch = ['ChampSelect', 'GameStart', 'InProgress'].includes(l.phase);
  if (!inMatch || l.isMayhem) return '';
  return `<div class="notice">You're in ${esc(l.queue.name)}. These builds are for ARAM: Mayhem, and nothing is imported automatically in this queue.</div>`;
}

function showBench() {
  const l = S.lcu;
  return Boolean(l && l.connected && l.phase === 'ChampSelect' && (l.bench.length || l.team.length > 1));
}

function tabList(b) {
  const tabs = [{ key: 'build', label: 'Build' }, { key: 'augments', label: 'Augments', count: b.augments.all.length }];
  if (showBench()) tabs.push({ key: 'bench', label: 'Bench', count: S.lcu.bench.length });
  return tabs;
}

function renderTabs(tabs) {
  S.tabs = tabs.map((t) => t.key);
  const keys = S.hotkeys ? ` title="${esc(S.hotkeys.prevTab)} / ${esc(S.hotkeys.nextTab)} to switch"` : '';
  $('tabs').innerHTML = tabs.map((t) => `<button class="tab ${S.tab === t.key ? 'active' : ''}" role="tab" aria-selected="${S.tab === t.key}" data-act="tab" data-tab="${t.key}"${keys}>${t.label}${t.count ? `<span class="count">${t.count}</span>` : ''}</button>`).join('');
}

function setTab(key) {
  if (key === S.tab) return;
  S.tab = key;
  render();
  $('content').scrollTop = 0;
}

// Next or previous tab, going around at the ends.
function stepTab(dir) {
  const tabs = S.tabs || [];
  if (tabs.length > 1) setTab(tabs[(tabs.indexOf(S.tab) + dir + tabs.length) % tabs.length]);
}

function tabBody(b) {
  if (S.tab === 'augments') return augmentsTab(b);
  if (S.tab === 'bench') return benchTab();
  return buildTab(b);
}

// ---------- Build tab ----------

// Beside every tab: what you need once per game.
function railHtml(b) {
  const l = S.lcu;
  const connected = Boolean(l && l.connected);
  const inSelect = connected && l.phase === 'ChampSelect';
  let h = '';
  if (b.spells && b.spells.recommended.length) {
    h += `<div class="rail-row"><span class="label">Spells</span>
        ${b.spells.recommended.map((s) => ico(s.icon, s.name)).join('')}
        <span class="grow"></span>
        <button class="btn small" data-act="spells" ${inSelect ? '' : 'disabled title="Works during champion select"'}>Apply</button>
      </div>`;
    if (b.spells.alternatives.length) {
      h += `<div class="rail-row"><span class="label">Or</span>
        ${b.spells.alternatives.map((a) => `<span class="opt">${ico(a.icon, a.name, 'sm')}${tierBadge(a.tier)}</span>`).join('')}</div>`;
    }
  }
  const p = b.skillPriority;
  if (p.length) {
    h += `<div class="rail-row"><span class="label">Max</span>
      ${p.map((k) => `<span class="skey k-${esc(k)}">${esc(k)}</span>`).join('<span class="arrow">›</span>')}</div>`;
  }
  return `${h}<button class="btn wide" data-act="import" ${connected
    ? `title="Shows in the in-game shop as “Mayhem ${esc(S.view.champion.name)}”"`
    : 'disabled title="Open the League client first"'}>Add items to shop</button>`;
}

function buildTab(b) {
  let h = '';
  if (b.startingItems.length) {
    h += card('Starting items', '', b.startingItems.map((r) => `<div class="row">
        ${r.items.map((it) => ico(it.icon, it.name, '', it.count > 1 ? `<span class="qty">${it.count}</span>` : '')).join('')}
        <span class="grow"></span>${tierBadge(r.tier)}
      </div>`).join(''));
  }

  if (b.buildOrder.length) {
    h += card('Build order', '<span class="muted small">gold border = core</span>', `<div class="build-order">
      ${b.buildOrder.map((s, i) => `<div class="step ${i < 3 ? 'core' : ''}">
          <span class="num">${i + 1}</span>
          ${ico(s.item.icon, s.item.name, 'lg')}
          <div class="parts">${s.components.map((p) => ico(p.icon, p.name)).join('')}</div>
        </div>`).join('')}
      </div>`);
  } else if (b.core.length) {
    h += card('Core items', '', `<div class="row">${b.core.map((it) => ico(it.icon, it.name, 'lg')).join('')}</div>`);
  }

  const optRow = (label, opts) => (opts.length ? `<div class="row"><span class="label">${label}</span>
      ${opts.map((o) => `<span class="opt">${ico(o.icon, o.name)}${tierBadge(o.tier)}</span>`).join('')}</div>` : '');
  const situational = b.slotOptions.map((s) => optRow(`Slot ${s.slot}`, s.options)).join('');
  if (situational) h += card('Late-game options', '', situational);
  const extras = optRow('Boots', b.boots) + optRow('Elixirs', b.elixirs);
  if (extras) h += card('Boots & elixirs', '', extras);

  if (b.skillOrder.length) {
    let grid = '<div class="skill-grid"><span></span>';
    for (let i = 1; i <= 18; i++) grid += `<span class="h">${i}</span>`;
    for (const k of ['Q', 'W', 'E', 'R']) {
      grid += `<span class="rk">${k}</span>`;
      b.skillOrder.forEach((s, i) => { grid += s === k ? `<span class="c k-${k}">${i + 1}</span>` : '<span class="c"></span>'; });
    }
    h += card('Skill order', '', `${grid}</div>`);
  }
  return `<div class="cols">${h}</div>`;
}

// ---------- Augments tab ----------

function augmentsTab(b) {
  const groups = ['Silver', 'Gold', 'Prismatic']
    .map((r) => ({ r, picks: b.augments.topByRarity.filter((a) => rarityKey(a.rarity) === rarityKey(r)) }))
    .filter((g) => g.picks.length);
  const pick = (a) => `<div class="aug-pick">${ico(a.icon, a.name)}<div class="nm">${esc(a.name)}</div>${tierBadge(a.tier)}</div>`;
  let top = '';
  if (groups.length) {
    top = `<div class="aug-groups">${groups.map((g) => `<div class="aug-group">
        <h4 class="r-${rarityKey(g.r)}"><span class="rdot r-${rarityKey(g.r)}"></span>${g.r}</h4>
        <div class="aug-picks">${g.picks.map(pick).join('')}</div></div>`).join('')}</div>`;
  } else if (b.augments.topByRarity.length) {
    top = `<div class="aug-picks">${b.augments.topByRarity.map(pick).join('')}</div>`;
  }

  let h = top ? card('Best picks by rarity', '', top) : '';
  if (b.augments.all.length) {
    const chips = ['all', 'silver', 'gold', 'prismatic']
      .map((r) => `<button class="chip ${S.augRarity === r ? 'active' : ''}" data-act="rarity" data-r="${r}">${r === 'all' ? 'All' : r[0].toUpperCase() + r.slice(1)}</button>`).join('');
    h += card('Every augment for this champion', '', `
      <div class="aug-search">
        <input id="augSearch" placeholder="Type an augment you were offered…" value="${esc(S.augQuery)}" spellcheck="false" autocomplete="off">
      </div>
      <div class="row chips">${chips}</div>
      <div class="aug-list" id="augList">${augListHtml(b)}</div>`);
  }
  return h || '<div class="muted">metasrc has no augment data for this champion yet.</div>';
}

function augListHtml(b) {
  const q = S.augQuery.toLowerCase().trim();
  const list = b.augments.all
    .filter((a) => (S.augRarity === 'all' || rarityKey(a.rarity) === S.augRarity) && (!q || a.name.toLowerCase().includes(q)))
    .sort((x, y) => rank(x.tier) - rank(y.tier) || x.name.localeCompare(y.name));
  if (!list.length) return '<div class="muted small">No augments match.</div>';
  return list.map((a) => `<div class="aug-row"><span class="rdot r-${rarityKey(a.rarity)}" title="${esc(a.rarity)}"></span>
      ${ico(a.icon, a.name)}<span class="nm">${esc(a.name)}</span>${tierBadge(a.tier)}</div>`).join('');
}

// ---------- Bench tab (ARAM) ----------

function benchTab() {
  const l = S.lcu;
  const withTier = (c) => {
    const t = tierFor(c.name);
    return { ...c, tier: t ? t.tier : '', icon: t ? t.icon : '' };
  };
  const byTier = (a, b) => rank(a.tier) - rank(b.tier) || a.name.localeCompare(b.name);
  const team = l.team.map(withTier);
  const bench = l.bench.map(withTier).sort(byTier);
  const me = team.find((c) => c.isMe) || (l.champion ? withTier(l.champion) : null);

  const row = (c) => `<button class="champ-row ${c.isMe ? 'me' : ''}" data-act="lookup" data-name="${esc(c.name)}">
      ${ico(c.icon, c.name)}<span class="nm">${esc(c.name)}${c.isMe ? ' <span class="muted small">(you)</span>' : ''}</span>${tierBadge(c.tier)}</button>`;

  let h = '';
  const best = bench[0];
  if (best && me && rank(best.tier) < rank(me.tier)) {
    h += `<div class="swap">Better pick on the bench: <b>${esc(best.name)}</b> ${tierBadge(best.tier)} vs your ${esc(me.name)} ${tierBadge(me.tier)}</div>`;
  }
  h += '<div class="cols two">';
  h += card('Bench', '<span class="muted small">click to preview</span>',
    bench.length ? `<div class="champ-list">${bench.map(row).join('')}</div>` : '<div class="muted small">The bench is empty.</div>');
  h += card('Your team', '', `<div class="champ-list">${team.slice().sort(byTier).map(row).join('')}</div>`);
  return `${h}</div>`;
}

// ---------- updates ----------

let updateLater = null; // the version you said "Later" to; it asks again the next time the app starts

function renderUpdate(u) {
  S.update = u;
  const busy = ['downloading', 'installing'].includes(u.status);
  const show = Boolean(u.version) && u.version !== updateLater && ['available', 'downloading', 'ready', 'installing', 'error'].includes(u.status);
  $('updateBanner').hidden = !show;
  $('updateText').textContent = {
    available: `Version ${u.version} is out.`,
    downloading: `Downloading version ${u.version}: ${u.percent}%`,
    ready: `Version ${u.version} is downloaded. Restart after your match, or now.`,
    installing: `Installing version ${u.version}. The app restarts by itself.`,
    error: `Version ${u.version} didn't install: ${u.error}`,
  }[u.status] || '';
  $('updateBtn').textContent = { ready: 'Restart', error: 'Try again' }[u.status] || 'Install update';
  $('updateBtn').hidden = busy;
  $('updateLaterBtn').hidden = busy;
  $('version').textContent = `Version ${u.current}`;
  $('checkUpdateBtn').hidden = !u.supported;
  $('checkUpdateBtn').disabled = busy || u.status === 'checking';
  $('updateStatus').textContent = !u.supported ? '· Updates only work in the installed app' : {
    checking: 'Checking…', none: 'You have the newest version', available: `Version ${u.version} is out`, error: u.error,
  }[u.status] || '';
}

$('updateBtn').addEventListener('click', () => api.installUpdate());
$('updateNotesBtn').addEventListener('click', () => api.updateNotes());
$('updateLaterBtn').addEventListener('click', () => { updateLater = S.update.version; renderUpdate(S.update); });
$('checkUpdateBtn').addEventListener('click', () => { updateLater = null; api.checkUpdate(); });

// ---------- toasts ----------

function toast(text, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind === 'error' ? 'error' : ''}`;
  el.textContent = text;
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'error' ? 6000 : 3500);
}

const cleanError = (e) => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

async function run(promise) {
  try {
    const msg = await promise;
    if (typeof msg === 'string') toast(msg);
  } catch (e) {
    toast(cleanError(e), 'error');
  }
}

// ---------- events ----------

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  e.preventDefault();
  const act = el.dataset.act;
  if (act === 'tab') setTab(el.dataset.tab);
  else if (act === 'rarity') { S.augRarity = el.dataset.r; render(); }
  else if (act === 'lookup') { S.tab = 'build'; api.lookup(el.dataset.name); }
  else if (act === 'open') { api.openExternal(el.dataset.url); }
  else if (act === 'refresh') { api.refresh(); }
  else if (act === 'import') { run(api.importItemSet()); }
  else if (act === 'spells') { run(api.applySpells()); }
});

$('content').addEventListener('input', (e) => {
  if (e.target.id !== 'augSearch') return;
  S.augQuery = e.target.value;
  const list = $('augList');
  if (list && S.view && S.view.build) list.innerHTML = augListHtml(S.view.build);
});

// Broken icon -> show the first letter instead.
document.addEventListener('error', (e) => {
  const t = e.target;
  if (t && t.tagName === 'IMG' && t.parentElement && t.parentElement.classList.contains('ico')) t.parentElement.classList.add('broken');
}, true);

const search = $('search');
const doLookup = () => {
  const q = search.value.trim();
  if (!q) return;
  if (S.tab === 'bench') S.tab = 'build';
  api.lookup(q);
  search.value = '';
  search.blur();
};
search.addEventListener('keydown', (e) => { if (e.key === 'Enter') doLookup(); });
search.addEventListener('change', () => {
  // Picking from the suggestion list fires "change" with an exact name.
  if (tierFor(search.value)) doLookup();
});

$('refreshBtn').addEventListener('click', () => { $('refreshBtn').classList.add('spin'); api.refresh(); });
$('settingsBtn').addEventListener('click', () => {
  const p = $('settingsPanel');
  p.hidden = !p.hidden;
  $('settingsBtn').classList.toggle('active', !p.hidden);
});
// The tab keys while this window is in front. In a text box they stay undo and cut.
document.addEventListener('keydown', (e) => {
  if (!S.settings.tabShortcuts || !e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
  if (e.target.closest('input, textarea')) return;
  const dir = { z: -1, x: 1 }[e.key.toLowerCase()];
  if (dir) { e.preventDefault(); stepTab(dir); }
});
$('pinBtn').addEventListener('click', () => setSetting('alwaysOnTop', !S.settings.alwaysOnTop));
$('showChallengeBtn').addEventListener('click', () => api.showChallenge());
$('buysSpot').addEventListener('change', (e) => setSetting('buysSpot', e.target.value));
document.querySelectorAll('[data-setting]').forEach((input) => {
  input.addEventListener('change', () => setSetting(input.dataset.setting, input.checked));
});

function setSetting(key, value) {
  S.settings[key] = value;
  api.setSetting(key, value);
  renderSettings();
}

function renderSettings() {
  document.querySelectorAll('[data-setting]').forEach((input) => { input.checked = Boolean(S.settings[input.dataset.setting]); });
  $('buysSpot').value = S.settings.buysSpot;
  $('pinBtn').classList.toggle('active', Boolean(S.settings.alwaysOnTop));
  $('pinBtn').setAttribute('aria-pressed', String(Boolean(S.settings.alwaysOnTop)));
}

function setTierList(t) {
  S.tierList = t;
  if (!t) return;
  $('champList').innerHTML = t.champions.map((c) => `<option value="${esc(c.name)}"></option>`).join('');
  $('footPatch').textContent = t.patch ? `· Patch ${t.patch}` : '';
}

function onLcu(l) {
  const prev = S.lastPhase;
  S.lcu = l;
  S.lastPhase = l.phase;
  if (l.phase !== prev) {
    // In game you pick augments; in champion select you want the build.
    if (['GameStart', 'InProgress'].includes(l.phase)) S.tab = 'augments';
    if (l.phase === 'ChampSelect') S.tab = 'build';
    S.augQuery = '';
  }
  render();
}

api.on('lcu', onLcu);
api.on('view', (v) => { S.view = v; render(); });
api.on('tierlist', (t) => { setTierList(t); render(); });
api.on('nav', ({ dir }) => stepTab(dir));
api.on('panel', (on) => document.body.classList.toggle('over-game', on));
api.on('toast', (t) => toast(t.text, t.kind));
api.on('update', renderUpdate);
api.on('challenge', (on) => { $('challengeBanner').hidden = !on; });
api.on('offer', (o) => {
  S.offer = o;
  render();
  if (o) $('content').scrollTop = 0;
});

api.init().then((init) => {
  S.settings = init.settings;
  S.view = init.view;
  S.offer = init.offer;
  S.hotkeys = init.hotkeys;
  $('keyShow').textContent = init.hotkeys.show;
  $('keyPrev').textContent = init.hotkeys.prevTab;
  $('keyNext').textContent = init.hotkeys.nextTab;
  $('challengeBanner').hidden = !init.challenge;
  setTierList(init.tierList);
  renderSettings();
  renderUpdate(init.update);
  onLcu(init.lcu);
});
