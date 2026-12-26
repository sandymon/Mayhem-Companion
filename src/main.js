const { app, BrowserWindow, ipcMain, shell, globalShortcut, Menu, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { LeagueWatcher } = require('./lcu');
const { Metasrc, resolveSlug, normalize } = require('./metasrc');
const { buildItemSet, recommendedSpellIds } = require('./itemset');
const { AugmentDetector, NAMES } = require('./augments');
const { Scanner } = require('./scanner');
const { LiveGame } = require('./livegame');
const { makeItemBook, planBuys } = require('./shopping');
const { Updater } = require('./updater');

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

// Memory: this app only draws a small, mostly still page. Without graphics acceleration the
// GPU process shrinks by about 100 MB, and the window and the in-game labels share one process
// (metasrc's pages still get their own).
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('process-per-site');

// In game, Ctrl+X shows this window over the game and Ctrl+Z goes to its next tab. The two keys
// only work while League or this window is in front (see onGameKey and updateTabKeys).
const HOTKEYS = { show: 'Alt+Shift+A', prevTab: 'Ctrl+Z', nextTab: 'Ctrl+X' };
const TITLEBAR_HEIGHT = 40;
const DEFAULT_SIZE = { width: 960, height: 400 };
const MIN_SIZE = [420, 260];
const TITLEBAR = { color: '#0a1020', symbolColor: '#c8aa6e', height: TITLEBAR_HEIGHT };
const LAYOUT = 2; // the wide window; saved sizes from before it are replaced once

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
let scanner = null; // the native helper: reads the screen, says when League is in front
let raised = false; // brought above the game with the shortcut, pinned or not
let panel = null; // set while this window is the panel over the game: how to put it back
let quitting = false;
let updater = null;
let live = null; // your gold and items during a match
let buysWin = null; // the small gold and next item window over the game
let buys = null; // what it shows
let itemBook = null;
let overlay = null;
let offer = null; // the augments offered right now, ranked

const SETTING_KEYS = ['autoImport', 'autoSpells', 'alwaysOnTop', 'detectAugments', 'augmentOverlay', 'saveAugmentMisses', 'tabShortcuts', 'showBuys', 'buysSpot'];
const BUYS_SPOTS = ['bottom-left', 'left', 'top-left', 'right'];
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings = {
  autoImport: true,
  autoSpells: false,
  alwaysOnTop: false,
  detectAugments: true,
  augmentOverlay: true,
  saveAugmentMisses: true,
  tabShortcuts: true,
  showBuys: true,
  buysSpot: 'bottom-left',
  bounds: null,
  layout: 0,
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

// The labels window only covers the strip with the names: a window as big as the screen
// needs ten times the memory. The strip stays put while the offer does, so labels don't jump.
let band = null;
function labelBand({ display: { bounds: d }, items, debugBackground }) {
  if (debugBackground) return d;
  const top = Math.min(...items.map((i) => i.rect.y - i.rect.h)) - 60;
  const bottom = Math.max(...items.map((i) => i.rect.y + i.rect.h * 1.4)) + 30;
  const fits = band && band.x === d.x && band.width === d.width && band.y - d.y <= top && band.y - d.y + band.height >= bottom
    && band.height <= (bottom - top) * 2;
  if (!fits) {
    const y = Math.max(0, Math.floor(top - 10));
    band = { x: d.x, y: d.y + y, width: d.width, height: Math.ceil(Math.min(d.height, bottom + 10)) - y };
  }
  return band;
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
  const area = labelBand(offer);
  overlay.setBounds(area);
  overlay.webContents.send('offer', { ...offer, top: area.y - offer.display.bounds.y });
  if (!overlay.isVisible()) {
    // In a process shared with the main window, the page forgets it is see-through: without
    // this the strip is solid white and hides the names.
    overlay.setBackgroundColor('#00000000');
    overlay.showInactive();
  }
}

function updateDetector() {
  const st = watcher && watcher.state;
  const inGame = st && st.connected && st.isMayhem && ['InProgress', 'Reconnect'].includes(st.phase);
  if (settings.detectAugments && inGame) {
    if (!detector.running) {
      updateVocabulary();
      detector.start();
      log('augment detection started');
    }
  } else if (detector && detector.running) {
    detector.stop();
    if (overlay && !overlay.isDestroyed()) overlay.destroy(); // made again at the next offer
    overlay = null;
    log('augment detection stopped');
  }
}

// Where our own windows are: the augment reader ignores text there.
function excludeRects() {
  return [mainWin, buysWin].filter((w) => w && !w.isDestroyed() && w.isVisible() && !w.isMinimized()).map((w) => w.getBounds());
}

// ---- Gold and the next item, over the game ----

const BUYS_SIZE = { width: 430, height: 68 };

function updateLive() {
  const st = watcher && watcher.state;
  const on = Boolean(settings.showBuys && !SNAP_DIR && st && st.connected && st.isMayhem && ['InProgress', 'Reconnect'].includes(st.phase));
  if (on === live.running) return;
  if (on) {
    live.start();
    loadItemBook();
    return;
  }
  live.stop();
  buys = null;
  itemBook = null;
  if (buysWin && !buysWin.isDestroyed()) buysWin.destroy();
  buysWin = null;
}

async function loadItemBook() {
  while (live.running && !itemBook) {
    const list = await watcher.itemList().catch(() => null);
    if (list && live.running) itemBook = makeItemBook(list);
    else await new Promise((r) => setTimeout(r, 3000));
  }
}

function onLiveUpdate(now) {
  const order = gameBuild && gameBuild.buildOrder && gameBuild.buildOrder.map((b) => b.item).filter((i) => i && i.itemId);
  buys = now && itemBook && order && order.length ? planBuys(order, now.items, now.gold, itemBook) : null;
  showBuys();
}

function buysBounds() {
  const w = scanner.gameWindow;
  const g = w ? screen.screenToDipRect(null, { x: w.x, y: w.y, width: w.w, height: w.h }) : screen.getPrimaryDisplay().bounds;
  const { width, height } = BUYS_SIZE;
  const gap = 12;
  const y = { 'bottom-left': g.height - height - gap, left: Math.round(g.height * 0.66), 'top-left': gap, right: Math.round(g.height * 0.66) }[settings.buysSpot];
  return { x: g.x + (settings.buysSpot === 'right' ? g.width - width - gap : gap), y: g.y + y, width, height };
}

// Only while the game itself is in front. It can't be clicked and never takes focus.
function showBuys() {
  const want = Boolean(buys && settings.showBuys && scanner.focus === 'game');
  if (!want) {
    if (buysWin && !buysWin.isDestroyed() && buysWin.isVisible()) buysWin.hide();
    return;
  }
  if (!buysWin || buysWin.isDestroyed()) {
    buysWin = new BrowserWindow({
      ...buysBounds(),
      show: false,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      focusable: false,
      skipTaskbar: true,
      title: 'Mayhem Companion items',
      backgroundColor: '#0a1020',
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    buysWin.setIgnoreMouseEvents(true);
    buysWin.setAlwaysOnTop(true, 'screen-saver');
    buysWin.setOpacity(0.92);
    buysWin.loadFile(path.join(__dirname, 'renderer', 'buys.html'));
    buysWin.webContents.once('did-finish-load', () => { if (buysWin) { buysWin.ready = true; showBuys(); } });
    return;
  }
  if (!buysWin.ready) return;
  buysWin.webContents.send('buys', buys);
  if (buysWin.isVisible()) return;
  buysWin.setBounds(buysBounds());
  buysWin.showInactive();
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
  if (panel && !(st.connected && ['GameStart', 'InProgress', 'Reconnect'].includes(st.phase))) closePanel(); // match over
  // The helper is only needed while League is open.
  if (st.connected && !SNAP_DIR) scanner.start().catch((e) => log('scan helper failed', e.message));
  updateDetector();
  updateLive();
  if (!st.connected) scanner.stop();
  updateTabKeys();
}

// ---- Window ----

function visibleBounds(b) {
  if (!b) return null;
  const area = screen.getDisplayMatching(b).workArea;
  const inside = b.x < area.x + area.width - 50 && b.x + b.width > area.x + 50 && b.y >= area.y - 10 && b.y < area.y + area.height - 50;
  return inside ? b : null;
}

// Where the window was last time. A size from before the wide layout is replaced once.
function startBounds() {
  const saved = visibleBounds(settings.bounds);
  if (!saved || settings.layout === LAYOUT) return saved;
  const { workArea: a } = screen.getDisplayMatching(saved);
  const width = Math.min(DEFAULT_SIZE.width, a.width);
  const height = Math.min(DEFAULT_SIZE.height, a.height);
  const inside = (v, from, room) => Math.round(Math.max(from, Math.min(v, from + room)));
  return { x: inside(saved.x, a.x, a.width - width), y: inside(saved.y, a.y, a.height - height), width, height };
}

const wantsTop = () => Boolean(panel) || settings.alwaysOnTop || raised;

// 'screen-saver' is the level that stays above a borderless game; the usual one doesn't.
function applyPin() {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (!wantsTop()) { mainWin.setAlwaysOnTop(false); return; }
  mainWin.setAlwaysOnTop(true, 'screen-saver');
  if (mainWin.isVisible() && !mainWin.isMinimized()) mainWin.moveTop(); // doesn't take focus
}

function createWindow() {
  const bounds = startBounds();
  mainWin = new BrowserWindow({
    show: !SNAP_DIR,
    ...DEFAULT_SIZE,
    ...(bounds || {}),
    minWidth: MIN_SIZE[0],
    minHeight: MIN_SIZE[1],
    title: 'Mayhem Companion',
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    backgroundColor: '#070b14',
    titleBarStyle: 'hidden',
    titleBarOverlay: TITLEBAR,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      offscreen: Boolean(SNAP_DIR), // dev screenshots: render without showing it
    },
  });
  mainWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  applyPin();
  // Another program (or Windows) can take the pin away: put it back.
  mainWin.on('always-on-top-changed', (_e, onTop) => { if (!onTop && wantsTop()) setImmediate(applyPin); });
  mainWin.on('restore', applyPin);
  mainWin.on('show', applyPin);
  mainWin.on('hide', () => { if (!panel) raised = false; applyPin(); });
  for (const e of ['show', 'hide', 'minimize', 'restore']) mainWin.on(e, updateTabKeys);

  // Over the game, closing or minimizing only puts the panel away, and its edges don't resize it.
  mainWin.on('close', (e) => { if (panel && !quitting) { e.preventDefault(); closePanel(); } });
  mainWin.on('minimize', () => { if (panel && panel.shown) setImmediate(closePanel); });
  mainWin.on('will-resize', (e) => { if (panel) e.preventDefault(); });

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
      settings.bounds = panel ? panel.bounds : mainWin.getBounds();
      settings.layout = LAYOUT;
      saveSettings();
    }, 500);
  };
  mainWin.on('moved', rememberBounds);
  mainWin.on('resized', rememberBounds);
  mainWin.on('closed', () => { mainWin = null; app.quit(); });
}

