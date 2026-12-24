const { app, BrowserWindow, ipcMain, shell, globalShortcut, Menu, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { LeagueWatcher } = require('./lcu');
const { Metasrc, resolveSlug, normalize } = require('./metasrc');
const { buildItemSet, recommendedSpellIds } = require('./itemset');
const { AugmentDetector } = require('./augments');

// ---- Command-line test modes ----
const args = process.argv.slice(1);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return null;
  const next = args[i + 1];
  return next && !next.startsWith('--') ? next : true;
};
const TEST_SCRAPE = flag('--test-scrape');
const TEST_LCU = flag('--test-lcu');
const TEST_OUT = flag('--out');
const SNAP_DIR = flag('--snap'); // dev: save screenshots of the window, then quit
const SNAP_LOOKUP = flag('--lookup');
const SNAP_FAKE_SELECT = flag('--fake-select'); // dev: pretend to be in a Mayhem champ select (no writes)
const TEST_AUGMENTS = flag('--test-augments'); // dev: read augment offers from an image file
const TEST_CHAMP = flag('--champ');
const SNAP_OFFER_IMAGE = flag('--offer-image'); // dev (with --snap): show the overlay for an image
const TESTING = Boolean(TEST_SCRAPE || TEST_LCU || SNAP_DIR || TEST_AUGMENTS);

const HOTKEY = 'Alt+Shift+A';

let mainWin = null;
let watcher = null;
let metasrc = null;
let tierList = null;
let challenge = false;
let lastLcuChampId = 0;
let buildToken = 0;
let augmentTiers = null; // metasrc's all-champion augment tier list
let gameBuild = null; // build of the champion you're playing (for ranking offers)
let detector = null;
let overlay = null;
let offer = null; // the augments offered right now, ranked

const SETTING_KEYS = ['autoImport', 'autoSpells', 'alwaysOnTop', 'detectAugments', 'augmentOverlay', 'saveAugmentMisses'];
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings = {
  autoImport: true,
  autoSpells: false,
  alwaysOnTop: false,
  detectAugments: true,
  augmentOverlay: true,
  saveAugmentMisses: true,
  bounds: null,
};

const view = { champion: null, build: null, status: 'idle', error: null, source: null };

function loadSettings() {
  try { settings = { ...settings, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) }; } catch { /* defaults */ }
}
function saveSettings() {
  try { fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch { /* ignore */ }
}

function send(channel, payload) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(channel, payload);
}
const pushView = () => send('view', view);
const toast = (text, kind = 'info') => send('toast', { text, kind });
const log = (...m) => { if (TESTING) console.log('[log]', ...m); };

// ---- Champion lookups ----

function championIdFor(name) {
  if (!watcher) return 0;
  const n = normalize(name);
  for (const c of watcher.champions.values()) if (normalize(c.name) === n) return c.id;
  return 0;
}

function tierFor(championName) {
  if (!tierList) return null;
  const n = normalize(championName);
  const hit = tierList.champions.find((c) => normalize(c.name) === n);
  return hit || null;
}

async function refreshTierList(force = false) {
  tierList = tierList || metasrc.staleTierList();
  if (tierList) send('tierlist', tierList);
  try {
    tierList = await metasrc.getTierList({ force });
    send('tierlist', tierList);
  } catch (e) {
    log('tier list failed', e.message);
    if (!tierList) toast(`Could not load the metasrc tier list: ${e.message}`, 'error');
  }
}

// ---- Augment offers ----

const TIER_RANK = { 'S+': 0, S: 1, A: 2, B: 3, C: 4, D: 5, F: 6 };

async function refreshAugmentTiers(force = false) {
  augmentTiers = augmentTiers || metasrc.staleAugmentTierList();
  updateVocabulary();
  try {
    augmentTiers = await metasrc.getAugmentTierList({ force });
    updateVocabulary();
  } catch (e) {
    log('augment tier list failed', e.message);
  }
}

function updateVocabulary() {
  if (!detector) return;
  const names = [
    ...((augmentTiers && augmentTiers.augments) || []).map((a) => a.name),
    ...((gameBuild && gameBuild.augments.all) || []).map((a) => a.name),
  ];
  detector.setNames(names);
}

