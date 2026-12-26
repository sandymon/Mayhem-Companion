// League Client (LCU) connector.
// Finds the running League client, then polls it for the game phase, the queue,
// your champion and (in ARAM) the bench. Everything here talks only to 127.0.0.1.

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { EventEmitter } = require('events');
const { withItemSet } = require('./itemset');

const MAYHEM_MODES = new Set(['KIWI']);
const MAYHEM_QUEUES = new Set([2400, 2410, 3270, 4400]);

const DEFAULT_INSTALL_DIRS = process.platform === 'darwin'
  ? ['/Applications/League of Legends.app/Contents/LoL']
  : ['C:/Riot Games/League of Legends', 'D:/Riot Games/League of Legends', 'C:/Program Files/Riot Games/League of Legends'];

let rememberedInstallDir = null;

// Where Riot's launcher says League is installed (one record per installed version of it).
const RIOT_RECORDS = path.join(process.env.ProgramData || 'C:/ProgramData', 'Riot Games', 'Metadata');
function recordedInstallDirs(root = RIOT_RECORDS) {
  try {
    return fs.readdirSync(root).filter((d) => d.startsWith('league_of_legends.')).map((d) => {
      try {
        const m = fs.readFileSync(path.join(root, d, `${d}.product_settings.yaml`), 'utf8').match(/^product_install_full_path:\s*"?(.+?)"?\s*$/m);
        return m && m[1];
      } catch { return null; }
    }).filter(Boolean);
  } catch { return []; }
}

function readLockfile(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, 'lockfile'), 'utf8').trim();
    // Format: LeagueClient:<pid>:<port>:<password>:<protocol>
    const [, , port, password, protocol] = raw.split(':');
    if (!port || !password) return null;
    return { port: Number(port), password, protocol: protocol || 'https' };
  } catch {
    return null;
  }
}

function runCommand(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: 8000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? '' : String(stdout));
    });
  });
}

// Reads the LeagueClientUx command line, which carries the port and auth token.
async function credentialsFromProcess() {
  let out = '';
  if (process.platform === 'win32') {
    out = await runCommand('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='LeagueClientUx.exe'\" | Select-Object -ExpandProperty CommandLine",
    ]);
  } else {
    out = await runCommand('ps', ['-A', '-o', 'args']);
    out = out.split('\n').find((l) => l.includes('LeagueClientUx')) || '';
  }
  if (!out) return null;
  const port = out.match(/--app-port=(\d+)/);
  const token = out.match(/--remoting-auth-token=([\w-]+)/);
  const dir = out.match(/--install-directory=("?)(.+?)\1(?:\s--|"\s|$)/);
  if (dir) rememberedInstallDir = dir[2].trim();
  if (!port || !token) return null;
  return { port: Number(port[1]), password: token[1], protocol: 'https' };
}

// While League runs it keeps a lockfile in its folder. Looking for the process instead means
// starting PowerShell (0.4 s of CPU), so when the folder is known that's only a rare backup.
const PROCESS_CHECK_MS = 60 * 1000;
let nextProcessCheck = 0;
async function discoverCredentials() {
  const dirs = new Set([rememberedInstallDir, ...recordedInstallDirs(), ...DEFAULT_INSTALL_DIRS].filter(Boolean));
  for (const dir of dirs) {
    const creds = readLockfile(dir);
    if (creds) return creds;
  }
  if (Date.now() < nextProcessCheck) return null;
  const known = [...dirs].some((dir) => fs.existsSync(path.join(dir, 'LeagueClient.exe')));
  nextProcessCheck = known ? Date.now() + PROCESS_CHECK_MS : 0;
  return credentialsFromProcess();
}

class LcuClient {
  constructor({ port, password }) {
    this.port = port;
    this.auth = 'Basic ' + Buffer.from(`riot:${password}`).toString('base64');
    // The client uses a self-signed certificate on 127.0.0.1 only.
    this.agent = new https.Agent({ rejectUnauthorized: false, keepAlive: true });
  }

