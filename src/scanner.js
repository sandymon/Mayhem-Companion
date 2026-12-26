// Client for ScanHelper.exe (src/native): a small native program that finds the League
// window, captures one strip of it and reads the text with Windows OCR, all in memory.
// It also says when League comes to the front or leaves it, and where the game's window is, for
// the shortcuts and the panel over the game.
//
// One command per line in, one JSON reply per line out, answered in order. Lines with an
// "event" are news, not replies.

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const path = require('path');
const readline = require('readline');

const EXE = path.join(__dirname, 'native', 'ScanHelper.exe').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const REPLY_TIMEOUT_MS = 5000;

class Scanner extends EventEmitter {
  constructor({ exe = EXE } = {}) {
    super();
    this.exe = exe;
    this.proc = null;
    this.ready = null;
    this.pending = [];
    this.focus = 'other';
    this.gameWindow = undefined; // { x, y, w, h } in screen pixels, null = no game, undefined = not known
  }

  start() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      const proc = spawn(this.exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      this.proc = proc;
      let started = false;
      const fail = (err) => {
        if (this.proc === proc) { this.proc = null; this.ready = null; this.setFocus('other'); }
        if (!started) reject(err);
        started = true;
        if (proc.jobs) for (const job of proc.jobs.splice(0)) { clearTimeout(job.timer); job.reject(err); }
      };
      proc.jobs = [];
      this.pending = proc.jobs;
      const startTimer = setTimeout(() => { fail(new Error('scan helper did not start')); proc.kill(); }, 5000);
      proc.on('error', (e) => { clearTimeout(startTimer); fail(new Error(`scan helper: ${e.message}`)); });
      proc.on('exit', (code) => { clearTimeout(startTimer); fail(new Error(`scan helper stopped (code ${code})`)); });
      proc.stdin.on('error', () => { /* the exit handler reports it */ });
      readline.createInterface({ input: proc.stdout }).on('line', (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (!started) {
          clearTimeout(startTimer);
          if (msg.ready) { started = true; resolve(); } else fail(new Error(msg.error || 'Windows OCR is not available'));
          return;
        }
        if (msg.event === 'focus') {
          if (this.proc !== proc) return;
          if (msg.game !== undefined) this.setGameWindow(msg.game);
          this.setFocus(msg.window);
          return;
        }
        if (msg.event === 'key') { if (this.proc === proc) this.emit('key', msg.key); return; }
        const job = proc.jobs.shift();
        if (!job) return;
        clearTimeout(job.timer);
        if (msg.ok) job.resolve(msg); else job.reject(new Error(msg.error || 'scan failed'));
      });
    });
    return this.ready;
  }

  setFocus(window) {
    if (window === this.focus) return;
    this.focus = window;
    this.emit('focus', window); // 'game', 'client' or 'other'
  }

  setGameWindow(rect) {
    if (JSON.stringify(rect) === JSON.stringify(this.gameWindow)) return;
    this.gameWindow = rect;
    this.emit('game-window', rect);
  }

  async command(line) {
    await this.start();
    const proc = this.proc;
    if (!proc) throw new Error('scan helper stopped');
    return new Promise((resolve, reject) => {
      const job = { resolve, reject };
      // Stuck: drop this process; the next command starts a new one.
      job.timer = setTimeout(() => { reject(new Error('scan timed out')); proc.kill(); }, REPLY_TIMEOUT_MS);
      proc.jobs.push(job);
      proc.stdin.write(`${line}\n`);
    });
  }

  // OCR of part of the game's window. crop: fractions { x, y, w, h }. Pixels in the reply
  // are screen pixels. found: false when there is no game window.
  scanGame(crop, width) {
    return this.command(`game ${crop.x} ${crop.y} ${crop.w} ${crop.h} ${width}`);
  }

  // The same for a full-screen image file. Used by the tests.
  scanFile(file, crop, width) {
    return this.command(`file ${crop.x} ${crop.y} ${crop.w} ${crop.h} ${width} ${file}`);
  }

  // Puts one of our own windows right under the window that's in front, without activating it.
  async putBehind(handle) {
    if (this.proc) await this.command(`behind ${handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE()}`);
  }

  // The strip that was read last, as a PNG file (for the saved "misses").
  save(file) {
    return this.command(`save ${file}`);
  }

  stop() {
    const proc = this.proc;
    this.proc = null;
    this.ready = null;
    this.gameWindow = undefined;
    this.setFocus('other');
    if (!proc) return;
    for (const job of proc.jobs.splice(0)) { clearTimeout(job.timer); job.reject(new Error('scan helper stopped')); }
    try { proc.stdin.end('exit\n'); } catch { /* already gone */ }
    setTimeout(() => { if (proc.exitCode === null) proc.kill(); }, 1000).unref();
  }
}

module.exports = { Scanner };
