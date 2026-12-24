// Reads the augment cards the game is offering you, straight off the screen.
//
// Every ~0.8 s while you're in an ARAM: Mayhem game: grab the game's monitor,
// crop the strip where the 3 cards have their names, read it with Windows OCR, and
// match the lines against the known augment names. The cards' names are the
// biggest text on them and sit in one row, which is how an offer is recognized.
// Rerolls show up as a changed name in the same spot on the next scan.

const { BrowserWindow, desktopCapturer, screen, nativeImage } = require('electron');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { OcrWorker } = require('./ocr/ocr');

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The strip of the screen with the cards' names (fractions of the screen). The names
// sit at ~40% of the height; long ones wrap onto a second line. Reading just this
// strip is faster, and Windows OCR gives up less often than on the whole busy screen.
const CROP = { x: 0.04, y: 0.3, w: 0.92, h: 0.34 };
const OCR_MAX_WIDTH = 1700;
// Windows OCR now and then reads nothing at all off a screen full of clear text, while
// a slightly different picture of it (the next frame, a bit smaller) reads fine. When
// an offer is on screen and the first read misses a card, a second one is made at this
// width.
const RETRY_WIDTH = 1360;

const knownCount = (row) => row.filter((r) => !r.unknown).length;

function levenshtein(a, b) {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

const similarity = (a, b) => (a.length && b.length ? 1 - levenshtein(a, b) / Math.max(a.length, b.length) : 0);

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

// Is `rect` where card `card` has its name? (Names are centered, so a rerolled
// name of a different length still has the same center.)
const sameSpot = (card, rect) => Math.abs(centerX(card.rect) - centerX(rect)) < Math.max(card.rect.w, rect.w) * 0.6
  && Math.abs(card.rect.y - rect.y) < (card.lineH || card.rect.h) * 1.5;

// Could OCR line `l` be the first line of a name at card spot `card`?
const atSpot = (l, card) => {
  const h = card.lineH || card.rect.h;
  return Math.abs(l.y - card.rect.y) <= h * 1.1
    && Math.abs(l.h - h) <= Math.max(3, h * 0.35)
    && Math.abs(centerX(l) - centerX(card.rect)) <= Math.max(card.rect.w, l.w) * 0.6
    && norm(l.text).length >= 3 && l.text.length <= 32;
};

// The three cards are evenly spaced, about 20 name-heights apart (center to center).
// Names that only line up by chance, like the title of an item tooltip, aren't.
function spacedLikeCards(cards) {
  if (cards.length < 2) return true;
  const xs = cards.map((c) => centerX(c.rect)).sort((a, b) => a - b);
  const h = cards.reduce((s, c) => s + (c.lineH || c.rect.h), 0) / cards.length;
  const gaps = xs.slice(1).map((x, i) => x - xs[i]);
  if (gaps.length === 1) return gaps[0] >= h * 12 && gaps[0] <= h * 70; // neighbours, or the outer two
  const g = (gaps[0] + gaps[1]) / 2;
  return Math.abs(gaps[0] - gaps[1]) <= g * 0.15 && g >= h * 12 && g <= h * 35;
}

// OCR lines -> lines that are (very likely) augment names.
function matchLines(lines, vocab) {
  const cands = [];
  lines.forEach((l, i) => {
    cands.push({ text: l.text, rect: l, lineH: l.h });
    // Long names can wrap onto a second line of the same size, right below.
    lines.forEach((n, j) => {
      if (j === i) return;
      const below = n.y > l.y && n.y - (l.y + l.h) < l.h * 0.9;
      const sameSize = Math.abs(n.h - l.h) <= Math.max(3, l.h * 0.35);
      const aligned = Math.abs(centerX(n) - centerX(l)) < Math.max(l.w, n.w) * 0.6;
      if (below && sameSize && aligned) cands.push({ text: `${l.text} ${n.text}`, rect: union(l, n), lineH: l.h });
    });
  });

  const found = [];
  for (const c of cands) {
    const k = norm(c.text);
    if (k.length < 3 || k.length > 45) continue;
    let best = null;
    for (const v of vocab) {
      if (Math.abs(v.key.length - k.length) > Math.max(3, v.key.length * 0.35)) continue;
      const s = similarity(k, v.key);
      if (!best || s > best.s) best = { v, s };
    }
    if (!best) continue;
    const len = best.v.key.length;
    const need = len <= 5 ? 1 : len <= 9 ? 0.85 : 0.78;
    if (best.s >= need) found.push({ name: best.v.name, score: best.s, rect: c.rect, lineH: c.lineH, text: c.text });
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
  for (const f of kept) {
    const row = kept.filter((g) => Math.abs(g.rect.y - f.rect.y) <= Math.max(f.lineH, g.lineH) * 1.5
      && Math.abs(g.lineH - f.lineH) <= Math.max(4, f.lineH * 0.4));
    const names = new Set(row.map((r) => r.name));
    if (names.size > best.length) best = row;
  }
  return best.sort((a, b) => a.rect.x - b.rect.x).slice(0, 3);
}

class AugmentDetector extends EventEmitter {
  constructor({ tmpDir, debugDir = null, intervalMs = 800, excludeRects = () => [] }) {
    super();
    this.debugDir = debugDir; // where to keep screens that couldn't be fully read (null = off)
    this.lastDebugSave = 0;
    this.ocr = new OcrWorker();
    this.vocab = [];
    this.intervalMs = intervalMs;
    this.excludeRects = excludeRects; // windows of ours to ignore (screen DIP rects)
    fs.mkdirSync(tmpDir, { recursive: true });
    this.tmpDir = tmpDir;
    this.scanCount = 0;
    this.running = false;
    this.slots = [];
    this.misses = 0;
    this.lastJson = 'null';
    this.gameDisplayId = null;
    this.rotate = 0;
  }

  setNames(names) {
    this.vocab = makeVocabulary(names);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.loop();
  }

  stop() {
    this.running = false;
    this.slots = [];
    this.misses = 0;
    this.gameDisplayId = null;
    this.publish(null);
    this.closeStreams();
    this.ocr.stop();
  }

  async loop() {
    while (this.running) {
      const started = Date.now();
      try {
        if (this.vocab.length) await this.scan();
      } catch (e) {
        this.emit('log', `augment scan failed: ${e.message}`);
        if (/only works on Windows|not available|No Windows OCR/i.test(e.message)) {
          this.emit('unavailable', e.message);
          this.running = false;
          return;
        }
      }
      await sleep(Math.max(300, this.intervalMs - (Date.now() - started)));
    }
  }

  pickDisplay() {
    const displays = screen.getAllDisplays();
    const known = displays.find((d) => d.id === this.gameDisplayId);
    if (known) return known;
    // Until an offer has been seen, take turns, starting with the main monitor.
    const primary = screen.getPrimaryDisplay();
    const ordered = [primary, ...displays.filter((d) => d.id !== primary.id)];
    return ordered[this.rotate++ % ordered.length];
  }

  // Stream size: at most ~1850 px wide, plenty for the card names.
  captureSize(display) {
    const w = Math.round(display.size.width * display.scaleFactor);
    const h = Math.round(display.size.height * display.scaleFactor);
    const k = Math.min(1, 1850 / w);
    return { width: Math.round(w * k), height: Math.round(h * k) };
  }

  // A hidden page keeps one low-frame-rate stream per monitor open during the game.
  async ensureStreams() {
    const displays = screen.getAllDisplays();
    const signature = displays.map((d) => `${d.id}:${d.size.width}x${d.size.height}`).join('|');
    if (this.captureWin && !this.captureWin.isDestroyed() && this.streamSignature === signature) return;
    this.closeStreams();
    this.captureWin = new BrowserWindow({
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    });
    await this.captureWin.loadFile(path.join(__dirname, 'renderer', 'capture.html'));
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    const list = displays.map((d) => {
      const src = sources.find((s) => String(s.display_id) === String(d.id)) || (sources.length === 1 ? sources[0] : null);
      return src && { displayId: String(d.id), sourceId: src.id, ...this.captureSize(d) };
    }).filter(Boolean);
    await this.captureWin.webContents.executeJavaScript(`startStreams(${JSON.stringify(list)})`);
    this.streamSignature = signature;
  }

  closeStreams() {
    if (this.captureWin && !this.captureWin.isDestroyed()) this.captureWin.destroy();
    this.captureWin = null;
    this.streamSignature = null;
  }

  async grab(display, maxWidth) {
    const frame = await this.captureWin.webContents.executeJavaScript(
      `grabCrop(${JSON.stringify(String(display.id))}, ${JSON.stringify(CROP)}, ${maxWidth})`,
    );
    if (!frame) { this.closeStreams(); return null; } // stream ended (monitor change); reopen next scan
    return { png: Buffer.from(frame.png, 'base64'), frame };
  }

  async scan() {
    await this.ensureStreams();
    const display = this.pickDisplay();
    const before = this.slotsDisplay === display.id ? this.slots : [];
    let shot = await this.grab(display, OCR_MAX_WIDTH);
    if (!shot) return;
    let row = await this.analyzeCrop(shot.png, shot.frame, display, before);
    if (this.worthRetry(row, before)) {
      const firstLines = this.lastLines;
      const again = await this.grab(display, RETRY_WIDTH);
      const row2 = again ? await this.analyzeCrop(again.png, again.frame, display, before) : [];
      if (knownCount(row2) > knownCount(row)) { row = row2; shot = again; } else this.lastLines = firstLines;
    }
    if (row.length >= 2) this.gameDisplayId = display.id;
    this.update(row, display);
    this.maybeSaveDebug(shot.png, row, before);
  }

  // Read again? Only when an offer is (or looks to be) on screen and a card is missing.
  worthRetry(row, before) {
    const full = row.length === 3 && knownCount(row) === 3;
    return !full && (before.length > 0 || this.lastStrict > 0);
  }

  // Keep the screens the reader struggled with, so they can be looked at afterwards:
  // an offer with a card it couldn't read, or an offer that vanished.
  maybeSaveDebug(png, row, before) {
    if (!this.debugDir) return;
    const partial = row.length > 0 && (row.length < 3 || row.some((r) => r.unknown));
    const lost = row.length === 0 && before.length > 0 && this.misses === 1;
    if (!partial && !lost) return;
    if (Date.now() - this.lastDebugSave < 2500) return;
    this.lastDebugSave = Date.now();
    try {
      fs.mkdirSync(this.debugDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const base = path.join(this.debugDir, `${stamp}-${lost ? 'lost' : 'partial'}`);
      fs.writeFileSync(`${base}.jpg`, nativeImage.createFromBuffer(png).toJPEG(85));
      fs.writeFileSync(`${base}.json`, JSON.stringify({
        before: before.map((c) => ({ name: c.name, rect: c.rect })),
        read: row.map((c) => ({ name: c.name, read: c.read, unknown: !!c.unknown, rect: c.rect })),
        ocr: this.lastLines,
      }, null, 1));
      // Keep the newest 20 screens.
      const files = fs.readdirSync(this.debugDir).filter((f) => /\.(jpg|json)$/.test(f)).sort();
      for (const f of files.slice(0, Math.max(0, files.length - 40))) fs.unlinkSync(path.join(this.debugDir, f));
    } catch (e) {
      this.emit('log', `could not save augment debug screen: ${e.message}`);
    }
  }

  // Same as a scan (second try included), for a screenshot (NativeImage). Used by the tests.
  async analyze(img, display, hints = []) {
    const first = await this.analyzeImage(img, display, hints, OCR_MAX_WIDTH);
    if (!this.worthRetry(first, hints)) return first;
    const second = await this.analyzeImage(img, display, hints, RETRY_WIDTH);
    return knownCount(second) > knownCount(first) ? second : first;
  }

  async analyzeImage(img, display, hints, maxWidth) {
    const { width: W, height: H } = img.getSize();
    if (!W || !H) return [];
    const crop = { x: Math.round(W * CROP.x), y: Math.round(H * CROP.y), w: Math.round(W * CROP.w), h: Math.round(H * CROP.h) };
    let part = img.crop({ x: crop.x, y: crop.y, width: crop.w, height: crop.h });
    const scale = Math.min(1, maxWidth / crop.w);
    if (scale < 1) part = part.resize({ width: Math.round(crop.w * scale), quality: 'good' });
    return this.analyzeCrop(part.toPNG(), { frameWidth: W, crop, scale }, display, hints);
  }

  // png: the cropped middle of the screen. Returns the offered augments with rects
  // in DIPs relative to the display.
  async analyzeCrop(png, { frameWidth, crop, scale }, display, hints = []) {
    // Rotate files so a write never collides with the one being read.
    const file = path.join(this.tmpDir, `augment-scan-${this.scanCount++ % 4}.png`);
    fs.writeFileSync(file, png);
    const ocr = await this.ocr.recognize(file);

    const dipPerPx = display.bounds.width / frameWidth;
    const toDip = (r) => ({
      x: Math.round((crop.x + r.x / scale) * dipPerPx),
      y: Math.round((crop.y + r.y / scale) * dipPerPx),
      w: Math.round((r.w / scale) * dipPerPx),
      h: Math.round((r.h / scale) * dipPerPx),
    });
    // Ignore text inside our own windows (e.g. the companion's augment list).
    const excluded = this.excludeRects().map((r) => ({ x: r.x - display.bounds.x, y: r.y - display.bounds.y, w: r.width, h: r.height }));
    const lines = (ocr.lines || [])
      .map((l) => ({ ...toDip(l), text: l.text }))
      .filter((l) => !excluded.some((e) => overlaps(e, l)));
    if (process.env.MAYHEM_DEBUG_OCR) console.log(lines.map((l) => `   ocr: "${l.text}" @${l.x},${l.y} h${l.h}`).join('\n'));
    this.lastLines = lines;
    return this.readCards(lines, hints);
  }

  // The names on the cards. Strict matches first; then other text of the same size
  // in a card's name spot (a misread like "Den" for "Deft", a freshly rerolled card,
  // or a name metasrc doesn't know). `hints` are the cards seen on the last scans.
  readCards(lines, hints = []) {
    const strict = pickOfferRow(matchLines(lines, this.vocab));
    this.lastStrict = strict.length;
    const row = strict.map((f) => ({ name: f.name, rect: f.rect, read: f.text, lineH: f.lineH }));
    if (!row.length) return []; // no name read at all: not an offer screen (or the screen closed)
    const free = (rect) => row.every((r) => !sameSpot(r, rect));

    // 1. Where a card's name was a moment ago (catches the new name after a reroll).
    for (const h of hints) {
      if (row.length >= 3 || !free(h.rect)) continue;
      const spot = lines.filter((l) => atSpot(l, h)).sort((a, b) => Math.abs(a.y - h.rect.y) - Math.abs(b.y - h.rect.y))[0];
      if (spot) row.push(this.readSpot(spot, lines));
    }
    // 2. Same-size text in the same row as the names we did read.
    const { lineH: h, rect: { y } } = row[0];
    for (const l of lines) {
      if (row.length >= 3) break;
      if (Math.abs(l.y - y) > h * 0.6 || Math.abs(l.h - h) > Math.max(3, h * 0.3)) continue;
      if (norm(l.text).length < 3 || l.text.length > 32) continue;
      if (!row.every((r) => Math.abs(centerX(r.rect) - centerX(l)) > Math.max(r.rect.w, l.w) * 0.8)) continue;
      row.push(this.readSpot(l, lines));
    }

    // A name that sits exactly where a card of the offer we're showing has its name
    // is that card. Otherwise it takes two names spaced like the cards: one name, or
    // names lined up by chance, could be a tooltip during the fight.
    const byX = (a, b) => a.rect.x - b.rect.x;
    if (strict.some((s) => hints.some((c) => sameSpot(c, s.rect)))) return row.sort(byX);
    if (knownCount(row) < 2) return [];
    if (spacedLikeCards(row)) return row.sort(byX);
    const known = row.filter((r) => !r.unknown); // a stray line in the row: find two cards
    for (let i = 0; i < known.length; i++) {
      for (let j = i + 1; j < known.length; j++) {
        if (spacedLikeCards([known[i], known[j]])) return [known[i], known[j]].sort(byX);
      }
    }
    return [];
  }

  // Text in a card's name spot -> a card (with the wrapped second line, if any).
  readSpot(l, lines) {
    const next = lines.find((n) => n !== l && n.y > l.y && n.y - (l.y + l.h) < l.h * 0.9
      && Math.abs(n.h - l.h) <= Math.max(3, l.h * 0.35) && Math.abs(centerX(n) - centerX(l)) < Math.max(l.w, n.w) * 0.6);
    const one = { x: l.x, y: l.y, w: l.w, h: l.h };
    if (next) {
      const both = this.looseMatch(`${l.text} ${next.text}`);
      if (both) return { name: both, rect: union(one, next), read: `${l.text} ${next.text}`, lineH: l.h };
    }
    const guess = this.looseMatch(l.text);
    return guess
      ? { name: guess, rect: one, read: l.text, lineH: l.h }
      : { name: l.text.trim(), rect: one, read: l.text, lineH: l.h, unknown: true };
  }

  // Best vocabulary name for text we already believe is a card title.
  looseMatch(text) {
    const k = norm(text);
    if (k.length < 3) return null;
    let best = { s: 0 };
    let second = 0;
    for (const v of this.vocab) {
      const s = similarity(k, v.key);
      if (s > best.s) { second = best.s; best = { s, v }; } else if (s > second) second = s;
    }
    return best.v && best.s >= 0.5 && best.s - second >= 0.1 ? best.v.name : null;
  }

  async analyzeFile(file, hints = []) {
    const img = nativeImage.createFromPath(file);
    const { width, height } = img.getSize();
    return this.analyze(img, { id: 0, bounds: { x: 0, y: 0, width, height } }, hints);
  }

  // Smooth over bad reads so the labels don't flicker. A card we couldn't read
  // this time (mid-reroll flip) keeps its last name for up to 2 scans.
  update(row, display) {
    if (this.slotsDisplay !== display.id) this.slots = [];
    if (row.length) {
      const fresh = row.map((r) => ({ ...r, age: 0 }));
      const kept = fresh.length >= 3 ? [] : this.slots
        .filter((s) => s.age < 2 && !fresh.some((f) => sameSpot(s, f.rect)))
        .map((s) => ({ ...s, age: s.age + 1 }));
      this.slots = [...fresh, ...kept.slice(0, 3 - fresh.length)].sort((a, b) => a.rect.x - b.rect.x);
      this.slotsDisplay = display.id;
      this.misses = 0;
    } else if (this.slots.length && ++this.misses >= 3) {
      this.slots = [];
    }
    this.publish(this.slots.length
      ? { display: { id: display.id, bounds: display.bounds }, items: this.slots.map(({ age, lineH, ...c }) => c) }
      : null);
  }

  publish(offer) {
    const json = JSON.stringify(offer && offer.items.map((i) => [i.name, Math.round(i.rect.x / 8), Math.round(i.rect.y / 8)]));
    if (json === this.lastJson) return;
    this.lastJson = json;
    this.emit('offer', offer);
  }
}

module.exports = { AugmentDetector, matchLines, pickOfferRow, makeVocabulary, norm };
