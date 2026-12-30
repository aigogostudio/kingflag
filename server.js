'use strict';
/*
 * 大王旗 KING OF THE HILL — MVP server (free-first, paid pre-wired but DISABLED)
 * Spec: ~/workspace/game-project/kingflag-mvp-spec-final-2026-12-29.md (v1 定版)
 * - Server-authoritative clicks, 8/sec rate limit per player
 * - Shared boost ceiling x1.75 (server-enforced, never stacks beyond)
 * - World flag: daily settlement 22:00 Asia/Taipei, winner = longest total hold time
 * - City flags: hourly settlement, winner = longest hold time in the hour
 * - Preset slogans only, no user text, no accounts, no tokens
 * - Paid direct-purchase effects exist in code but PAID_ENABLED=false until
 *   Paddle domain review passes (Lin decision 2026-12-30)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const PAID_ENABLED = process.env.PAID_ENABLED === '1'; // default OFF
const DEMO_BOTS = process.env.DEMO_BOTS === '1';       // local testing only, NEVER production
const WORLD_ROUND_MS = parseInt(process.env.WORLD_ROUND_MS || '0', 10); // 0 = settle daily 22:00 Taipei
const CITY_ROUND_MS = parseInt(process.env.CITY_ROUND_MS || String(60 * 60 * 1000), 10);
const CEILING = 1.75;

const FACTIONS = [
  { id: 'crimson', name: '緋紅軍', en: 'Crimson', color: '#e5484d' },
  { id: 'azure',   name: '蒼藍軍', en: 'Azure',   color: '#3e8ef7' },
  { id: 'gold',    name: '鎏金軍', en: 'Gold',    color: '#f5b83d' },
  { id: 'jade',    name: '翠玉軍', en: 'Jade',    color: '#30a46c' },
  { id: 'violet',  name: '紫電軍', en: 'Violet',  color: '#8e6ff8' },
  { id: 'pearl',   name: '珍珠軍', en: 'Pearl',   color: '#d7d7db' },
];
const CITIES = ['北城', '東港', '西嶺', '南灣', '中山', '高原'];
const SLOGANS = [
  '旗在人在，今晚不睡', '這面旗，我們守定了', '不服？點進來打', '王旗輪流做，今天到我家',
  '我們人不多，但我們都在', '輸了不丟臉，不點才丟臉', '一旗在手，天下我有', '今晚的風，吹向我們',
  '點到手痠也要守住', '對面的，洗洗睡吧', '旗不會自己守，快來幫忙', '我們是來拿第一的',
  'Hold the flag, hold the night', 'One flag. One king. Us.', 'Tap like you mean it',
  'The flag stays with us tonight', 'Outnumbered, never outtapped', 'Kings are made in one night',
  'Your move, world', 'We came, we tapped, we conquered',
];
const SHIELD_MAX = 100;

function newFlag(kind, name) {
  return {
    kind, name,
    holder: null,            // faction id
    shield: SHIELD_MAX,
    holdMs: {},              // factionId -> ms held in current round
    since: Date.now(),       // when current holder took it
    sloganIdx: 0,
  };
}

const state = {
  world: newFlag('world', '世界王旗'),
  cities: CITIES.map((n) => newFlag('city', n)),
  players: new Map(),      // ws -> {id, faction, clicks, lastClicks:[], boosts:{}, spent:0, paused:false}
  history: [],             // settlements {kind,name,winner,at}
  events: [],              // recent share-worthy events {text, at}
  seq: 0,
};

function factionByRegion(region) {
  // MVP: hash region string into a faction (production: IP geolocation -> region)
  let h = 0; const s = String(region || 'tw');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return FACTIONS[h % FACTIONS.length].id;
}

function accrueHold(flag, now) {
  if (flag.holder) {
    flag.holdMs[flag.holder] = (flag.holdMs[flag.holder] || 0) + (now - flag.since);
  }
  flag.since = now;
}

function effectiveMultiplier(p, flag) {
  // All boosts share the x1.75 ceiling; defense boost counts toward the same cap.
  let m = 1;
  const now = Date.now();
  if (p.boosts.personal && p.boosts.personal.until > now) m *= p.boosts.personal.mult;
  if (p.boosts.defense && p.boosts.defense.until > now && flag.holder === p.faction) m *= 1.35;
  const team = teamBoost[p.faction];
  if (team && team.until > now) m *= 1.15;
  return Math.min(m, CEILING);
}
const teamBoost = {}; // factionId -> {until}
const teamCooldown = {}; // factionId -> until

function applyClick(p, target) {
  const now = Date.now();
  // rate limit: max 8 clicks / rolling 1000ms
  p.lastClicks = p.lastClicks.filter((t) => now - t < 1000);
  if (p.lastClicks.length >= 8) return { ok: false, reason: 'rate' };
  p.lastClicks.push(now);

  const flag = target === 'world' ? state.world : state.cities[parseInt(target.split(':')[1], 10)];
  if (!flag) return { ok: false, reason: 'target' };
  const power = effectiveMultiplier(p, flag);
  p.clicks += 1;

  if (!flag.holder) {
    // unclaimed flag: first click claims it (10-second onboarding rule)
    flag.holder = p.faction; flag.shield = SHIELD_MAX; flag.since = now;
    pushEvent(`${factionName(p.faction)} 率先插旗，拿下${flag.name}！`);
  } else if (flag.holder === p.faction) {
    flag.shield = Math.min(SHIELD_MAX, flag.shield + power); // defend
  } else {
    // comeback window: faction that just lost this flag gets +10% base for 10 min (public rule)
    let dmg = power;
    if (flag.lastLoser === p.faction && now - (flag.lostAt || 0) < 10 * 60 * 1000) dmg *= 1.1;
    flag.shield -= dmg;
    if (flag.shield <= 0) {
      accrueHold(flag, now);
      const prev = flag.holder;
      flag.lastLoser = prev; flag.lostAt = now;
      flag.holder = p.faction;
      flag.shield = SHIELD_MAX;
      flag.since = now;
      pushEvent(`${factionName(p.faction)} 奪下了${flag.name}！`);
    }
  }
  return { ok: true };
}

function factionName(id) { const f = FACTIONS.find((x) => x.id === id); return f ? f.name : '無主'; }

function pushEvent(text) {
  state.events.unshift({ text, at: Date.now(), seq: ++state.seq });
  state.events = state.events.slice(0, 20);
}

function settle(flag, label) {
  const now = Date.now();
  accrueHold(flag, now);
  let winner = null, best = -1;
  for (const [fid, ms] of Object.entries(flag.holdMs)) if (ms > best) { best = ms; winner = fid; }
  const rec = { kind: flag.kind, name: flag.name, winner, holdMs: best > 0 ? best : 0, at: now, label };
  state.history.unshift(rec); state.history = state.history.slice(0, 50);
  pushEvent(winner ? `${flag.name} 結算：${factionName(winner)} 稱王！` : `${flag.name} 結算：本輪無人持旗`);
  flag.holdMs = {}; flag.since = now;
  return rec;
}

// City settlement: every CITY_ROUND_MS
setInterval(() => { state.cities.forEach((c) => settle(c, 'hourly')); broadcast(); }, CITY_ROUND_MS);

// World settlement: daily 22:00 Asia/Taipei (or WORLD_ROUND_MS override for tests)
function msToNextTaipei2200() {
  const now = new Date();
  const taipei = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Taipei' }));
  const target = new Date(taipei); target.setHours(22, 0, 0, 0);
  if (taipei >= target) target.setDate(target.getDate() + 1);
  return target - taipei;
}
function scheduleWorld() {
  const wait = WORLD_ROUND_MS > 0 ? WORLD_ROUND_MS : msToNextTaipei2200();
  setTimeout(() => { settle(state.world, 'daily'); broadcast(); scheduleWorld(); }, wait);
}
scheduleWorld();

// hold-time accrual ticker (so standings are live without clicks)
setInterval(() => {
  const now = Date.now();
  [state.world, ...state.cities].forEach((f) => {
    if (f.holder) { f.holdMs[f.holder] = (f.holdMs[f.holder] || 0) + (now - f.since); f.since = now; }
  });
}, 1000);

function snapshot(forPlayer) {
  const pub = (f) => ({
    name: f.name, holder: f.holder, shield: Math.round(f.shield),
    slogan: f.holder ? SLOGANS[f.sloganIdx % SLOGANS.length] : null,
    hold: Object.entries(f.holdMs).sort((a, b) => b[1] - a[1]).map(([fid, ms]) => ({ faction: fid, sec: Math.round(ms / 1000) })),
  });
  const board = [...state.players.values()].reduce((acc, p) => {
    acc[p.faction] = (acc[p.faction] || 0) + p.clicks; return acc;
  }, {});
  return {
    type: 'state',
    world: pub(state.world), cities: state.cities.map(pub),
    factions: FACTIONS, board,
    online: state.players.size,
    events: state.events.slice(0, 8),
    history: state.history.slice(0, 6),
    paidEnabled: PAID_ENABLED,
    you: forPlayer ? { faction: forPlayer.faction, clicks: forPlayer.clicks, spent: forPlayer.spent, paused: forPlayer.paused } : null,
  };
}

function broadcast() {
  for (const [ws, p] of state.players) {
    if (ws.readyState === 1) ws.send(JSON.stringify(snapshot(p)));
  }
}
setInterval(broadcast, 500);

// ---- Paid effects (pre-wired, DISABLED until Paddle domain review passes) ----
const PRODUCTS = {
  rush1: { name: '王旗衝刺', priceUSD: 2.99, mult: 1.4, minutes: 15 },
  rush2: { name: '王者衝刺', priceUSD: 4.99, mult: 1.75, minutes: 10, autoGuard: true },
};
function handlePurchase(p, productId, txnId, seenTxns) {
  if (!PAID_ENABLED) return { ok: false, reason: 'paid_disabled' };
  if (seenTxns.has(txnId)) return { ok: false, reason: 'duplicate_txn' }; // idempotent fulfillment
  const prod = PRODUCTS[productId];
  if (!prod) return { ok: false, reason: 'bad_product' };
  seenTxns.add(txnId);
  const now = Date.now();
  p.boosts.personal = { mult: prod.mult, until: now + prod.minutes * 60 * 1000 };
  if (prod.autoGuard) p.boosts.autoGuard = { until: now + 30 * 60 * 1000 };
  p.spent += prod.priceUSD;
  return { ok: true };
}
const seenTxns = new Set();

// Auto-guard: 1 click/sec, defense only, pauses while the player clicks manually
setInterval(() => {
  if (!PAID_ENABLED) return;
  const now = Date.now();
  for (const p of state.players.values()) {
    if (p.boosts.autoGuard && p.boosts.autoGuard.until > now) {
      const manualRecent = p.lastClicks.some((t) => now - t < 1500);
      if (!manualRecent && state.world.holder === p.faction) {
        state.world.shield = Math.min(SHIELD_MAX, state.world.shield + 1);
      }
    }
  }
}, 1000);

// ---- HTTP static + WS ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  let file = req.url === '/' ? '/index.html' : req.url.split('?')[0];
  let fp = path.join(__dirname, 'public', file);
  // PaaS flat-repo fallback: index.html may sit at repo root instead of public/
  if (!fs.existsSync(fp) && file === '/index.html') fp = path.join(__dirname, 'index.html');
  if (!fp.startsWith(__dirname) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
});
const wss = new WebSocketServer({ server });
wss.on('connection', (ws, req) => {
  const region = (req.headers['cf-ipcountry'] || req.headers['x-region'] || 'tw').toString().toLowerCase();
  const p = { id: Math.random().toString(36).slice(2, 9), faction: factionByRegion(region), clicks: 0, lastClicks: [], boosts: {}, spent: 0, paused: false };
  state.players.set(ws, p);
  ws.send(JSON.stringify(snapshot(p)));
  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === 'click') { const r = applyClick(p, msg.target || 'world'); if (r.ok) broadcast(); }
    else if (msg.type === 'slogan' && state.world.holder === p.faction && Number.isInteger(msg.idx)) { state.world.sloganIdx = msg.idx; broadcast(); }
    else if (msg.type === 'setFaction' && !p.changedOnce && FACTIONS.some((f) => f.id === msg.faction)) { p.faction = msg.faction; p.changedOnce = true; ws.send(JSON.stringify(snapshot(p))); }
    else if (msg.type === 'pauseBuy') { p.paused = !!msg.value; ws.send(JSON.stringify(snapshot(p))); }
    else if (msg.type === 'buy') {
      if (p.paused) { ws.send(JSON.stringify({ type: 'buyResult', ok: false, reason: 'self_paused' })); return; }
      const r = handlePurchase(p, msg.product, msg.txn || '', seenTxns);
      ws.send(JSON.stringify({ type: 'buyResult', ...r }));
      broadcast();
    }
  });
  ws.on('close', () => state.players.delete(ws));
});

// Demo bots for LOCAL testing only (never in production: no fake players, trust red line)
if (DEMO_BOTS) {
  setInterval(() => {
    const bot = { faction: FACTIONS[Math.floor(Math.random() * FACTIONS.length)].id, clicks: 0, lastClicks: [], boosts: {}, spent: 0 };
    applyClick(bot, Math.random() < 0.7 ? 'world' : `city:${Math.floor(Math.random() * CITIES.length)}`);
  }, 300);
}

server.listen(PORT, () => console.log(`KingFlag MVP on :${PORT} paid=${PAID_ENABLED} bots=${DEMO_BOTS}`));
