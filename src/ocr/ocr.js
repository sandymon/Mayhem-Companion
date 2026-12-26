// Keeps one PowerShell process running the Windows OCR helper (ocr.ps1), so each
// recognition costs ~100-300 ms instead of a PowerShell start-up every time.

const { spawn } = require('child_process');
const path = require('path');
const readline = require('readline');

// PowerShell needs a real file: in a packaged app that bundles its files into
// app.asar, the script is kept next to it in app.asar.unpacked.
const SCRIPT = path.join(__dirname, 'ocr.ps1').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');

class OcrWorker {
  constructor() {
    this.proc = null;
    this.ready = null;
    this.pending = [];
    this.language = null;
  }

  start() {
    if (this.ready) return this.ready;
    if (process.platform !== 'win32') {
      this.ready = Promise.reject(new Error('Augment detection uses Windows OCR and only works on Windows'));
      return this.ready;
    }
    this.ready = new Promise((resolve, reject) => {
      const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.proc = proc;
      const pending = []; // this process's own jobs, so an old one exiting can't touch the new one's
      this.pending = pending;
      let started = false;
      let stderr = '';
      proc.stderr.on('data', (d) => { stderr += d; });
      readline.createInterface({ input: proc.stdout }).on('line', (line) => {
        let msg;
        try { msg = JSON.parse(line.replace(/^﻿/, '')); } catch { return; }
        if (!started) {
          started = true;
          if (msg.ready) { this.language = msg.language; resolve(); } else reject(new Error(msg.error || 'Windows OCR is not available'));
          return;
        }
        const job = pending.shift();
        if (!job) return;
        clearTimeout(job.timer);
        if (msg.ok) job.resolve(msg); else job.reject(new Error(msg.error || 'OCR failed'));
      });
      proc.on('exit', (code) => {
        const err = new Error(`OCR helper stopped (code ${code}) ${stderr.trim().slice(0, 300)}`);
        if (!started) reject(err);
        for (const job of pending.splice(0)) { clearTimeout(job.timer); job.reject(err); }
        if (this.proc !== proc) return; // already replaced by a newer process
        this.proc = null;
        this.ready = null;
      });
    });
    return this.ready;
  }

  async recognize(imagePath) {
    await this.start();
    return new Promise((resolve, reject) => {
      const job = { resolve, reject };
      job.timer = setTimeout(() => {
        // A stuck helper: restart it on the next call.
        reject(new Error('OCR timed out'));
        this.stop();
      }, 15000);
      this.pending.push(job);
      this.proc.stdin.write(`${imagePath}\n`);
    });
  }

  stop() {
    if (this.proc) {
      try { this.proc.stdin.write('exit\n'); } catch { /* ignore */ }
      try { this.proc.kill(); } catch { /* ignore */ }
    }
    this.proc = null;
    this.ready = null;
  }
}

module.exports = { OcrWorker };