// The show shortcut. Over League it never takes focus, so the game keeps your keys.
function toggleWindow() {
  if (!mainWin) return;
  if (panel) {
    const { shown } = panel;
    closePanel({ show: false });
    if (shown) return;
  }
  const overLeague = scanner.focus !== 'other';
  const showing = mainWin.isVisible() && !mainWin.isMinimized();
  if (showing && (overLeague ? wantsTop() : mainWin.isFocused())) { mainWin.hide(); return; }
  raised = overLeague;
  if (mainWin.isMinimized()) mainWin.restore();
  if (overLeague) mainWin.showInactive();
  else { mainWin.show(); mainWin.focus(); }
  applyPin();
}

// ---- The panel over the game: this same window, moved there with Ctrl+X in a match ----

// Centred near the top of the game, and ending above the row where the cards have their names:
// the augment reader can't see through it.
const PANEL_GAP = 8;
function panelBounds() {
  const w = scanner.gameWindow;
  const g = w ? screen.screenToDipRect(null, { x: w.x, y: w.y, width: w.w, height: w.h }) : screen.getPrimaryDisplay().bounds;
  const width = Math.min(DEFAULT_SIZE.width, g.width - 2 * PANEL_GAP);
  const height = Math.min(DEFAULT_SIZE.height, Math.floor(g.height * NAMES.y) - 2 * PANEL_GAP);
  return { x: Math.round(g.x + (g.width - width) / 2), y: g.y + PANEL_GAP, width, height };
}

