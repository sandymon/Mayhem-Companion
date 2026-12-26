// Loads ARAM: Mayhem pages from metasrc.com in a hidden Chromium window and
// reads the build out of the rendered page. Results are cached on disk.
//
// metasrc sits behind Cloudflare. A real Chromium usually passes its check on its
// own; if it ever asks for a manual check, the window is shown so you can do it.

const { BrowserWindow, session } = require('electron');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const X = require('./extractors');

const BASE = 'https://www.metasrc.com/lol/mayhem';
const PARTITION = 'persist:metasrc';
const CACHE_TTL_MS = 3 * 60 * 60 * 1000; // builds change once per patch; 3h is plenty
const IDLE_CLOSE_MS = 2 * 60 * 1000; // close the hidden window (~100 MB) when no page was needed for this long
const ALLOWED_HOSTS = [/(^|\.)metasrc\.com$/, /^challenges\.cloudflare\.com$/];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function slugify(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/&.*$/, '') // "Nunu & Willump" -> "nunu"
    .replace(/['.]/g, '')
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

const normalize = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

class Metasrc extends EventEmitter {
  constructor({ cacheDir }) {
    super();
    this.cacheDir = cacheDir;
    fs.mkdirSync(cacheDir, { recursive: true });
    this.win = null;
    this.chain = Promise.resolve();
    this.inflight = new Map();
    this.challengeVisible = false;
    this.setupSession();
  }

  setupSession() {
    const ses = session.fromPartition(PARTITION);
    // Only talk to metasrc (and Cloudflare's check). Ads and trackers in a hidden
    // window would just be fake impressions, so they are not loaded.
    ses.webRequest.onBeforeRequest((details, cb) => {
      let host = '';
      try { host = new URL(details.url).hostname; } catch { /* ignore */ }
      const allowedHost = details.url.startsWith('devtools:') || details.url.startsWith('data:') || ALLOWED_HOSTS.some((re) => re.test(host));
      const heavy = ['image', 'media', 'font'].includes(details.resourceType) && !this.challengeVisible;
      cb({ cancel: !allowedHost || heavy });
    });
  }

  ensureWindow() {
    if (this.win && !this.win.isDestroyed()) return this.win;
    this.win = new BrowserWindow({
      show: false,
      width: 520,
      height: 680,
      title: 'metasrc.com check',
      autoHideMenuBar: true,
      webPreferences: {
        partition: PARTITION,
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this.win.on('close', (e) => {
      // Closing the check window just hides it; it is reused.
      if (!this.quitting) { e.preventDefault(); this.hideChallenge(); }
    });
    return this.win;
  }

  showChallenge() {
    if (this.challengeVisible) return;
    this.challengeVisible = true;
    const w = this.ensureWindow();
    w.setTitle('metasrc.com wants a quick browser check — complete it here');
    w.show();
    w.focus();
    this.emit('challenge', true);
  }

  hideChallenge() {
    if (!this.challengeVisible) return;
    this.challengeVisible = false;
    if (this.win && !this.win.isDestroyed()) this.win.hide();
    this.emit('challenge', false);
  }

  destroy() {
    this.quitting = true;
    clearTimeout(this.idleTimer);
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
  }

  // Serialize page loads through one hidden window.
  enqueue(fn) {
    clearTimeout(this.idleTimer);
    this.queued = (this.queued || 0) + 1;
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {}).then(() => { if (--this.queued === 0) this.closeWhenIdle(); });
    return run;
  }

  // The next page load opens a new window; cookies and cache are kept in the session.
  closeWhenIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.queued || this.challengeVisible) return;
      if (this.win && !this.win.isDestroyed()) this.win.destroy();
      this.win = null;
    }, IDLE_CLOSE_MS);
  }

  async loadAndExtract(url, statusFn, extractFn, { timeoutMs = 30000, challengeTimeoutMs = 180000 } = {}) {
    const w = this.ensureWindow();
    w.webContents.loadURL(url).catch(() => { /* redirects/aborts are handled by polling below */ });
    const started = Date.now();
    let challengeSince = 0;
    let loadedSince = 0;
    for (;;) {
      await sleep(400);
      if (w.isDestroyed()) throw new Error('Window closed');
      let status = 'loading';
      try {
        status = await w.webContents.executeJavaScript(`(${statusFn})()`, true);
      } catch { /* page navigating */ }

      if (status === 'ready') {
        const data = await w.webContents.executeJavaScript(`(${extractFn})()`, true);
        this.hideChallenge();
        return data;
      }
      if (status === 'notfound') throw new Error('metasrc has no ARAM: Mayhem page for this champion');
      if (status === 'challenge') {
        if (!challengeSince) challengeSince = Date.now();
        // Give the automatic check a few seconds before asking you.
        if (Date.now() - challengeSince > 6000) this.showChallenge();
        if (Date.now() - challengeSince > challengeTimeoutMs) {
          this.hideChallenge();
          throw new Error('metasrc browser check was not completed');
        }
        continue;
      }
      challengeSince = 0;
      if (status === 'loaded') {
        if (!loadedSince) loadedSince = Date.now();
        if (Date.now() - loadedSince > 8000) throw new Error('The metasrc page did not contain an ARAM: Mayhem build');
      }
      if (!this.challengeVisible && Date.now() - started > timeoutMs) throw new Error('Timed out loading metasrc');
    }
  }

  cachePath(key) {
    return path.join(this.cacheDir, key.replace(/[^a-z0-9_-]/gi, '_') + '.json');
  }

  readCache(key, maxAge = CACHE_TTL_MS) {
    try {
      const entry = JSON.parse(fs.readFileSync(this.cachePath(key), 'utf8'));
      if (Date.now() - entry.time <= maxAge) return entry.data;
    } catch { /* no cache */ }
    return null;
  }

  writeCache(key, data) {
    try { fs.writeFileSync(this.cachePath(key), JSON.stringify({ time: Date.now(), data })); } catch { /* ignore */ }
  }

  cached(key, loader, { force = false } = {}) {
    if (!force) {
      const hit = this.readCache(key);
      if (hit) return Promise.resolve(hit);
    }
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = this.enqueue(loader)
      .then((data) => { this.writeCache(key, data); return data; })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  buildUrl(slug) {
    return `${BASE}/champions/${encodeURIComponent(slug)}/build`;
  }

  getBuild(slug, opts) {
    // Bump the "v" when the extractor changes so old cached results are ignored.
    return this.cached(`build-v2-${slug}`, () => this.loadAndExtract(this.buildUrl(slug), X.buildPageStatus, X.extractBuildPage), opts);
  }

  getTierList(opts) {
    return this.cached('tierlist', () => this.loadAndExtract(`${BASE}/tier-list`, X.tierListStatus, X.extractTierList), opts);
  }

  getAugmentTierList(opts) {
    return this.cached('augments-v1', () => this.loadAndExtract(`${BASE}/tier-list/augments`, X.augmentTierListStatus, X.extractAugmentTierList), opts);
  }

  staleAugmentTierList() {
    return this.readCache('augments-v1', Infinity);
  }

  // Last cached tier list, however old (used for names/slugs before a fresh one loads).
  staleTierList() {
    return this.readCache('tierlist', Infinity);
  }
}

function resolveSlug(championName, tierList) {
  const n = normalize(championName);
  const hit = tierList && tierList.champions.find((c) => normalize(c.name) === n || normalize(c.slug) === n);
  return hit ? hit.slug : slugify(championName);
}

module.exports = { Metasrc, resolveSlug, slugify, normalize, BASE };
