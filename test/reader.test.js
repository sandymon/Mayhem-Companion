// The reading loop, with a pretend ScanHelper and no screen.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const { AugmentDetector } = require('../src/augments');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const NAMES = ['Weapon of Destiny', 'Deft', 'No Mana, No Problem', 'Jeweled Gauntlet', 'Typhoon'];
const display = { id: 1, bounds: { x: 0, y: 0, width: 2560, height: 1440 } };
const area = { x: 0, y: 0, w: 2560, h: 1440 };
const offerOf = (names, pitch = 440) => names.map((text, i) => {
  const w = Math.round(text.length * 12.5);
  return { text, x: Math.round(1280 + (i - (names.length - 1) / 2) * pitch - w / 2), y: 580, w, h: 21 };
});
function detector(scanner = {}) {
  const d = new AugmentDetector({ tmpDir: os.tmpdir(), scanner, intervalMs: 0 });
  d.setNames(NAMES);
  return d;
}
const shown = (d) => d.slots.map((s) => s.name);

test('a look that fails with no error object does not end the loop', async () => {
  const d = detector();
  let looks = 0;
  d.scan = () => (++looks === 2 ? Promise.reject(undefined) : Promise.resolve()); // eslint-disable-line prefer-promise-reject-errors
  d.start();
  await wait(900);
  d.stop();
  assert.ok(looks >= 4, `${looks} looks`);
});

test('switches to the fallback reader when the helper keeps failing', async () => {
  const d = detector({ scanGame: async () => { throw new Error('broken'); } });
  let why = null;
  d.useFallback = (m) => { why = m; d.stop(); };
  d.start();
  await wait(1200);
  d.stop();
  assert.strictEqual(why, 'broken');
});

test('a look that ends after stop() shows nothing', async () => {
  const d = detector();
  d.readGame = async () => { await wait(100); return { lines: offerOf(NAMES.slice(0, 3)), area, display }; };
  const offers = [];
  d.on('offer', (o) => offers.push(o));
  d.start();
  await wait(30);
  d.stop();
  await wait(200);
  assert.deepStrictEqual(offers, []);
});

test('4 cards stay up through a bad read, a reroll and closing', async () => {
  const d = detector();
  const four = NAMES.slice(0, 4);
  let lines = offerOf(four);
  d.readGame = async () => ({ lines, area, display });
  await d.scan();
  assert.deepStrictEqual(shown(d), four);
  lines = offerOf(four).slice(0, 3); // the 4th card is mid-flip
  await d.scan();
  assert.deepStrictEqual(shown(d), four);
  lines = offerOf([...four.slice(0, 3), 'Typhoon']);
  await d.scan();
  assert.deepStrictEqual(shown(d), [...four.slice(0, 3), 'Typhoon']);
  lines = [];
  for (let i = 0; i < 3; i++) await d.scan();
  assert.deepStrictEqual(shown(d), []);
});