// Best pick = best metasrc tier for your champion; ties go to the one ranked
// higher in metasrc's top augments for your champion.
function rankOffer(items, build) {
  const champ = (build && build.augments && build.augments.all) || [];
  const top = (build && build.augments && build.augments.topOverall) || [];
  const general = (augmentTiers && augmentTiers.augments) || [];
  const ranked = items.map((it) => {
    const n = normalize(it.name);
    const c = champ.find((a) => normalize(a.name) === n);
    const g = general.find((a) => normalize(a.name) === n);
    const tier = (c && c.tier) || (g && g.tier) || '';
    const topIdx = top.findIndex((a) => normalize(a.name) === n);
    const score = (tier in TIER_RANK ? TIER_RANK[tier] : 9) * 100 + (c ? 0 : 20) + (topIdx >= 0 ? topIdx : 50);
    return {
      name: it.name,
      rect: it.rect,
      tier,
      rarity: (c && c.rarity) || (g && g.rarity) || '',
      icon: (c && c.icon) || (g && g.icon) || '',
      source: c ? 'champion' : g ? 'all champions' : 'no data',
      score,
    };
  });
  const bestScore = Math.min(...ranked.map((r) => r.score));
  ranked.forEach((r) => { r.best = Boolean(r.tier) && r.score === bestScore; });
  return ranked;
}

function handleOffer(raw, { debugBackground } = {}) {
  if (!raw || !raw.items.length) {
    offer = null;
  } else {
    const build = gameBuild || view.build;
    offer = {
      champion: build && build.champion ? build.champion.name : '',
      display: raw.display,
      items: rankOffer(raw.items, build),
      debugBackground,
    };
  }
  send('offer', offer);
  showOverlay();
}

function showOverlay() {
  if (!offer || !settings.augmentOverlay) {
    if (overlay && !overlay.isDestroyed()) overlay.hide();
    return;
  }
  if (!overlay || overlay.isDestroyed()) {
    overlay = new BrowserWindow({
      show: false,
      transparent: true,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      focusable: false, // never takes focus away from the game
      skipTaskbar: true,
      hasShadow: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        offscreen: Boolean(SNAP_DIR), // dev screenshots: render without showing it
      },
    });
    overlay.setIgnoreMouseEvents(true); // clicks go straight through to the game
    overlay.setAlwaysOnTop(true, 'screen-saver');
    // Keep the labels out of screen captures, including our own scans: otherwise the
    // next scan reads the labels instead of the card names and they flicker.
    // Before Windows 10 2004 this would capture the overlay as a black box instead, so skip it there.
    if (process.platform !== 'win32' || Number(os.release().split('.')[2]) >= 19041) overlay.setContentProtection(true);
    overlay.loadFile(path.join(__dirname, 'renderer', 'overlay.html'));
    overlay.webContents.once('did-finish-load', () => showOverlay());
    return;
  }
  overlay.setBounds(offer.display.bounds);
  overlay.webContents.send('offer', offer);
  if (!overlay.isVisible()) overlay.showInactive();
}

function updateDetector() {
  const st = watcher && watcher.state;
  const inGame = st && st.connected && st.isMayhem && st.phase === 'InProgress';
  if (settings.detectAugments && inGame) {
    if (!detector.running) {
      updateVocabulary();
      detector.start();
      log('augment detection started');
    }
  } else if (detector && detector.running) {
    detector.stop();
    log('augment detection stopped');
  }
}

function excludeRects() {
  if (!mainWin || mainWin.isDestroyed() || !mainWin.isVisible() || mainWin.isMinimized()) return [];
  return [mainWin.getBounds()];
}