  request(method, urlPath, body) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const req = https.request({
        host: '127.0.0.1',
        port: this.port,
        path: urlPath,
        method,
        agent: this.agent,
        timeout: 5000,
        headers: {
          Authorization: this.auth,
          Accept: 'application/json',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = text;
          try { data = text ? JSON.parse(text) : null; } catch { /* keep text */ }
          resolve({ status: res.statusCode, data });
        });
      });
      req.on('timeout', () => req.destroy(new Error('LCU request timed out')));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async get(urlPath) {
    const r = await this.request('GET', urlPath);
    return r.status >= 200 && r.status < 300 ? r.data : null;
  }
}

function isMayhemQueue(queue) {
  if (!queue) return false;
  return MAYHEM_MODES.has(queue.gameMode) || MAYHEM_QUEUES.has(queue.id) || /mayhem/i.test(queue.description || queue.name || '');
}

class LeagueWatcher extends EventEmitter {
  constructor() {
    super();
    this.client = null;
    this.champions = new Map(); // id -> { id, name, alias }
    this.summoner = null;
    this.timer = null;
    this.lastPhase = null;
    this.lastStateJson = '';
    this.state = this.emptyState();
  }

  emptyState() {
    return { connected: false, phase: 'None', queue: null, isMayhem: false, champion: null, team: [], bench: [] };
  }