// It never takes focus, so the game keeps your keys. Electron's setFocusable() passes the
// focus on to another program when the window is showing, so the window is always hidden first.
function openPanel() {
  if (!mainWin || mainWin.isDestroyed() || panel) return;
  const minimized = mainWin.isMinimized();
  const maximized = mainWin.isMaximized();
  const back = {
    raised,
    minimized,
    visible: mainWin.isVisible() || minimized,
    bounds: minimized ? mainWin.getNormalBounds() : maximized ? screen.getDisplayMatching(mainWin.getBounds()).workArea : mainWin.getBounds(),
  };
  panel = { ...back, shown: false };
  mainWin.setOpacity(0);
  if (minimized || maximized) mainWin.showInactive(); // only a normal window can be moved
  mainWin.hide();
  mainWin.setFocusable(false);
  mainWin.setMinimumSize(1, 1); // the space above the cards can be lower than the usual minimum
  mainWin.setTitleBarOverlay({ ...TITLEBAR, symbolColor: TITLEBAR.color }); // its buttons don't work there
  send('panel', true);
  showPanel();
}

// On a scaled display a window can end up a pixel or two bigger than asked, so it would grow a
// little every time. Ask for that much less. A move to another scale can need a second try.
function placeWindow(b) {
  const keys = ['x', 'y', 'width', 'height'];
  let ask = b;
  for (let i = 0; i < 3; i++) {
    mainWin.setBounds(ask);
    const got = mainWin.getBounds();
    if (keys.every((k) => got[k] === b[k])) return;
    const close = keys.every((k) => Math.abs(got[k] - b[k]) <= 4);
    ask = close ? Object.fromEntries(keys.map((k) => [k, ask[k] + b[k] - got[k]])) : b;
  }
}

