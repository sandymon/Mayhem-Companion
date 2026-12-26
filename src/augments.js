// Reads the augment cards the game is offering you, straight off the screen.
//
// A few times a second while you're in an ARAM: Mayhem game: copy the row of the game's
// window where the cards have their names, read it with Windows' text recognition, and
// match it against the known augment names (cards.js). Rerolls show up as a changed name
// in the same spot on the next look.

const { screen, nativeImage } = require('electron');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { StreamReader } = require('./capture');
const { MIN_CARDS, makeVocabulary, readCards, sameSpot, overlaps, knownCount, byX } = require('./cards');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Parts of the game's window to read (fractions), and the most pixels across to read them at.
// NAMES is the row with the cards' names: small, so it's read at full sharpness, which gets
// more names right than a shrunken picture of the whole cards and costs a third as much.
const NAMES = { x: 0.04, y: 0.36, w: 0.92, h: 0.12, width: 2400 };
// CARDS is taller. It's the second try when a card is missing, and every few looks it checks
// for cards that sit higher or lower than usual.
const CARDS = { x: 0.04, y: 0.3, w: 0.92, h: 0.34, width: 1700 };
const CARDS_EVERY = 5;

const LOST_AFTER = 3; // looks without any card before the labels go away
const KEEP_CARD = 3; // looks a card that can't be read (mid-reroll flip) keeps its name
const MAX_ERRORS = 4; // failed looks in a row before switching to the fallback reader
const MAX_BLANK = 6; // same, for looks that only see one flat colour
const NO_WINDOW_MS = 90000; // same, for not finding the game's window at all

class AugmentDetector extends EventEmitter {
  constructor({ tmpDir, scanner, debugDir = null, intervalMs = 400, excludeRects = () => [] }) {
    super();
    this.tmpDir = tmpDir;
    this.scanner = scanner; // ScanHelper; shared with the shortcuts, so not stopped here
    this.stream = null; // the fallback reader, when it's in use
    this.debugDir = debugDir; // where to keep screens that couldn't be fully read (null = off)
    this.lastDebugSave = 0;
    this.vocab = [];
    this.intervalMs = intervalMs;
    this.excludeRects = excludeRects; // windows of ours to ignore (screen DIP rects)
    this.running = false;
    this.generation = 0; // goes up on every start and stop, so an old loop knows it is over
    this.lastJson = 'null';
    this.reset();
  }

  reset() {
    this.slots = []; // the cards being shown
    this.size = 0; // how many cards the offer has (0 = not known)
    this.misses = 0;
    this.looks = 0;
    this.errors = 0;
    this.blanks = 0;
    this.noWindowSince = 0;
    this.slotsDisplay = null;
  }

  setNames(names) {
    this.vocab = makeVocabulary(names);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.reset();
    this.loop(++this.generation);
  }

  stop() {
    this.running = false;
    this.generation++;
    this.reset();
    this.publish(null);
    if (this.stream) this.stream.stop();
    this.stream = null;
  }

  async loop(generation) {
    while (generation === this.generation) {
      const started = Date.now();
      try {
        if (this.vocab.length) await this.scan();
        this.errors = 0;
      } catch (e) {
        if (generation !== this.generation) return;
        // Nothing thrown here may end the loop: it has to survive the whole match.
        const message = String((e && e.message) || e || 'unknown error');
        this.emit('log', `augment scan failed: ${message}`);
        this.errors++;
        if (!this.stream) {
          if (this.errors >= MAX_ERRORS) this.useFallback(message);
        } else if (/only works on Windows|not available|No Windows OCR/i.test(message)) {
          this.running = false;
          this.generation++;
          this.stream.stop();
          this.stream = null;
          this.emit('unavailable', message);
          return;
        }
      }
      await sleep(Math.max(150, (this.stream ? 800 : this.intervalMs) - (Date.now() - started)));
    }
  }

  useFallback(why) {
    this.emit('log', `switching to the fallback screen reader: ${why}`);
    this.stream = new StreamReader({ tmpDir: this.tmpDir });
    this.errors = 0;
  }

  // One look at the game. Resolves to { lines, area, display }, all in DIPs relative to the
  // display, or null when there is no game to see.
  async readGame(part, display) {
    if (this.stream) {
      const lines = await this.stream.read(display, part, Math.min(part.width, 1700));
      return { lines, area: { x: 0, y: 0, w: display.bounds.width, h: display.bounds.height }, display };
    }
    const r = await this.scanner.scanGame(part, part.width);
    if (!r.found) {
      this.noWindowSince = r.minimized ? 0 : this.noWindowSince || Date.now();
      if (this.noWindowSince && Date.now() - this.noWindowSince > NO_WINDOW_MS) this.useFallback('the game window was not found');
      return null;
    }
    this.noWindowSince = 0;
    this.blanks = r.blank && r.foreground ? this.blanks + 1 : 0;
    if (this.blanks >= MAX_BLANK) { this.useFallback('the game shows up blank'); return null; }
    const win = screen.screenToDipRect(null, { x: r.window.x, y: r.window.y, width: r.window.w, height: r.window.h });
    const on = screen.getDisplayMatching(win);
    const k = win.width / r.window.w;
    const area = { x: win.x - on.bounds.x, y: win.y - on.bounds.y, w: win.width, h: win.height };
    const lines = r.lines.map((l) => ({
      text: l.text,
      x: Math.round(area.x + (l.x - r.window.x) * k),
      y: Math.round(area.y + (l.y - r.window.y) * k),
      w: Math.round(l.w * k),
      h: Math.round(l.h * k),
    }));
    return { lines, area, display: on };
  }