async function showChampion(champion, { auto = false, force = false } = {}) {
  if (!champion || !champion.name) return;
  const token = ++buildToken;
  const known = tierFor(champion.name);
  view.champion = {
    id: champion.id || championIdFor(champion.name),
    name: champion.name,
    slug: champion.slug || resolveSlug(champion.name, tierList),
    icon: champion.icon || (known && known.icon) || '',
  };
  view.source = auto ? 'client' : 'manual';
  view.status = 'loading';
  view.error = null;
  if (!view.build || normalize(view.build.champion && view.build.champion.name) !== normalize(champion.name)) view.build = null;
  pushView();
  try {
    const build = await metasrc.getBuild(view.champion.slug, { force });
    if (token !== buildToken) return;
    view.build = { ...build, url: metasrc.buildUrl(view.champion.slug) };
    if (!view.champion.icon && build.champion.icon) view.champion.icon = build.champion.icon;
    view.status = 'ready';
    pushView();
    if (auto) {
      gameBuild = view.build;
      updateVocabulary();
      await autoActions();
    }
  } catch (e) {
    if (token !== buildToken) return;
    view.status = 'error';
    view.error = e.message;
    pushView();
  }
}

async function autoActions() {
  const st = watcher.state;
  if (SNAP_DIR || !st.connected || !st.isMayhem || !view.build) return;
  if (settings.autoImport && view.champion.id) {
    try {
      await watcher.importItemSet(buildItemSet(view.champion, view.build));
      toast(`Item set for ${view.champion.name} added to the shop`);
    } catch (e) {
      toast(e.message, 'error');
    }
  }
  if (settings.autoSpells && st.phase === 'ChampSelect') {
    const ids = recommendedSpellIds(view.build);
    if (ids) {
      try {
        await watcher.setSummonerSpells(ids);
        toast(`Spells set: ${view.build.spells.recommended.map((s) => s.name).join(' + ')}`);
      } catch (e) {
        toast(e.message, 'error');
      }
    }
  }
}

function onLcuState(st) {
  send('lcu', st);
  const champ = st.champion;
  if (champ && champ.id && champ.id !== lastLcuChampId) {
    lastLcuChampId = champ.id;
    showChampion(champ, { auto: true });
  }
  if (!st.connected) lastLcuChampId = 0;
  updateDetector();
}

// ---- Window ----

function visibleBounds(b) {
  if (!b) return null;
  const area = screen.getDisplayMatching(b).workArea;
  const inside = b.x < area.x + area.width - 50 && b.x + b.width > area.x + 50 && b.y >= area.y - 10 && b.y < area.y + area.height - 50;
  return inside ? b : null;
}

function createWindow() {
  const bounds = visibleBounds(settings.bounds);
  mainWin = new BrowserWindow({
    width: 440,
    height: 800,
    ...(bounds || {}),
    minWidth: 380,
    minHeight: 520,
    title: 'Mayhem Companion',
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    backgroundColor: '#070b14',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0a1020', symbolColor: '#c8aa6e', height: 36 },
    alwaysOnTop: Boolean(settings.alwaysOnTop),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // The UI never navigates; links open in your normal browser.
  mainWin.webContents.on('will-navigate', (e) => e.preventDefault());
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: 'deny' };
  });

  let saveTimer = null;
  const rememberBounds = () => {
    if (SNAP_DIR) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (!mainWin || mainWin.isDestroyed() || mainWin.isMinimized()) return;
      settings.bounds = mainWin.getBounds();
      saveSettings();
    }, 500);
  };
  mainWin.on('moved', rememberBounds);
  mainWin.on('resized', rememberBounds);
  mainWin.on('closed', () => { mainWin = null; app.quit(); });
}

function toggleWindow() {
  if (!mainWin) return;
  if (mainWin.isVisible() && mainWin.isFocused()) mainWin.hide();
  else { mainWin.show(); mainWin.focus(); }
}

function openExternal(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' && /(^|\.)metasrc\.com$/.test(u.hostname)) shell.openExternal(u.href);
  } catch { /* ignore */ }
}

// ---- IPC ----

// Screens the augment reader couldn't fully read (kept on this PC only, newest 20).
function augmentDebugDir() {
  return settings.saveAugmentMisses && !TESTING ? path.join(app.getPath('userData'), 'augment-misses') : null;
}