function showPanel() {
  placeWindow(panelBounds());
  panel.shown = true;
  mainWin.showInactive(); // the 'show' event puts it on top
  placeWindow(panelBounds());
  mainWin.setOpacity(0.94);
}

// Another program is in front: out of its way until the game is back.
function hidePanel() {
  panel.shown = false;
  mainWin.hide();
}

// Puts the window back the way it was. show: false leaves it hidden.
function closePanel({ show = true } = {}) {
  if (!panel || !mainWin || mainWin.isDestroyed()) return;
  const back = panel;
  back.shown = false;
  mainWin.setOpacity(0);
  if (mainWin.isMinimized()) mainWin.showInactive(); // a minimized window can't be moved
  mainWin.hide();
  panel = null;
  raised = show && back.raised;
  mainWin.setMinimumSize(...MIN_SIZE);
  placeWindow(back.bounds);
  mainWin.setFocusable(true);
  mainWin.setTitleBarOverlay(TITLEBAR);
  send('panel', false);
  applyPin();
  let ready = null;
  if (show && back.visible) {
    mainWin.showInactive();
    if (back.minimized) mainWin.minimize();
    // It comes up above every normal window, the game too: put it back under the one in use.
    else if (!wantsTop()) ready = scanner.putBehind(mainWin.getNativeWindowHandle()).catch(() => {});
  }
  Promise.resolve(ready).then(() => { if (!panel && mainWin && !mainWin.isDestroyed()) mainWin.setOpacity(1); });
  updateTabKeys();
}

function togglePanel() {
  if (panel) closePanel();
  else openPanel();
}

// The usual global shortcuts don't arrive while the game has the keyboard, so there the
// helper listens for them, and only there.
function onGameKey(key) {
  if (scanner.focus !== 'game' || !mainWin || mainWin.isDestroyed()) return;
  if (key === HOTKEYS.show) toggleWindow();
  else if (!settings.tabShortcuts) return;
  else if (key === HOTKEYS.nextTab) togglePanel();
  else if (key === HOTKEYS.prevTab && mainWin.isVisible() && !mainWin.isMinimized()) send('nav', { dir: panel ? 1 : -1 });
}

function onGameWindow() {
  if (buysWin && !buysWin.isDestroyed() && scanner.gameWindow) buysWin.setBounds(buysBounds());
  if (!panel) return;
  if (scanner.gameWindow === null) closePanel(); // the game is gone
  else if (panel.shown) placeWindow(panelBounds());
}

// Ctrl+Z and Ctrl+X are undo and cut everywhere else, so they are only taken while the client
// is in front during champion select (in the game, see onGameKey). When this window itself is
// in front, app.js handles them (and leaves its text boxes alone).
let tabKeysOn = false;
function updateTabKeys() {
  const st = watcher && watcher.state;
  const inSelect = Boolean(scanner.focus === 'client' && st && st.phase === 'ChampSelect');
  const on = Boolean(settings.tabShortcuts && inSelect && mainWin && !mainWin.isDestroyed() && mainWin.isVisible() && !mainWin.isMinimized());
  if (on === tabKeysOn) return;
  tabKeysOn = on;
  for (const [key, dir] of [[HOTKEYS.prevTab, -1], [HOTKEYS.nextTab, 1]]) {
    if (on) globalShortcut.register(key, () => send('nav', { dir }));
    else globalShortcut.unregister(key);
  }
}