  async scan() {
    const { generation } = this;
    const turn = this.stream ? this.stream.nextDisplay() : null;
    const wide = Boolean(this.stream) || this.looks++ % CARDS_EVERY === CARDS_EVERY - 1;
    const seen = await this.look((part) => this.readGame(part, turn), this.slots, wide);
    if (generation !== this.generation) return; // stopped while reading
    // In the fallback, each look is at one monitor: only the one with the offer counts.
    if (this.stream && this.slots.length && turn.id !== this.slotsDisplay) return;
    const before = this.slots;
    this.update(seen ? seen.found : { cards: [], size: 0 }, seen && seen.display);
    if (this.stream) this.stream.gameDisplayId = this.slots.length ? this.slotsDisplay : null;
    if (seen) await this.maybeSaveDebug(seen, before);
  }

  // Read the names; if a card is missing, read again in a different way and keep the better one.
  async look(read, hints, wide = false) {
    const first = await read(wide ? CARDS : NAMES);
    if (!first) return null;
    first.found = this.findCards(first, hints);
    const { cards, size, strict } = first.found;
    const complete = size && knownCount(cards) === size;
    if (complete || (!hints.length && !strict)) return first;
    const second = await read(wide ? NAMES : CARDS);
    if (!second) return first;
    second.found = this.findCards(second, hints);
    return knownCount(second.found.cards) > knownCount(cards) ? second : first;
  }

  findCards({ lines, area, display }, hints) {
    // Ignore text inside our own windows (e.g. the companion's augment list).
    const own = this.excludeRects().map((r) => ({ x: r.x - display.bounds.x, y: r.y - display.bounds.y, w: r.width, h: r.height }));
    const visible = lines.filter((l) => !own.some((o) => overlaps(o, l)));
    if (process.env.MAYHEM_DEBUG_OCR) console.log(visible.map((l) => `   ocr: "${l.text}" @${l.x},${l.y} h${l.h}`).join('\n'));
    return readCards(visible, this.vocab, area, hints);
  }

  // Smooth over bad reads so the labels don't flicker.
  update({ cards, size }, display) {
    if (cards.length) {
      if (display.id !== this.slotsDisplay || (size && this.size && size !== this.size)) this.slots = [];
      this.size = size || this.size;
      const fresh = cards.map((c) => ({ ...c, age: 0 }));
      const kept = this.slots
        .filter((s) => s.age < KEEP_CARD && !fresh.some((f) => sameSpot(s, f.rect)))
        .map((s) => ({ ...s, age: s.age + 1 }));
      this.slots = [...fresh, ...kept.slice(0, Math.max(0, (this.size || MIN_CARDS) - fresh.length))].sort(byX);
      this.slotsDisplay = display.id;
      this.slotsBounds = display.bounds;
      this.misses = 0;
    } else if (this.slots.length && ++this.misses >= LOST_AFTER) {
      this.slots = [];
      this.size = 0;
    }
    this.publish(this.slots.length
      ? { display: { id: this.slotsDisplay, bounds: this.slotsBounds }, items: this.slots.map(({ age, lineH, ...c }) => c) }
      : null);
  }

  publish(offer) {
    const json = JSON.stringify(offer && offer.items.map((i) => [i.name, Math.round(i.rect.x / 8), Math.round(i.rect.y / 8)]));
    if (json === this.lastJson) return;
    this.lastJson = json;
    this.emit('offer', offer);
  }

  // Keep the screens the reader struggled with, so they can be looked at afterwards:
  // an offer with a card it couldn't read, or an offer that vanished.
  async maybeSaveDebug({ found, lines }, before) {
    if (!this.debugDir) return;
    const { cards, size } = found;
    const partial = cards.length > 0 && !(size && knownCount(cards) === size);
    const lost = cards.length === 0 && before.length > 0 && this.misses === 1;
    if (!partial && !lost) return;
    if (Date.now() - this.lastDebugSave < 2500) return;
    this.lastDebugSave = Date.now();
    try {
      fs.mkdirSync(this.debugDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const base = path.join(this.debugDir, `${stamp}-${lost ? 'lost' : 'partial'}`);
      const png = `${base}.png`;
      await (this.stream || this.scanner).save(png);
      fs.writeFileSync(`${base}.jpg`, nativeImage.createFromPath(png).toJPEG(85));
      fs.unlinkSync(png);
      fs.writeFileSync(`${base}.json`, JSON.stringify({
        size,
        before: before.map((c) => ({ name: c.name, rect: c.rect })),
        read: cards.map((c) => ({ name: c.name, read: c.read, unknown: !!c.unknown, rect: c.rect })),
        ocr: lines,
      }, null, 1));
      // Keep the newest 20 screens.
      const files = fs.readdirSync(this.debugDir).filter((f) => /\.(jpg|json)$/.test(f)).sort();
      for (const f of files.slice(0, Math.max(0, files.length - 40))) fs.unlinkSync(path.join(this.debugDir, f));
    } catch (e) {
      this.emit('log', `could not save augment debug screen: ${e.message}`);
    }
  }

  // The same look as in a game, at a full-screen image file. Used by the tests.
  async analyzeFile(file, hints = []) {
    const seen = await this.look(async (part) => {
      const r = await this.scanner.scanFile(file, part, part.width);
      return { lines: r.lines, area: r.window, display: { id: 0, bounds: { x: 0, y: 0, width: r.window.w, height: r.window.h } } };
    }, hints);
    return seen.found;
  }
}

module.exports = { AugmentDetector, NAMES, CARDS };
