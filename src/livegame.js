// Your own gold and items, from the API the running game offers to companion apps
// (Riot's Live Client Data API). It only answers on this PC, and only during a match.

const https = require('https');
const { EventEmitter } = require('events');

const HOST = '127.0.0.1';
const PORT = 2999;

class LiveGame extends EventEmitter {
  constructor({ host = HOST, port = PORT, intervalMs = 1000 } = {}) {
    super();
    Object.assign(this, { host, port, intervalMs, generation: 0, running: false, agent: null });
  }

  start() {
    if (this.running) return;
    this.running = true;
    // The game uses a self-signed certificate.
    this.agent = new https.Agent({ rejectUnauthorized: false, keepAlive: true, maxSockets: 1 });
    this.loop(++this.generation);
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    this.generation++;
    this.agent.destroy();
    this.agent = null;
  }

  get(path) {
    return new Promise((resolve, reject) => {
      const req = https.get({ host: this.host, port: this.port, path: `/liveclientdata/${path}`, agent: this.agent, timeout: 2000 }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          if (res.statusCode !== 200) { reject(new Error(`HTTP ${res.statusCode}`)); return; }
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
        });
      });
      req.on('timeout', () => req.destroy(new Error('the game did not answer')));
      req.on('error', reject);
    });
  }

  // Gold every second; items when gold was spent, and every few seconds anyway (selling, gifts).
  async loop(generation) {
    let items = null;
    let gold = 0;
    let turn = 0;
    let fails = 0;
    while (generation === this.generation) {
      try {
        const me = await this.get('activeplayer');
        if (!Number.isFinite(me.currentGold)) throw new Error('no gold yet');
        if (!items || me.currentGold < gold - 1 || turn % 4 === 0) {
          const id = me.riotId || me.summonerName;
          const list = await this.get(`playeritems?${me.riotId ? 'riotId' : 'summonerName'}=${encodeURIComponent(id)}`);
          items = list.filter((i) => i.slot < 6).flatMap((i) => Array(Math.max(1, i.count || 1)).fill(i.itemID));
        }
        gold = me.currentGold;
        turn++;
        fails = 0;
        if (generation === this.generation) this.emit('update', { gold, items });
      } catch (e) {
        if (generation !== this.generation) return;
        items = null;
        if (++fails === 3) { this.emit('log', `live game data: ${e.message}`); this.emit('update', null); } // still loading, or over
      }
      await new Promise((r) => setTimeout(r, fails ? this.intervalMs * 2 : this.intervalMs));
    }
  }
}

module.exports = { LiveGame };
