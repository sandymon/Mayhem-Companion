const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { Updater } = require('../src/updater');

function setup({ latest = '1.2.0', busy = false, fail = {}, supported = true } = {}) {
  const engine = Object.assign(new EventEmitter(), {
    calls: [],
    async checkForUpdates() { this.calls.push('check'); if (fail.check) throw new Error(fail.check); return { isUpdateAvailable: latest !== '1.1.0', updateInfo: { version: latest } }; },
    async downloadUpdate() { this.calls.push('download'); if (fail.download) throw new Error(fail.download); this.emit('download-progress', { percent: 41.7 }); },
    quitAndInstall(silent, run) { this.calls.push(`install ${silent} ${run}`); if (fail.install) this.emit('error', new Error(fail.install)); },
  });
  const u = new Updater({ current: '1.1.0', supported, busy: () => busy, load: () => engine });
  const seen = []; u.on('state', (s) => seen.push(s.status === 'downloading' ? `downloading ${s.percent}` : s.status));
  return { u, engine, seen, fail };
}
const later = () => new Promise((r) => setTimeout(r, 350));

test('nothing is downloaded until Install is pressed', async () => {
  const { u, engine } = setup();
  await u.check({ quiet: true });
  assert.strictEqual(u.state.status, 'available'); assert.strictEqual(u.state.version, '1.2.0');
  assert.strictEqual(engine.autoDownload, false); assert.strictEqual(engine.autoInstallOnAppQuit, false);
  assert.deepStrictEqual(engine.calls, ['check']);
});

test('Install downloads, then restarts into the new version', async () => {
  const { u, engine, seen } = setup();
  await u.check(); await u.install(); await later();
  assert.deepStrictEqual(engine.calls, ['check', 'download', 'install true true']);
  assert.deepStrictEqual(seen, ['checking', 'available', 'downloading 0', 'downloading 41', 'ready', 'installing']);
});

test('during a match it waits for a second press', async () => {
  const { u, engine } = setup({ busy: true });
  await u.check(); await u.install(); await later();
  assert.strictEqual(u.state.status, 'ready'); assert.ok(!engine.calls.includes('install true true'));
  await u.install(); await later();
  assert.ok(engine.calls.includes('install true true'));
});

test('a check on the timer never shows an error or hides a known update', async () => {
  const { u, fail } = setup();
  await u.check({ quiet: true }); fail.check = 'net::ERR_INTERNET_DISCONNECTED';
  await u.check({ quiet: true }); assert.strictEqual(u.state.status, 'available');
  await u.check(); assert.strictEqual(u.state.status, 'error'); assert.strictEqual(u.state.error, 'No connection to GitHub');
});

test('a failed download can be tried again', async () => {
  const { u, engine, fail } = setup({ fail: { download: 'sha512 checksum mismatch' } });
  await u.check(); await u.install();
  assert.strictEqual(u.state.error, 'The download was damaged'); assert.ok(!engine.calls.includes('install true true'));
  fail.download = null; await u.install(); await later(); assert.ok(engine.calls.includes('install true true'));
});

test('says so when the installer cannot start', async () => {
  const { u } = setup({ fail: { install: 'spawn EACCES' } });
  await u.check(); await u.install(); await later(); assert.strictEqual(u.state.status, 'error');
});

test('no update, or not the installed app', async () => {
  const a = setup({ latest: '1.1.0' }); await a.u.check(); assert.strictEqual(a.u.state.status, 'none');
  const b = setup({ supported: false }); b.u.start(); await b.u.check(); await b.u.install(); assert.deepStrictEqual(b.engine.calls, []);
});