function registerIpc() {
  ipcMain.handle('init', () => ({
    settings: Object.fromEntries(SETTING_KEYS.map((k) => [k, settings[k]])),
    hotkey: HOTKEY,
    view,
    lcu: watcher.state,
    tierList,
    challenge,
    offer,
  }));

  ipcMain.handle('lookup', (_e, query) => {
    const q = normalize(query);
    if (!q) return false;
    const list = (tierList && tierList.champions) || [];
    const hit = list.find((c) => normalize(c.name) === q || normalize(c.slug) === q)
      || list.find((c) => normalize(c.name).startsWith(q));
    showChampion(hit ? { name: hit.name, slug: hit.slug, icon: hit.icon } : { name: String(query).trim() });
    return true;
  });

  ipcMain.handle('refresh', () => {
    refreshTierList(true);
    refreshAugmentTiers(true);
    if (view.champion) showChampion(view.champion, { auto: false, force: true });
  });

  ipcMain.handle('import-itemset', async () => {
    if (!view.build || !view.champion) throw new Error('No build loaded');
    const id = view.champion.id || championIdFor(view.champion.name);
    if (!id) throw new Error('Open the League client first');
    await watcher.importItemSet(buildItemSet({ ...view.champion, id }, view.build));
    return `Item set for ${view.champion.name} added to the shop`;
  });

  ipcMain.handle('apply-spells', async () => {
    const ids = recommendedSpellIds(view.build);
    if (!ids) throw new Error('This build has no spell recommendation');
    await watcher.setSummonerSpells(ids);
    return `Spells set: ${view.build.spells.recommended.map((s) => s.name).join(' + ')}`;
  });

  ipcMain.handle('set-setting', (_e, key, value) => {
    if (!SETTING_KEYS.includes(key)) return;
    settings[key] = Boolean(value);
    saveSettings();
    if (key === 'alwaysOnTop' && mainWin) mainWin.setAlwaysOnTop(settings.alwaysOnTop, 'floating');
    if (key === 'detectAugments') updateDetector();
    if (key === 'augmentOverlay') showOverlay();
    if (key === 'saveAugmentMisses') detector.debugDir = augmentDebugDir();
  });

  ipcMain.handle('open-external', (_e, url) => openExternal(url));
  ipcMain.handle('show-challenge', () => metasrc.showChallenge());
}

// ---- Test modes (no UI) ----