function onLeagueFocus() {
  showBuys();
  if (panel && scanner.focus === 'game' && !panel.shown) showPanel();
  else if (panel && scanner.focus !== 'game' && panel.shown) hidePanel();
  updateTabKeys();
  if (scanner.focus !== 'other' && wantsTop()) applyPin(); // the game may just have covered us
}

const inMatch = () => Boolean(watcher && watcher.state.connected && ['GameStart', 'InProgress', 'Reconnect'].includes(watcher.state.phase));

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
    hotkeys: HOTKEYS,
    view,
    lcu: watcher.state,
    tierList,
    challenge,
    offer,
    update: updater.state,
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
    if (key === 'buysSpot') {
      if (!BUYS_SPOTS.includes(value)) return;
      settings.buysSpot = value;
      if (buysWin && !buysWin.isDestroyed()) buysWin.setBounds(buysBounds());
    } else settings[key] = Boolean(value);
    saveSettings();
    if (key === 'alwaysOnTop') { raised = false; applyPin(); }
    if (key === 'tabShortcuts') updateTabKeys();
    if (key === 'detectAugments') updateDetector();
    if (key === 'augmentOverlay') showOverlay();
    if (key === 'showBuys') updateLive();
    if (key === 'saveAugmentMisses') detector.debugDir = augmentDebugDir();
  });

  ipcMain.handle('open-external', (_e, url) => openExternal(url));
  ipcMain.handle('show-challenge', () => metasrc.showChallenge());
  ipcMain.handle('update-check', () => updater.check());
  ipcMain.handle('update-install', () => updater.install());
  ipcMain.handle('update-notes', () => shell.openExternal(Updater.page(updater.state.version)));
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
      // Live path: read the game's window a few times (nothing is saved or printed but timings).
      for (let i = 0; i < 5; i++) {
        const t = Date.now();
        const seen = await detector.look((part) => detector.readGame(part), []);
        const cards = seen ? seen.found.cards : [];
        console.log(`look ${i + 1}: ${seen ? `${Date.now() - t} ms, offer found: ${cards.map((c) => c.name).join(', ') || 'none'}` : 'no game window'}`);
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    if (typeof flag('--debug-dir') === 'string') detector.debugDir = path.resolve(flag('--debug-dir'));
    const live = flag('--live'); // dev: show a mock page on the main monitor and run the real loop
    if (typeof live === 'string') {
      const d = screen.getPrimaryDisplay();
      const mock = new BrowserWindow({
        x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
        frame: false, show: false, focusable: false, skipTaskbar: true, alwaysOnTop: true,
      });
      // Read the monitor with the mock page instead of the game's window.
      const px = screen.dipToScreenRect(null, d.bounds);
      scanner.scanGame = async (c, width) => {
        const r = await scanner.command(`scan ${Math.round(px.x + px.width * c.x)} ${Math.round(px.y + px.height * c.y)} ${Math.round(px.width * c.w)} ${Math.round(px.height * c.h)} ${width}`);
        return { ...r, found: true, foreground: true, window: { x: px.x, y: px.y, w: px.width, h: px.height } };
      };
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
        const found = await detector.analyzeFile(path.resolve(file), hints);
        const row = found.cards;
        const { width, height } = require('electron').nativeImage.createFromPath(path.resolve(file)).getSize();
        detector.update(found, { id: 0, bounds: { x: 0, y: 0, width, height } });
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
      const { cards: items } = await detector.analyzeFile(path.resolve(file));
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
  scanner.stop();
  app.quit();
}

async function runSnap(dir) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const wc = mainWin.webContents;
  const save = async (name, height = DEFAULT_SIZE.height, width = DEFAULT_SIZE.width) => {
    mainWin.setSize(width, height);
    await wait(700);
    const img = await wc.capturePage();
    fs.writeFileSync(path.join(dir, `${name}.png`), img.toPNG());
    console.log('saved', name);
  };
  fs.mkdirSync(dir, { recursive: true });
  await wait(3000);
  await save('empty');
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
    await save('select-build');
    await wc.executeJavaScript("document.querySelector('[data-tab=bench]') && document.querySelector('[data-tab=bench]').click()");
    await wait(1200);
    await save('select-bench');
  }
  if (typeof SNAP_LOOKUP === 'string') {
    await wc.executeJavaScript(`window.mayhem.lookup(${JSON.stringify(SNAP_LOOKUP)})`);
    for (let i = 0; i < 80 && !['ready', 'error'].includes(view.status); i++) await wait(500);
    await wait(2000);
    await save('build');
    await save('build-narrow', 700, 440);
    await wc.executeJavaScript("document.querySelector('[data-tab=augments]') && document.querySelector('[data-tab=augments]').click()");
    await wait(1500);
    await save('augments');
    await save('augments-narrow', 700, 440);
  }
  if (typeof SNAP_OFFER_IMAGE === 'string') {
    // Show the overlay on top of a screenshot (as its background) and save both windows.
    if (typeof SNAP_LOOKUP === 'string') gameBuild = view.build;
    augmentTiers = await metasrc.getAugmentTierList();
    updateVocabulary();
    const file = path.resolve(SNAP_OFFER_IMAGE);
    const img = require('electron').nativeImage.createFromPath(file);
    const { width, height } = img.getSize();
    const { cards: items } = await detector.analyzeFile(file);
    const raw = { display: { id: 0, bounds: { x: 0, y: 0, width, height } }, items };
    handleOffer(raw, { debugBackground: `data:image/png;base64,${img.toPNG().toString('base64')}` });
    await wait(2500);
    if (overlay) fs.writeFileSync(path.join(dir, 'overlay.png'), (await overlay.webContents.capturePage()).toPNG());
    await save('offer-panel');
    console.log('saved overlay, offer-panel');
  }
  app.quit();
}

