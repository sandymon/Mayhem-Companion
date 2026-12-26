// The fallback way to read the screen, for when ScanHelper can't: a hidden page keeps a
// low-frame-rate stream of each monitor open, and a PowerShell helper reads the text.
// Slower and heavier than ScanHelper, but it needs nothing beyond Electron and Windows.

const { BrowserWindow, desktopCapturer, screen } = require('electron');
const fs = require('fs');
const path = require('path');
const { OcrWorker } = require('./ocr/ocr');

const GRAB_TIMEOUT_MS = 3000;

function withTimeout(promise, ms, message) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

class StreamReader {
  constructor({ tmpDir }) {
    fs.mkdirSync(tmpDir, { recursive: true });
    this.tmpDir = tmpDir;
    this.ocr = new OcrWorker();
    this.files = 0;
    this.turn = 0;
    this.gameDisplayId = null; // the monitor showing an offer right now
  }

  // This look's monitor: the one with the offer, or else each in turn, main monitor first.
  nextDisplay() {
    const displays = screen.getAllDisplays();
    const known = displays.find((d) => d.id === this.gameDisplayId);
    if (known) return known;
    const primary = screen.getPrimaryDisplay();
    const ordered = [primary, ...displays.filter((d) => d.id !== primary.id)];
    return ordered[this.turn++ % ordered.length];
  }

  // Stream size: at most ~1850 px wide, plenty for the card names.
  captureSize(display) {
    const w = Math.round(display.size.width * display.scaleFactor);
    const h = Math.round(display.size.height * display.scaleFactor);
    const k = Math.min(1, 1850 / w);
    return { width: Math.round(w * k), height: Math.round(h * k) };
  }

  async open() {
    const displays = screen.getAllDisplays();
    const signature = displays.map((d) => `${d.id}:${d.size.width}x${d.size.height}`).join('|');
    if (this.win && !this.win.isDestroyed() && this.signature === signature) return;
    this.close();
    const win = new BrowserWindow({
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    });
    this.win = win;
    await win.loadFile(path.join(__dirname, 'renderer', 'capture.html'));
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    const list = displays.map((d) => {
      const src = sources.find((s) => String(s.display_id) === String(d.id)) || (sources.length === 1 ? sources[0] : null);
      return src && { displayId: String(d.id), sourceId: src.id, ...this.captureSize(d) };
    }).filter(Boolean);
    await win.webContents.executeJavaScript(`startStreams(${JSON.stringify(list)})`);
    this.signature = signature;
  }

  // Text in part of a monitor (crop: fractions). Rects are in DIPs, relative to the monitor.
  async read(display, crop, maxWidth) {
    try {
      const frame = await withTimeout((async () => {
        await this.open();
        return this.win.webContents.executeJavaScript(
          `grabCrop(${JSON.stringify(String(display.id))}, ${JSON.stringify(crop)}, ${maxWidth})`,
        );
      })(), GRAB_TIMEOUT_MS + (this.signature ? 0 : 5000), 'no frame from the screen');
      if (!frame) throw new Error('the screen stream ended');
      // Rotate files so a write never collides with the one being read.
      this.file = path.join(this.tmpDir, `augment-scan-${this.files++ % 4}.png`);
      fs.writeFileSync(this.file, Buffer.from(frame.png, 'base64'));
      const { lines = [] } = await this.ocr.recognize(this.file);
      const k = display.bounds.width / frame.frameWidth;
      const at = (v, from) => Math.round((from + v / frame.scale) * k);
      return lines.map((l) => ({ text: l.text, x: at(l.x, frame.crop.x), y: at(l.y, frame.crop.y), w: at(l.w, 0), h: at(l.h, 0) }));
    } catch (e) {
      this.close(); // the next look opens fresh streams
      throw e || new Error('no frame from the screen'); // a dropped frame can reject with no error at all
    }
  }

  async save(file) {
    if (this.file) fs.copyFileSync(this.file, file);
  }

  close() {
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
    this.signature = null;
  }

  stop() {
    this.close();
    this.ocr.stop();
    this.gameDisplayId = null;
  }
}

module.exports = { StreamReader };