async function runTestScrape(slug) {
  const t0 = Date.now();
  try {
    const tl = await metasrc.getTierList({ force: true });
    const t1 = Date.now();
    const b = await metasrc.getBuild(slug, { force: true });
    const t2 = Date.now();
    const summary = {
      tierList: { patch: tl.patch, champions: tl.champions.length, sample: tl.champions.slice(0, 3), seconds: (t1 - t0) / 1000 },
      build: {
        seconds: (t2 - t1) / 1000,
        champion: b.champion, patch: b.patch, tier: b.tier, games: b.games,
        spells: b.spells && b.spells.recommended.map((s) => s.name),
        starting: b.startingItems.map((r) => `${r.tier}: ${r.items.map((i) => `${i.name}#${i.itemId}x${i.count}`).join(', ')}`),
        core: b.core.map((i) => i.name),
        buildOrder: b.buildOrder.map((x) => `${x.item.name} <- [${x.components.map((c) => c.name).join(', ')}]`),
        slots: b.slotOptions.map((s) => `slot ${s.slot}: ${s.options.map((o) => `${o.name} ${o.tier}`).join(', ')}`),
        boots: b.boots.map((o) => `${o.name} ${o.tier}`),
        elixirs: b.elixirs.map((o) => `${o.name} ${o.tier}`),
        skillOrder: b.skillOrder.join(''),
        skillPriority: b.skillPriority.join(' > '),
        augTopByRarity: b.augments.topByRarity.map((a) => `${a.name} (${a.rarity} ${a.tier})`),
        augTopOverall: b.augments.topOverall.map((a) => `${a.name} ${a.tier}`),
        augAll: b.augments.all.length,
        spellIds: recommendedSpellIds(b),
        itemSetBlocks: buildItemSet({ id: 222, name: b.champion.name }, b).blocks.map((x) => `${x.type}: ${x.items.map((i) => i.id).join(',')}`),
      },
    };
    console.log(JSON.stringify(summary, null, 2));
    if (typeof TEST_OUT === 'string') fs.writeFileSync(TEST_OUT, JSON.stringify({ tierList: tl, build: b }, null, 2));
  } catch (e) {
    console.error('SCRAPE FAILED:', e.message);
    process.exitCode = 1;
  }
  app.quit();
}

function runTestLcu() {
  const seen = [];
  watcher.on('state', (s) => {
    const line = { connected: s.connected, phase: s.phase, queue: s.queue, isMayhem: s.isMayhem, champion: s.champion && s.champion.name, team: s.team.length, bench: s.bench.length };
    seen.push(line);
    console.log(JSON.stringify(line));
  });
  watcher.on('log', (m) => console.log('[lcu]', m));
  watcher.start();
  setTimeout(() => {
    console.log(`champions known: ${watcher.champions.size}`);
    app.quit();
  }, 8000);
}

async function runTestAugments(files) {
  try {
    augmentTiers = await metasrc.getAugmentTierList();
    if (typeof TEST_CHAMP === 'string') gameBuild = await metasrc.getBuild(TEST_CHAMP);
    updateVocabulary();
    console.log(`vocabulary: ${detector.vocab.length} augment names`);
    if (flag('--screen')) {
      // Live path: capture the real screen a few times (nothing is saved or printed but timings).
      let t = Date.now();
      await detector.ensureStreams();
      console.log(`opened screen streams in ${Date.now() - t} ms`);
      for (let i = 0; i < 5; i++) {
        const d = screen.getPrimaryDisplay();
        t = Date.now();
        const frame = await detector.captureWin.webContents.executeJavaScript(
          `grabCrop(${JSON.stringify(String(d.id))}, {x:0.04,y:0.3,w:0.92,h:0.34}, 1700)`,
        );
        const t1 = Date.now();
        const found = frame ? await detector.analyzeCrop(Buffer.from(frame.png, 'base64'), frame, d) : [];
        console.log(`screen scan ${i + 1}: frame ${frame ? `${frame.frameWidth}x${frame.frameHeight}` : 'none'} grabbed in ${t1 - t} ms, `
          + `read in ${Date.now() - t1} ms, offer found: ${found.length ? found.map((f) => f.name).join(', ') : 'none'}`);
        await new Promise((r) => setTimeout(r, 300));
      }
      detector.closeStreams();
    }
    if (typeof flag('--debug-dir') === 'string') detector.debugDir = path.resolve(flag('--debug-dir'));
    const live = flag('--live'); // dev: show a mock page on the main monitor and run the real loop
    if (typeof live === 'string') {
      const d = screen.getPrimaryDisplay();
      const mock = new BrowserWindow({
        x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
        frame: false, show: false, focusable: false, skipTaskbar: true, alwaysOnTop: true,
      });
      await mock.loadFile(path.resolve(live));
      mock.showInactive();
      const seen = new Promise((resolve) => detector.once('offer', resolve));
      detector.on('offer', (raw) => handleOffer(raw));
      detector.on('log', (m) => console.log('[detector]', m));
      const t0 = Date.now();
      detector.start();
      const raw = await Promise.race([seen, new Promise((r) => setTimeout(() => r(null), 12000))]);
      console.log(`live: offer ${raw ? `found after ${Date.now() - t0} ms: ${raw.items.map((i) => `${i.name}@${i.rect.x},${i.rect.y}`).join(', ')}` : 'NOT found'}`);
      // With the labels on screen, the offer must stay put (no flicker) over several scans.
      const changes = [];
      detector.on('offer', (o) => changes.push(o ? o.items.map((i) => i.name).join(' / ') : 'cleared'));
      await new Promise((r) => setTimeout(r, 7000));
      console.log(`live: changes in the 7 s after it appeared: ${changes.length ? changes.join(' | ') : 'none (stable)'}`);
      const reroll = flag('--reroll'); // swap in a second page, like rerolling a card
      if (typeof reroll === 'string') {
        changes.length = 0;
        const t1 = Date.now();
        const next = new Promise((resolve) => detector.once('offer', resolve));
        await mock.loadFile(path.resolve(reroll));
        const o = await Promise.race([next, new Promise((r) => setTimeout(() => r(undefined), 8000))]);
        console.log(`live: after reroll ${o === undefined ? 'NO update in 8 s' : `updated in ${Date.now() - t1} ms: ${o ? o.items.map((i) => i.name).join(' / ') : 'cleared'}`}`);
        await new Promise((r) => setTimeout(r, 4000));
        console.log(`live: changes after that: ${changes.length > 1 ? changes.slice(1).join(' | ') : 'none (stable)'}`);
      }
      const { desktopCapturer } = require('electron');
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: d.size.width, height: d.size.height } });
      const src = sources.find((s) => String(s.display_id) === String(d.id)) || sources[0];
      if (typeof TEST_OUT === 'string') fs.writeFileSync(TEST_OUT, src.thumbnail.toPNG());
      console.log(`live: display ${d.bounds.width}x${d.bounds.height} @${d.scaleFactor}x, overlay ${overlay && overlay.isVisible() ? 'visible' : 'hidden'}`);
      mock.destroy();
    }
    if (flag('--sequence')) {
      // The files are consecutive scans of one screen: run them through the same
      // card memory and smoothing as a live game, and print what would be shown.
      for (const file of files) {
        const hints = detector.slotsDisplay === 0 ? detector.slots : [];
        const row = await detector.analyzeFile(path.resolve(file), hints);
        const { width, height } = require('electron').nativeImage.createFromPath(path.resolve(file)).getSize();
        detector.update(row, { id: 0, bounds: { x: 0, y: 0, width, height } });
        const shown = detector.slots.map((c) => `${c.name}${c.unknown ? ' (?)' : ''}${c.age ? ` (kept ${c.age})` : ''}`);
        const best = rankOffer(detector.slots, gameBuild).find((r) => r.best);
        console.log(`${path.basename(file).padEnd(30)} read: ${row.map((r) => `"${r.read}"`).join(', ') || '-'}`);
        console.log(`${''.padEnd(30)} shown: ${shown.join(' / ') || '(nothing)'}${best ? `   BEST PICK: ${best.name}` : ''}`);
      }
      detector.stop();
      return app.quit();
    }
    for (const file of files) {
      const t0 = Date.now();
      const items = await detector.analyzeFile(path.resolve(file));
      const ranked = rankOffer(items, gameBuild);
      console.log(`\n${path.basename(file)}  (${Date.now() - t0} ms)`);
      for (const r of ranked) {
        console.log(`  ${r.best ? '>> PICK' : '       '} ${r.name.padEnd(26)} ${String(r.tier || '?').padEnd(3)} ${r.rarity.padEnd(9)} from ${r.source}`
          + `   [read "${items.find((i) => i.name === r.name).read}" at ${r.rect.x},${r.rect.y}]`);
      }
      if (!ranked.length) console.log('  (no augment offer found)');
    }
  } catch (e) {
    console.error('AUGMENT TEST FAILED:', e.message);
    process.exitCode = 1;
  }
  detector.stop();
  app.quit();
}