// ---- App lifecycle ----

if (!TESTING && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (mainWin) { closePanel(); mainWin.show(); mainWin.focus(); } });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    loadSettings();
    metasrc = new Metasrc({ cacheDir: path.join(app.getPath('userData'), 'metasrc-cache') });
    watcher = new LeagueWatcher();
    scanner = new Scanner();
    scanner.on('focus', onLeagueFocus);
    scanner.on('game-window', onGameWindow);
    scanner.on('key', onGameKey);
    detector = new AugmentDetector({ tmpDir: path.join(app.getPath('temp'), 'mayhem-companion'), scanner, debugDir: augmentDebugDir(), excludeRects });

    if (TEST_SCRAPE) return runTestScrape(TEST_SCRAPE === true ? 'jinx' : TEST_SCRAPE);
    if (TEST_LCU) return runTestLcu();
    if (TEST_AUGMENTS) {
      // Image files to read: every argument that isn't a flag or a flag's value.
      const rest = args.slice(args.indexOf('--test-augments') + 1);
      const valued = new Set(['--champ', '--live', '--reroll', '--debug-dir', '--out']);
      return runTestAugments(rest.filter((a, i) => !a.startsWith('--') && !valued.has(rest[i - 1])));
    }

    live = new LiveGame();
    live.on('update', onLiveUpdate);
    live.on('log', log);
    metasrc.on('challenge', (on) => { challenge = on; send('challenge', on); });
    watcher.on('state', onLcuState);
    watcher.on('log', log);
    detector.on('offer', (raw) => handleOffer(raw));
    detector.on('log', log);
    detector.on('unavailable', (msg) => toast(`Augment detection is off: ${msg}`, 'error'));
    // Only the installed app can update itself: app-update.yml comes with the installer.
    const installed = app.isPackaged && fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'));
    updater = new Updater({ current: app.getVersion(), supported: installed && !SNAP_DIR, busy: inMatch });
    updater.on('state', (s) => send('update', s));
    registerIpc();
    createWindow();
    if (!SNAP_DIR) globalShortcut.register(HOTKEYS.show, () => { if (scanner.focus !== 'game') toggleWindow(); });

    mainWin.webContents.once('did-finish-load', () => {
      if (!SNAP_FAKE_SELECT) watcher.start();
      updater.start();
      refreshTierList(false).then(() => refreshAugmentTiers(false));
      if (typeof SNAP_DIR === 'string') runSnap(SNAP_DIR);
    });
  });

  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('before-quit', () => {
    quitting = true;
    if (watcher) watcher.stop();
    if (detector) detector.stop();
    if (live) live.stop();
    if (updater) updater.stop();
    if (scanner) scanner.stop();
    if (overlay && !overlay.isDestroyed()) overlay.destroy();
    if (metasrc) metasrc.destroy();
  });
  app.on('window-all-closed', () => app.quit());
}
