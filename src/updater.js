// Finds new versions on GitHub and installs them when you ask for it.
//
// Nothing is downloaded or installed by itself: the app says a version is out, and the
// Install button does the rest. electron-updater checks the download against the checksum
// published with the release, runs the installer and starts the new version.

const { EventEmitter } = require('events');

const FIRST_CHECK_MS = 8000; // let the app start first
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const RELEASES = 'https://github.com/sandymon/Mayhem-Companion/releases';

// What went wrong, in words that help.
function explain(e) {
  const text = String((e && e.message) || e || 'unknown error');
  if (/ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ENOTFOUND|ERR_NETWORK|ERR_CONNECTION|ETIMEDOUT|ECONNRE/i.test(text)) return 'No connection to GitHub';
  if (/sha512|checksum/i.test(text)) return 'The download was damaged';
  if (/ENOSPC/i.test(text)) return 'Not enough disk space';
  return text.split('\n')[0].slice(0, 160);
}

class Updater extends EventEmitter {
  // load: gives electron-updater's autoUpdater. busy: true while a restart would be in the way.
  constructor({ current, supported, busy = () => false, load = () => require('electron-updater').autoUpdater }) {
    super();
    Object.assign(this, { supported, busy, load, engine: null, checking: null, timers: [] });
    // status: idle, checking, none, available, downloading, ready, installing or error
    this.state = { status: 'idle', current, supported, version: null, percent: 0, error: null };
  }

  set(change) {
    this.state = { ...this.state, ...change };
    this.emit('state', this.state);
  }

  // The page about a version, for "What's new".
  static page(version) {
    return version ? `${RELEASES}/tag/v${version}` : `${RELEASES}/latest`;
  }

  start() {
    if (!this.supported || this.timers.length) return;
    const check = () => this.check({ quiet: true });
    this.timers = [setTimeout(check, FIRST_CHECK_MS), setInterval(check, CHECK_EVERY_MS)];
  }

  stop() {
    this.timers.forEach(clearTimeout);
    this.timers = [];
  }

  open() {
    if (this.engine) return this.engine;
    const u = this.load(); // loaded on first use, to keep the app's start quick
    u.autoDownload = false;
    u.autoInstallOnAppQuit = false;
    u.logger = null;
    u.on('download-progress', (p) => {
      const percent = Math.floor(p.percent || 0);
      if (this.state.status === 'downloading' && percent !== this.state.percent) this.set({ percent });
    });
    // check() and install() report their own errors; this is for the installer not starting.
    u.on('error', (e) => { if (this.state.status === 'installing') this.set({ status: 'error', error: explain(e) }); });
    this.engine = u;
    return u;
  }

  // quiet: a check on the timer. It only speaks up when there is a new version.
  check({ quiet = false } = {}) {
    if (!this.supported || ['downloading', 'ready', 'installing'].includes(this.state.status)) return Promise.resolve();
    this.checking = this.checking || (async () => {
      const before = this.state;
      if (!quiet) this.set({ status: 'checking', error: null });
      try {
        const r = await this.open().checkForUpdates();
        if (r && r.isUpdateAvailable) this.set({ status: 'available', version: r.updateInfo.version, error: null });
        else this.set({ status: 'none', version: null, error: null });
      } catch (e) {
        if (quiet) this.set({ status: before.status, version: before.version });
        else this.set({ status: 'error', error: explain(e) });
      }
    })().finally(() => { this.checking = null; });
    return this.checking;
  }

  // The Install button: download, then restart into the new version. During a match it stops
  // once downloaded, and the same button (now "Restart") finishes the job.
  async install() {
    if (this.state.status === 'ready') { this.restart(); return; }
    if (!this.supported || !this.state.version || !['available', 'error'].includes(this.state.status)) return;
    this.set({ status: 'downloading', percent: 0, error: null });
    try {
      await this.open().downloadUpdate();
    } catch (e) {
      this.set({ status: 'error', error: explain(e) });
      return;
    }
    this.set({ status: 'ready', percent: 100 });
    if (!this.busy()) this.restart();
  }

  restart() {
    this.set({ status: 'installing' });
    // Silent, and start the app again afterwards.
    setTimeout(() => this.engine.quitAndInstall(true, true), 300);
  }
}

module.exports = { Updater, explain };