async function runSnap(dir) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const wc = mainWin.webContents;
  const save = async (name, height = 1500) => {
    mainWin.setSize(440, height);
    await wait(700);
    const img = await wc.capturePage();
    fs.writeFileSync(path.join(dir, `${name}.png`), img.toPNG());
    console.log('saved', name);
  };
  fs.mkdirSync(dir, { recursive: true });
  await wait(3000);
  await save('empty', 800);
  if (SNAP_FAKE_SELECT) {
    const c = (id, name, isMe = false) => ({ id, name, alias: name, isMe });
    onLcuState({
      connected: true,
      phase: 'ChampSelect',
      queue: { id: 2400, gameMode: 'KIWI', name: 'ARAM: Mayhem' },
      isMayhem: true,
      champion: c(86, 'Garen'),
      team: [c(86, 'Garen', true), c(222, 'Jinx'), c(99, 'Lux'), c(17, 'Teemo'), c(37, 'Sona')],
      bench: [c(51, 'Caitlyn'), c(84, 'Akali'), c(236, 'Lucian')],
    });
    for (let i = 0; i < 80 && !['ready', 'error'].includes(view.status); i++) await wait(500);
    await wait(2000);
    await save('select-build', 900);
    await wc.executeJavaScript("document.querySelector('[data-tab=bench]') && document.querySelector('[data-tab=bench]').click()");
    await wait(1200);
    await save('select-bench', 900);
  }
  if (typeof SNAP_LOOKUP === 'string') {
    await wc.executeJavaScript(`window.mayhem.lookup(${JSON.stringify(SNAP_LOOKUP)})`);
    for (let i = 0; i < 80 && !['ready', 'error'].includes(view.status); i++) await wait(500);
    await wait(2000);
    await save('build', 1600);
    await wc.executeJavaScript("document.querySelector('[data-tab=augments]') && document.querySelector('[data-tab=augments]').click()");
    await wait(1500);
    await save('augments', 1300);
  }
  if (typeof SNAP_OFFER_IMAGE === 'string') {
    // Show the overlay on top of a screenshot (as its background) and save both windows.
    if (typeof SNAP_LOOKUP === 'string') gameBuild = view.build;
    augmentTiers = await metasrc.getAugmentTierList();
    updateVocabulary();
    const file = path.resolve(SNAP_OFFER_IMAGE);
    const img = require('electron').nativeImage.createFromPath(file);
    const { width, height } = img.getSize();
    const items = await detector.analyzeFile(file);
    const raw = { display: { id: 0, bounds: { x: 0, y: 0, width, height } }, items };
    handleOffer(raw, { debugBackground: `data:image/png;base64,${img.toPNG().toString('base64')}` });
    await wait(2500);
    if (overlay) fs.writeFileSync(path.join(dir, 'overlay.png'), (await overlay.webContents.capturePage()).toPNG());
    await save('offer-panel', 900);
    console.log('saved overlay, offer-panel');
  }
  app.quit();
}