  start() {
    if (this.timer) return;
    const loop = async () => {
      let delay = 1500;
      try {
        delay = await this.tick();
      } catch (err) {
        this.emit('log', `LCU tick failed: ${err.message}`);
      }
      this.timer = setTimeout(loop, delay);
    };
    loop();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  champ(id) {
    if (!id || id <= 0) return null;
    const c = this.champions.get(id);
    return c ? { ...c } : { id, name: `Champion ${id}`, alias: '' };
  }

  publish(next) {
    this.state = next;
    const json = JSON.stringify(next);
    if (json !== this.lastStateJson) {
      this.lastStateJson = json;
      this.emit('state', next);
    }
  }

  disconnect() {
    if (this.client) this.client.agent.destroy();
    this.client = null;
    this.summoner = null;
    this.lastPhase = null;
    this.publish(this.emptyState());
  }

  async connect() {
    const creds = await discoverCredentials();
    if (!creds) return false;
    const client = new LcuClient(creds);
    try {
      const r = await client.request('GET', '/lol-gameflow/v1/gameflow-phase');
      if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    } catch {
      client.agent.destroy(); // or its kept-alive connection stays open
      return false;
    }
    this.client = client;
    this.emit('log', `Connected to League client on port ${creds.port}`);
    return true;
  }

  async ensureStaticData() {
    if (!this.champions.size) {
      const list = await this.client.get('/lol-game-data/assets/v1/champion-summary.json');
      if (Array.isArray(list)) {
        for (const c of list) {
          if (c.id > 0 && !this.champions.has(c.id)) this.champions.set(c.id, { id: c.id, name: c.name, alias: c.alias });
        }
      }
    }
    if (!this.summoner) {
      this.summoner = await this.client.get('/lol-summoner/v1/current-summoner');
    }
  }

  // One polling step. Returns the delay before the next step.
  async tick() {
    if (!this.client) {
      const ok = await this.connect();
      if (!ok) {
        if (this.state.connected || this.lastStateJson === '') this.disconnect();
        return 4000;
      }
    }

    let phase;
    try {
      phase = await this.client.get('/lol-gameflow/v1/gameflow-phase');
    } catch {
      this.emit('log', 'League client went away');
      this.disconnect();
      return 3000;
    }
    await this.ensureStaticData();

    const next = { ...this.emptyState(), connected: true, phase: phase || 'None' };

    // The queue only changes between phases, so refresh it when the phase moves.
    if (phase !== this.lastPhase || !this.state.queue) {
      const session = await this.client.get('/lol-gameflow/v1/session');
      this.gameflowSession = session;
      this.lastPhase = phase;
    }
    const q = this.gameflowSession && this.gameflowSession.gameData && this.gameflowSession.gameData.queue;
    if (q && q.id > 0) next.queue = { id: q.id, gameMode: q.gameMode, name: q.description || q.name || q.gameMode };
    next.isMayhem = isMayhemQueue(next.queue);

    if (phase === 'ChampSelect') {
      const s = await this.client.get('/lol-champ-select/v1/session');
      if (s && Array.isArray(s.myTeam)) {
        const me = s.myTeam.find((p) => p.cellId === s.localPlayerCellId);
        const myId = me ? (me.championId || me.championPickIntent) : 0;
        next.champion = this.champ(myId);
        next.team = s.myTeam
          .map((p) => ({ ...this.champ(p.championId || p.championPickIntent), isMe: p.cellId === s.localPlayerCellId }))
          .filter((c) => c.id);
        const benchIds = Array.isArray(s.benchChampions)
          ? s.benchChampions.map((b) => b.championId)
          : (s.benchChampionIds || []);
        next.bench = s.benchEnabled === false ? [] : benchIds.map((id) => this.champ(id)).filter(Boolean);
      }
    } else if (['GameStart', 'InProgress', 'Reconnect', 'WaitingForStats', 'PreEndOfGame', 'EndOfGame'].includes(phase)) {
      // Started the app mid-game: find our champion in the game session.
      const picks = (this.gameflowSession && this.gameflowSession.gameData && this.gameflowSession.gameData.playerChampionSelections) || [];
      const me = this.summoner || {};
      const mine = picks.find((p) => (p.puuid && p.puuid === me.puuid) || (p.summonerInternalName && p.summonerInternalName === me.internalName));
      next.champion = mine ? this.champ(mine.championId) : (this.state.champion || null);
      // The session may not be filled in yet: fetch it again on the next tick.
      if (!mine) this.lastPhase = null;
    }

    this.publish(next);
    return phase === 'ChampSelect' ? 1000 : 2000;
  }

  // Names, prices and recipes of every item, as the client has them.
  async itemList() {
    const list = this.client && await this.client.get('/lol-game-data/assets/v1/items.json');
    return Array.isArray(list) ? list : null;
  }

  // ---- Actions ----

  async importItemSet(itemSet) {
    if (!this.client) throw new Error('Not connected to the League client');
    await this.ensureStaticData();
    const s = this.summoner;
    if (!s || !s.summonerId) throw new Error('Could not read your summoner');
    const url = `/lol-item-sets/v1/item-sets/${s.summonerId}/sets`;
    // Saving replaces the whole list, so never save without having read it.
    const current = await this.client.get(url);
    if (!current || !Array.isArray(current.itemSets)) throw new Error('Could not read your item sets from League');
    const sets = withItemSet(current.itemSets, itemSet);
    const body = { accountId: current.accountId || s.accountId, itemSets: sets, timestamp: Date.now() };
    const r = await this.client.request('PUT', url, body);
    if (r.status === 413) throw new Error('League\'s item set list is full. Delete some sets in the client (Collection > Items)');
    if (r.status < 200 || r.status >= 300) throw new Error(`Item set import failed (HTTP ${r.status})`);
    return true;
  }

  async setSummonerSpells(spellIds) {
    if (!this.client) throw new Error('Not connected to the League client');
    if (this.state.phase !== 'ChampSelect') throw new Error('Spells can only be set during champion select');
    let [a, b] = spellIds;
    // Keep Flash on the key you already use for it.
    const sel = await this.client.get('/lol-champ-select/v1/session/my-selection').catch(() => null)
      || await this.mySelectionFromSession();
    if (sel && (a === 4 || b === 4)) {
      const other = a === 4 ? b : a;
      if (sel.spell1Id === 4) [a, b] = [4, other];
      else if (sel.spell2Id === 4) [a, b] = [other, 4];
    }
    const r = await this.client.request('PATCH', '/lol-champ-select/v1/session/my-selection', { spell1Id: a, spell2Id: b });
    if (r.status < 200 || r.status >= 300) throw new Error(`Could not set spells (HTTP ${r.status})`);
    return true;
  }

  async mySelectionFromSession() {
    const s = await this.client.get('/lol-champ-select/v1/session');
    if (!s || !Array.isArray(s.myTeam)) return null;
    return s.myTeam.find((p) => p.cellId === s.localPlayerCellId) || null;
  }
}

module.exports = { LeagueWatcher, isMayhemQueue, recordedInstallDirs };