// ---- App lifecycle ----

if (!TESTING && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (mainWin) { mainWin.show(); mainWin.focus(); } });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    loadSettings();
    metasrc = new Metasrc({ cacheDir: path.join(app.getPath('userData'), 'metasrc-cache') });
    watcher = new LeagueWatcher();
    detector = new AugmentDetector({ tmpDir: path.join(app.getPath('temp'), 'mayhem-companion'), debugDir: augmentDebugDir(), excludeRects });

    if (TEST_SCRAPE) return runTestScrape(TEST_SCRAPE === true ? 'jinx' : TEST_SCRAPE);
    if (TEST_LCU) return runTestLcu();
    if (TEST_AUGMENTS) {
      // Image files to read: every argument that isn't a flag or a flag's value.
      const rest = args.slice(args.indexOf('--test-augments') + 1);
      const valued = new Set(['--champ', '--live', '--reroll', '--debug-dir', '--out']);
      return runTestAugments(rest.filter((a, i) => !a.startsWith('--') && !valued.has(rest[i - 1])));
    }

    metasrc.on('challenge', (on) => { challenge = on; send('challenge', on); });
    watcher.on('state', onLcuState);
    watcher.on('log', log);
    detector.on('offer', (raw) => handleOffer(raw));
    detector.on('log', log);
    detector.on('unavailable', (msg) => toast(`Augment detection is off: ${msg}`, 'error'));
    registerIpc();
    createWindow();
    if (!SNAP_DIR) globalShortcut.register(HOTKEY, toggleWindow);

    mainWin.webContents.once('did-finish-load', () => {
      if (!SNAP_FAKE_SELECT) watcher.start();
      refreshTierList(false).then(() => refreshAugmentTiers(false));
      if (typeof SNAP_DIR === 'string') runSnap(SNAP_DIR);
    });
  });

  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('before-quit', () => {
    if (watcher) watcher.stop();
    if (detector) detector.stop();
    if (overlay && !overlay.isDestroyed()) overlay.destroy();
    if (metasrc) metasrc.destroy();
  });
  app.on('window-all-closed', () => app.quit());
}
