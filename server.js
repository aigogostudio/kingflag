'use strict';
/*
 * 大王旗 KING OF THE HILL — server v1.1 (2026-12-30)
 * v1 core: server-authoritative clicks 8/s, world flag daily 22:00 Taipei by hold time,
 *          city flags hourly, shared boost ceiling x1.75, paid pre-wired DISABLED.
 * v1.1 (三方審議 68/68 + Lin 修正案定案):
 *  - Player ID (<=8 chars, masked, 24h change cooldown, display name only, no accounts)
 *  - Custom slogan for holding faction: instant, masked, URL banned, 3 reports -> auto-hide
 *  - Faction chat: masked free text, 1 msg / 10 s, last 50 in memory, 3 reports -> hide + author mute 10 min
 *  - Rewards: settlement MVP (top contributor of winning faction), titles, hall of fame with MVP
 *  - Preset slogans expanded to 60
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { mask, hasUrl, isReservedId } = require('./filter');

const PORT = process.env.PORT || 8080;
const PAID_ENABLED = process.env.PAID_ENABLED === '1';
const PADDLE_CLIENT_TOKEN = process.env.PADDLE_CLIENT_TOKEN || '';
const PADDLE_WEBHOOK_SECRET = process.env.PADDLE_WEBHOOK_SECRET || '';
const PADDLE_PRICES = { rush1: process.env.PADDLE_PRICE_RUSH1 || '', rush2: process.env.PADDLE_PRICE_RUSH2 || '' };
const WORLD_ROUND_MS = parseInt(process.env.WORLD_ROUND_MS || '0', 10);
const CITY_ROUND_MS = parseInt(process.env.CITY_ROUND_MS || String(60 * 60 * 1000), 10);
const CEILING = 1.75;
const SHIELD_MAX = 100;

const FACTIONS = [
  { id: 'crimson', name: '緋紅軍', en: 'Crimson', color: '#e5484d' },
  { id: 'azure',   name: '蒼藍軍', en: 'Azure',   color: '#3e8ef7' },
  { id: 'gold',    name: '鎏金軍', en: 'Gold',    color: '#f5b83d' },
  { id: 'jade',    name: '翠玉軍', en: 'Jade',    color: '#30a46c' },
  { id: 'violet',  name: '紫電軍', en: 'Violet',  color: '#8e6ff8' },
  { id: 'pearl',   name: '珍珠軍', en: 'Pearl',   color: '#e8e3d8' },
];
const CITIES = ['北城', '東港', '西嶺', '南灣', '中山', '高原'];
const SLOGANS = [
  '旗在人在，今晚不睡','這面旗，我們守定了','不服？點進來打','王旗輪流做，今天到我家','我們人不多，但我們都在',
  '輸了不丟臉，不點才丟臉','一旗在手，天下我有','今晚的風，吹向我們','點到手痠也要守住','對面的，洗洗睡吧',
  '旗不會自己守，快來幫忙','我們是來拿第一的','守旗的人，運氣不會差','這不是點點點，這是尊嚴','你的手指，我的江山',
  '別小看我們，我們超會點','旗倒了，人不能倒','今晚不奪旗，明天怎麼吹','我們點的不是旗，是未來','全體集合，旗在召喚',
  '守住這一面，守住這一晚','對面很強，但我們人多','慢慢點，穩穩贏','旗在手，天下走','不怕慢，只怕站著看',
  '一人點一下，江山就到手','我們的旗，我們的故事','今晚的王者，輪到我們','點下去，就是自己人','旗幟飄揚，心在飛揚',
  'Hold the flag, hold the night','One flag. One king. Us.','Tap like you mean it','The flag stays with us tonight','Outnumbered, never outtapped',
  'Kings are made in one night','Your move, world','We came, we tapped, we conquered','Every tap counts','Defend the colors',
  'No retreat, no surrender','Tonight we make history','Small taps, big kingdom','United we tap','The crown is ours to take',
  '守れるものは、旗と誇り','今夜、旗は私たちのもの','タップで天下を取ろう','負けても、旗は渡さない','みんなで守れば怖くない',
  '깃발 아래 모여라','오늘 밤 왕은 우리다','탭 하나로 세상을 바꾸자','지는 법을 모르는 팀','끝까지 지킨다, 우리의 깃발',
  '旗開得勝，好運跟著來','有點有贏，無點無緣','點出一個未來','江山代有才人出，今晚看我們','旗正飄飄，人正招招',
];

function newFlag(kind, name) {
  return { kind, name, holder: null, shield: SHIELD_MAX, holdMs: {}, since: Date.now(),
           sloganIdx: 0, custom: null, contrib: {} }; // contrib: playerId -> clicks this round
}
const state = {
  world: newFlag('world', '世界王旗'),
  cities: CITIES.map((n) => newFlag('city', n)),
  players: new Map(),
  history: [],
  events: [],
  seq: 0,
  chat: {}, // factionId -> [{mid, pid, name, text, at, reports:Set, hidden}]
};
FACTIONS.forEach((f) => { state.chat[f.id] = []; });
function allyOf(fid) {
  const idx = FACTIONS.findIndex((f) => f.id === fid);
  const week = Math.floor(Date.now() / (7 * 24 * 3600 * 1000));
  const rot = week % 3;
  const order = FACTIONS.map((_, i) => FACTIONS[(i + rot) % FACTIONS.length].id);
  const pos = order.indexOf(fid);
  const pairPos = pos % 2 === 0 ? pos + 1 : pos - 1;
  return order[pairPos];
}
function allyRoomKey(fid) { const a = allyOf(fid); return 'ally:' + [fid, a].sort().join('+'); }
const assists = {}; // inviterKey -> {name, faction, count} (resets on server restart; daily board by design)
// Sticky sessions: faction/ID/contribution belong to the player's browser
// token, not to one socket — a reconnect must never re-roll a faction
// mid-game (Lin's ruling, 2026-12-30: once you are in, your faction is fixed).
const sessions = new Map(); // token -> {faction, displayId, clicks, switched, tag, lastSeen}
const SESSION_TTL = 24 * 3600 * 1000;
function saveSession(p) { if (p.token) sessions.set(p.token, { faction: p.faction, displayId: p.displayId, clicks: p.clicks, switched: !!p.switched, tag: p.tag, ip: p.ip || '', spent: p.spent || 0, boosts: { personal: p.boosts && p.boosts.personal ? { mult: p.boosts.personal.mult, until: p.boosts.personal.until } : null, autoGuard: p.boosts && p.boosts.autoGuard ? { until: p.boosts.autoGuard.until } : null }, lastSeen: Date.now() }); }
const HOMETOWNS = ['台北','新北','基隆','桃園','新竹','苗栗','台中','彰化','南投','雲林','嘉義','台南','高雄','屏東','宜蘭','花蓮','台東','澎湖','金門','馬祖','Tokyo','Osaka','Seoul','Busan','Bangkok','Singapore','Hong Kong','New York','Los Angeles','London','Paris','Berlin','Madrid','Sydney','Toronto','北京','上海','广州','深圳','香港','澳门'];
let midSeq = 0;

function factionByRegion(region) {
  let h = 0; const s = String(region || 'tw');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return FACTIONS[h % FACTIONS.length].id;
}
// Fallback when no geolocation is available: assign to the currently smallest
// faction so a live game never collapses into one faction (found pre-launch:
// Render sends no country header, so everyone defaulted to one faction).
function balancedFaction() {
  const counts = {}; FACTIONS.forEach((f) => { counts[f.id] = 0; });
  for (const p of state.players.values()) counts[p.faction] = (counts[p.faction] || 0) + 1;
  return FACTIONS.map((f) => f.id).sort((a, b) => counts[a] - counts[b])[0];
}
const geoCache = new Map();
const TW_CITIES = { taipei:'台北','new taipei':'新北',taoyuan:'桃園',taichung:'台中',tainan:'台南',kaohsiung:'高雄',chiayi:'嘉義',hsinchu:'新竹',keelung:'基隆',yilan:'宜蘭',hualien:'花蓮',taitung:'台東',pingtung:'屏東',changhua:'彰化',yunlin:'雲林',nantou:'南投',miaoli:'苗栗',penghu:'澎湖',kinmen:'金門',lienchiang:'馬祖' };
function geoTag(geo) {
  if (!geo) return '';
  if (geo.cc === 'tw') return TW_CITIES[String(geo.city || '').toLowerCase()] || geo.city || '台灣';
  return geo.city || geo.country || geo.cc.toUpperCase();
}
function lookupGeo(ip) {
  if (!ip || ip === '127.0.0.1' || ip.startsWith('::')) return Promise.resolve(null);
  if (geoCache.has(ip)) return Promise.resolve(geoCache.get(ip));
  return new Promise((resolve) => {
    const req = http.get(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,countryCode,city`, { timeout: 1500 }, (res) => {
      let body = ''; res.on('data', (d) => { body += d; });
      res.on('end', () => { let g = null; try { const j = JSON.parse(body); if (j.status === 'success') g = { cc: String(j.countryCode || '').toLowerCase(), city: j.city || '', country: j.country || '' }; } catch {}
        geoCache.set(ip, g); resolve(g); });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}
function factionName(id) { const f = FACTIONS.find((x) => x.id === id); return f ? f.name : '無主'; }
function pushEvent(text) { state.events.unshift({ text, at: Date.now(), seq: ++state.seq }); state.events = state.events.slice(0, 20); }
function accrueHold(flag, now) { if (flag.holder) flag.holdMs[flag.holder] = (flag.holdMs[flag.holder] || 0) + (now - flag.since); flag.since = now; }

const teamBoost = {}; const teamCooldown = {};
function effectiveMultiplier(p, flag) {
  let m = 1; const now = Date.now();
  if (p.boosts.personal && p.boosts.personal.until > now) m *= p.boosts.personal.mult;
  if (p.boosts.defense && p.boosts.defense.until > now && flag.holder === p.faction) m *= 1.35;
  const team = teamBoost[p.faction];
  if (team && team.until > now) m *= 1.15;
  return Math.min(m, CEILING);
}

function applyClick(p, target) {
  const now = Date.now();
  p.lastClicks = p.lastClicks.filter((t) => now - t < 1000);
  if (p.lastClicks.length >= 8) return { ok: false, reason: 'rate' };
  p.lastClicks.push(now);
  const flag = target === 'world' ? state.world : state.cities[parseInt(String(target).split(':')[1], 10)];
  if (!flag) return { ok: false, reason: 'target' };
  const power = effectiveMultiplier(p, flag);
  p.clicks += 1;
  const ce = flag.contrib[p.id] || { n: 0, name: p.displayId, faction: p.faction };
  ce.n += 1; ce.name = (p.tag ? p.tag + '・' : '') + p.displayId; ce.faction = p.faction;
  flag.contrib[p.id] = ce;

  if (!flag.holder) {
    flag.holder = p.faction; flag.shield = SHIELD_MAX; flag.since = now;
    pushEvent(`${factionName(p.faction)} 率先插旗，拿下${flag.name}！`);
  } else if (flag.holder === p.faction) {
    flag.shield = Math.min(SHIELD_MAX, flag.shield + power);
  } else {
    let dmg = power;
    if (flag.lastLoser === p.faction && now - (flag.lostAt || 0) < 10 * 60 * 1000) dmg *= 1.1;
    flag.shield -= dmg;
    if (flag.shield <= 0) {
      accrueHold(flag, now);
      flag.lastLoser = flag.holder; flag.lostAt = now;
      flag.holder = p.faction; flag.shield = SHIELD_MAX; flag.since = now;
      flag.custom = null; // new holder, slogan resets to preset
      pushEvent(`${factionName(p.faction)} 奪下了${flag.name}！`);
      broadcastCapture(flag);
    }
  }
  return { ok: true };
}
function broadcastCapture(flag) {
  const msg = JSON.stringify({ type: 'capture', name: flag.name, holder: flag.holder });
  for (const ws of state.players.keys()) if (ws.readyState === 1) ws.send(msg);
}

function mvpOf(flag, winnerFaction) {
  let best = null, bestN = 0;
  for (const [pid, ce] of Object.entries(flag.contrib)) {
    if (ce.faction === winnerFaction && ce.n > bestN) { bestN = ce.n; best = { name: ce.name, clicks: ce.n, pid }; }
  }
  return best;
}

function settle(flag, label) {
  const now = Date.now();
  accrueHold(flag, now);
  let winner = null, best = -1;
  for (const [fid, ms] of Object.entries(flag.holdMs)) if (ms > best) { best = ms; winner = fid; }
  const mvp = winner ? mvpOf(flag, winner) : null;
  const rec = { kind: flag.kind, name: flag.name, winner, holdMs: best > 0 ? best : 0, at: now, label, mvp: mvp ? mvp.name : null };
  state.history.unshift(rec); state.history = state.history.slice(0, 50);
  pushEvent(winner ? `${flag.name} 結算：${factionName(winner)} 稱王${mvp ? `，MVP 是 ${mvp.name}` : ''}！` : `${flag.name} 結算：本輪無人持旗`);
  // titles: city MVP gets guardian title 7d (session), world MVP gets king title 24h
  if (mvp) {
    const pl = [...state.players.values()].find((x) => x.id === mvp.pid);
    if (pl) {
      if (flag.kind === 'world') pl.title = { text: '👑 王者', until: now + 24 * 3600 * 1000 };
      else pl.title = { text: `🛡️ ${flag.name}守護者`, until: now + 7 * 24 * 3600 * 1000 };
    }
  }
  flag.holdMs = {}; flag.since = now; flag.contrib = {};
  return rec;
}
let nextCityAt = Date.now() + CITY_ROUND_MS;
setInterval(() => { state.cities.forEach((c) => settle(c, 'hourly')); nextCityAt = Date.now() + CITY_ROUND_MS; broadcast(); }, CITY_ROUND_MS);
function msToNextTaipei2200() {
  const now = new Date();
  const taipei = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Taipei' }));
  const target = new Date(taipei); target.setHours(22, 0, 0, 0);
  if (taipei >= target) target.setDate(target.getDate() + 1);
  return target - taipei;
}
let nextWorldAt = 0;
function scheduleWorld() {
  const wait = WORLD_ROUND_MS > 0 ? WORLD_ROUND_MS : msToNextTaipei2200();
  nextWorldAt = Date.now() + wait;
  setTimeout(() => { settle(state.world, 'daily'); broadcast(); scheduleWorld(); }, wait);
}
scheduleWorld();
setInterval(() => {
  const now = Date.now();
  [state.world, ...state.cities].forEach((f) => { if (f.holder) { f.holdMs[f.holder] = (f.holdMs[f.holder] || 0) + (now - f.since); f.since = now; } });
}, 1000);

// ---- paid (pre-wired, DISABLED) ----
const PRODUCTS = {
  rush1: { name: '王旗衝刺', priceUSD: 2.99, mult: 1.4, minutes: 15 },
  rush2: { name: '王者衝刺', priceUSD: 4.99, mult: 1.75, minutes: 10, autoGuard: true },
};
const seenTxns = new Set();
function applyBoost(p, productId, txnId) {
  if (seenTxns.has(txnId)) return { ok: false, reason: 'duplicate_txn' };
  const prod = PRODUCTS[productId];
  if (!prod) return { ok: false, reason: 'bad_product' };
  seenTxns.add(txnId);
  const now = Date.now();
  p.boosts.personal = { mult: prod.mult, until: now + prod.minutes * 60 * 1000 };
  if (prod.autoGuard) p.boosts.autoGuard = { until: now + 30 * 60 * 1000 };
  p.spent += prod.priceUSD;
  return { ok: true };
}
// Legacy in-game "buy" message never grants anything by itself: real grants
// only come from a signature-verified Paddle webhook (below).
function handlePurchase(p, productId, txnId) {
  if (!PAID_ENABLED) return { ok: false, reason: 'paid_disabled' };
  return { ok: false, reason: 'checkout_required' };
}
const pendingBoosts = new Map(); // token -> [{productId, txnId, at}] bought while offline
// Paid boosts are ALSO bound to the buyer's IP (Lin's ruling 2026-12-30): if the
// player returns with a fresh browser token but the same IP, the still-active
// paid boost is re-attached with its remaining time.
const ipBoosts = new Map(); // ip -> { personal, autoGuard, spent }
function recordIpBoost(ip, p) {
  if (!ip) return;
  ipBoosts.set(ip, { personal: p.boosts.personal ? { mult: p.boosts.personal.mult, until: p.boosts.personal.until } : null, autoGuard: p.boosts.autoGuard ? { until: p.boosts.autoGuard.until } : null, spent: p.spent || 0 });
}
function grantPurchase(token, productId, txnId) {
  if (seenTxns.has(txnId)) return 'duplicate';
  for (const pl of state.players.values()) {
    if (pl.token && pl.token === token) { const r = applyBoost(pl, productId, txnId); if (r.ok) { saveSession(pl); recordIpBoost(pl.ip, pl); broadcast(); } return r.ok ? 'applied' : r.reason; }
  }
  const list = pendingBoosts.get(token) || [];
  list.push({ productId, txnId, at: Date.now() });
  pendingBoosts.set(token, list);
  return 'queued';
}
setInterval(() => {
  if (!PAID_ENABLED) return;
  const now = Date.now();
  for (const p of state.players.values()) {
    if (p.boosts.autoGuard && p.boosts.autoGuard.until > now) {
      const manualRecent = p.lastClicks.some((t) => now - t < 1500);
      if (!manualRecent && state.world.holder === p.faction) state.world.shield = Math.min(SHIELD_MAX, state.world.shield + 1);
    }
  }
}, 1000);

// ---- snapshot ----
function snapshot(forPlayer) {
  const pub = (f) => ({
    name: f.name, holder: f.holder, shield: Math.round(f.shield),
    slogan: f.custom ? f.custom.text : (f.holder ? SLOGANS[f.sloganIdx % SLOGANS.length] : null),
    custom: !!f.custom,
    hold: Object.entries(f.holdMs).sort((a, b) => b[1] - a[1]).map(([fid, ms]) => ({ faction: fid, sec: Math.round(ms / 1000) })),
  });
  const board = {};
  for (const p of state.players.values()) board[p.faction] = (board[p.faction] || 0) + p.clicks;
  const heroes = [...state.players.values()]
    .sort((a, b) => b.clicks - a.clicks).slice(0, 5)
    .map((p) => ({ name: (p.tag ? p.tag + '・' : '') + p.displayId, faction: p.faction, clicks: p.clicks, title: p.title && p.title.until > Date.now() ? p.title.text : null }));
  return {
    type: 'state',
    world: pub(state.world), cities: state.cities.map(pub),
    factions: FACTIONS, board, heroes,
    online: state.players.size,
    events: state.events.slice(0, 8),
    history: state.history.slice(0, 8),
    chat: forPlayer ? state.chat[forPlayer.faction].filter((m) => !m.hidden).slice(-30).map((m) => ({ mid: m.mid, name: m.name, text: m.text, at: m.at })) : [],
    chatAlly: forPlayer ? (state.chat[allyRoomKey(forPlayer.faction)] || []).filter((m) => !m.hidden).slice(-30).map((m) => ({ mid: m.mid, name: m.name, text: m.text, at: m.at })) : [],
    assists: Object.values(assists).sort((a, b) => b.count - a.count).slice(0, 5),
    paidEnabled: PAID_ENABLED, nextWorldAt, nextCityAt,
    paddle: PAID_ENABLED && PADDLE_CLIENT_TOKEN ? { token: PADDLE_CLIENT_TOKEN, prices: PADDLE_PRICES } : null,
    you: forPlayer ? { faction: forPlayer.faction, clicks: forPlayer.clicks, spent: forPlayer.spent, paused: forPlayer.paused, displayId: forPlayer.displayId, tag: forPlayer.tag || '', geo: forPlayer.geo ? { cc: forPlayer.geo.cc, city: forPlayer.geo.city } : null, ally: allyOf(forPlayer.faction), switched: !!forPlayer.switched, myAssists: (assists[forPlayer.faction + ':' + forPlayer.displayId] || {}).count || 0, title: forPlayer.title && forPlayer.title.until > Date.now() ? forPlayer.title.text : null, mutedUntil: forPlayer.mutedUntil,
      boosts: { personal: forPlayer.boosts.personal && forPlayer.boosts.personal.until > Date.now() ? { mult: forPlayer.boosts.personal.mult, until: forPlayer.boosts.personal.until } : null, autoGuard: forPlayer.boosts.autoGuard && forPlayer.boosts.autoGuard.until > Date.now() ? { until: forPlayer.boosts.autoGuard.until } : null } } : null,
  };
}
function broadcast() { for (const [ws, p] of state.players) if (ws.readyState === 1) ws.send(JSON.stringify(snapshot(p))); }
setInterval(broadcast, 500);

// ---- HTTP + WS ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url.split('?')[0] === '/webhook/paddle') {
    let raw = '';
    req.on('data', (d) => { raw += d; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try {
        const sig = String(req.headers['paddle-signature'] || '');
        const parts = {};
        sig.split(';').forEach((kv) => { const i = kv.indexOf('='); if (i > 0) parts[kv.slice(0, i).trim()] = kv.slice(i + 1).trim(); });
        const expect = PADDLE_WEBHOOK_SECRET ? crypto.createHmac('sha256', PADDLE_WEBHOOK_SECRET).update(`${parts.ts}:${raw}`).digest('hex') : '';
        if (!PADDLE_WEBHOOK_SECRET || !parts.ts || expect !== parts.h1) { res.writeHead(400); return res.end('bad signature'); }
        const ev = JSON.parse(raw);
        if (ev.event_type === 'transaction.completed') {
          const data = ev.data || {};
          const cd = data.custom_data || {};
          const priceId = data.items && data.items[0] && data.items[0].price && data.items[0].price.id;
          const productId = Object.keys(PADDLE_PRICES).find((k) => PADDLE_PRICES[k] && PADDLE_PRICES[k] === priceId) || cd.product;
          if (cd.token && productId) console.log('paddle grant:', grantPurchase(cd.token, productId, data.id), productId, data.id);
        }
        res.writeHead(200); res.end('ok');
      } catch (e) { res.writeHead(400); res.end('error'); }
    });
    return;
  }
  let file = req.url === '/' ? '/index.html' : req.url.split('?')[0];
  let fp = path.join(__dirname, 'public', file);
  if (!fs.existsSync(fp)) fp = path.join(__dirname, file);
  if (!fp.startsWith(__dirname) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); return res.end('not found'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
  fs.createReadStream(fp).pipe(res);
});
const wss = new WebSocketServer({ server });
wss.on('connection', async (ws, req) => {
  const headerRegion = (req.headers['cf-ipcountry'] || req.headers['x-region'] || '').toString().toLowerCase();
  const clientIp = (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '';
  let geo = null;
  let faction;
  const token = (() => { try { return new URL(req.url, 'http://x').searchParams.get('t') || ''; } catch { return ''; } })().replace(/[^a-zA-Z0-9]/g, '').slice(0, 32);
  const savedSession = token ? sessions.get(token) : null;
  const restored = savedSession && Date.now() - savedSession.lastSeen < SESSION_TTL ? savedSession : null;
  if (restored) {
    faction = restored.faction;
    geo = await lookupGeo(clientIp).catch(() => null);
  } else if (headerRegion) { faction = factionByRegion(headerRegion); geo = { cc: headerRegion, city: '', country: '' }; }
  else {
    geo = await lookupGeo(clientIp).catch(() => null);
    faction = geo && geo.cc ? factionByRegion(geo.cc) : balancedFaction();
  }
  // Overload guard (new players only — a returning player's faction is fixed):
  // a launch audience concentrated in one country would all land in one
  // faction and have nobody to fight. If the assigned faction is already
  // crowded (> average + 1 online), rebalance to smallest.
  if (!restored) {
    const counts = {}; FACTIONS.forEach((f) => { counts[f.id] = 0; });
    for (const pl of state.players.values()) counts[pl.faction] = (counts[pl.faction] || 0) + 1;
    const avg = state.players.size / FACTIONS.length;
    if (counts[faction] > avg + 1) faction = balancedFaction();
  }
  const p = { id: Math.random().toString(36).slice(2, 10), faction: faction, clicks: restored ? restored.clicks : 0, lastClicks: [], boosts: restored && restored.boosts ? restored.boosts : {}, spent: restored ? (restored.spent || 0) : 0, paused: false,
              displayId: restored ? restored.displayId : '無名俠客', title: null, lastChatAt: 0, mutedUntil: 0, lastIdChange: 0, changedOnce: false,
              switched: restored ? !!restored.switched : false, token: token, ip: clientIp, restored: !!restored,
              geo: geo, tag: restored && restored.tag ? restored.tag : geoTag(geo) };
  saveSession(p);
  // Apply any boost this player bought while offline (remaining time only).
  if (token && pendingBoosts.has(token)) {
    const list = pendingBoosts.get(token); pendingBoosts.delete(token);
    for (const pb of list) {
      const prod = PRODUCTS[pb.productId]; if (!prod || seenTxns.has(pb.txnId)) continue;
      const elapsed = Date.now() - pb.at;
      const remainMs = prod.minutes * 60 * 1000 - elapsed;
      if (remainMs <= 5000) continue;
      seenTxns.add(pb.txnId);
      p.boosts.personal = { mult: prod.mult, until: Date.now() + remainMs };
      const guardRemain = 30 * 60 * 1000 - elapsed;
      if (prod.autoGuard && guardRemain > 5000) p.boosts.autoGuard = { until: Date.now() + guardRemain };
      p.spent += prod.priceUSD;
    }
    saveSession(p);
  }
  // IP binding: a paid boost bought from this IP follows the IP. If this
  // connection (new token / new browser) has no active boost but the IP
  // record has one still running, re-attach it with remaining time.
  if (clientIp && ipBoosts.has(clientIp)) {
    const rec = ipBoosts.get(clientIp); const now = Date.now();
    const myPersonalUntil = p.boosts.personal ? p.boosts.personal.until : 0;
    if (rec.personal && rec.personal.until > now + 5000 && rec.personal.until > myPersonalUntil) {
      p.boosts.personal = { mult: rec.personal.mult, until: rec.personal.until };
      p.spent = Math.max(p.spent || 0, rec.spent || 0);
    }
    if (rec.autoGuard && rec.autoGuard.until > now + 5000 && !(p.boosts.autoGuard && p.boosts.autoGuard.until >= rec.autoGuard.until)) {
      p.boosts.autoGuard = { until: rec.autoGuard.until };
    }
    saveSession(p);
  }
  state.players.set(ws, p);
  ws.send(JSON.stringify(snapshot(p)));
  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    const now = Date.now();
    if (msg.type === 'click') { if (applyClick(p, msg.target || 'world').ok) broadcast(); }
    else if (msg.type === 'setId') {
      const name = mask(String(msg.name || '').trim()).slice(0, 8);
      if (!name || hasUrl(name) || isReservedId(name) || name.includes('*')) { ws.send(JSON.stringify({ type: 'notice', text: 'id_rejected' })); return; }
      if ([...state.players.values()].some((x) => x !== p && x.title && x.title.until > now && x.displayId === name)) { ws.send(JSON.stringify({ type: 'notice', text: 'id_taken' })); return; }
      if (p.lastIdChange && now - p.lastIdChange < 24 * 3600 * 1000 && p.displayId !== '無名俠客') { ws.send(JSON.stringify({ type: 'notice', text: 'id_cooldown' })); return; }
      p.displayId = name; p.lastIdChange = now;
      ws.send(JSON.stringify(snapshot(p))); broadcast();
    }
    else if (msg.type === 'slogan' && state.world.holder === p.faction && Number.isInteger(msg.idx)) { state.world.sloganIdx = msg.idx; state.world.custom = null; broadcast(); }
    else if (msg.type === 'customSlogan' && state.world.holder === p.faction) {
      const text = String(msg.text || '').trim().slice(0, 20);
      if (!text || hasUrl(text)) { ws.send(JSON.stringify({ type: 'notice', text: 'slogan_rejected' })); return; }
      const maskedText = mask(text);
      state.world.custom = { text: maskedText, by: p.id, byName: p.displayId, reports: new Set(), sid: ++state.seq };
      if (maskedText !== text) ws.send(JSON.stringify({ type: 'notice', text: 'masked' }));
      pushEvent(`${factionName(p.faction)} 掛上新標語：「${state.world.custom.text}」`);
      broadcast();
    }
    else if (msg.type === 'reportSlogan' && state.world.custom) {
      if ((p.reportsToday || 0) >= 5) { ws.send(JSON.stringify({ type: 'notice', text: 'report_cap' })); return; }
      p.reportsToday = (p.reportsToday || 0) + 1;
      const c = state.world.custom;
      if (!c.reports.has(p.id)) {
        c.reports.add(p.id);
        if (c.reports.size >= 3) { pushEvent('王旗標語遭檢舉下架，已換回預設標語'); state.world.custom = null; }
        broadcast();
      }
    }
    else if (msg.type === 'chat') {
      if (now < p.mutedUntil) { ws.send(JSON.stringify({ type: 'notice', text: 'muted' })); return; }
      if (now - p.lastChatAt < 10000) { ws.send(JSON.stringify({ type: 'notice', text: 'chat_slow' })); return; }
      const text = String(msg.text || '').trim().slice(0, 40);
      if (!text || hasUrl(text)) { ws.send(JSON.stringify({ type: 'notice', text: 'chat_rejected' })); return; }
      p.lastChatAt = now;
      if (mask(text) !== text) ws.send(JSON.stringify({ type: 'notice', text: 'masked' }));
      const roomKey = msg.scope === 'ally' ? allyRoomKey(p.faction) : p.faction;
      if (!state.chat[roomKey]) state.chat[roomKey] = [];
      const room = state.chat[roomKey];
      room.push({ mid: ++midSeq, pid: p.id, name: (p.tag ? p.tag + '・' : '') + p.displayId, text: mask(text), at: now, reports: new Set(), hidden: false });
      while (room.length > 50) room.shift();
      broadcast();
    }
    else if (msg.type === 'reportChat') {
      if ((p.reportsToday || 0) >= 5) { ws.send(JSON.stringify({ type: 'notice', text: 'report_cap' })); return; }
      p.reportsToday = (p.reportsToday || 0) + 1;
      for (const room of Object.values(state.chat)) {
        const m = room.find((x) => x.mid === msg.mid);
        if (m && !m.reports.has(p.id)) {
          m.reports.add(p.id);
          if (m.reports.size >= 3) {
            m.hidden = true;
            const author = [...state.players.values()].find((x) => x.id === m.pid);
            if (author) author.mutedUntil = now + 10 * 60 * 1000;
          }
          broadcast();
        }
      }
    }
    else if (msg.type === 'join' && msg.inv && !p.joinedViaInv && !p.restored) {
      const [invFaction, invName] = String(msg.inv).split(':');
      if (FACTIONS.some((f) => f.id === invFaction) && invName) {
        p.joinedViaInv = true; p.faction = invFaction; saveSession(p);
        const key = invFaction + ':' + invName;
        if (!assists[key]) assists[key] = { name: invName, faction: invFaction, count: 0 };
        assists[key].count += 1;
        pushEvent(`${invName} 的邀請帶來一位援軍加入${factionName(invFaction)}！`);
        ws.send(JSON.stringify(snapshot(p))); broadcast();
      }
    }
    else if (msg.type === 'switchFaction' && FACTIONS.some((f) => f.id === msg.faction) && msg.faction !== p.faction) {
      if (p.switched) { ws.send(JSON.stringify({ type: 'notice', text: 'switch_used' })); return; }
      if (p.clicks < (parseInt(process.env.SWITCH_POINTS || '1000', 10))) { ws.send(JSON.stringify({ type: 'notice', text: 'switch_points' })); return; }
      const oldName = (p.tag ? p.tag + '・' : '') + p.displayId;
      p.clicks = Math.floor(p.clicks / 2); p.faction = msg.faction; p.switched = true;
      pushEvent(`${oldName} 改投 ${factionName(msg.faction)}（公開紀錄）`);
      ws.send(JSON.stringify(snapshot(p))); broadcast();
    }
    else if (msg.type === 'setTag' && HOMETOWNS.includes(String(msg.tag))) { p.tag = String(msg.tag); ws.send(JSON.stringify(snapshot(p))); broadcast(); }
    else if (msg.type === 'setFaction' && !p.changedOnce && FACTIONS.some((f) => f.id === msg.faction)) { p.faction = msg.faction; p.changedOnce = true; ws.send(JSON.stringify(snapshot(p))); broadcast(); }
    else if (msg.type === 'pauseBuy') { p.paused = !!msg.value; ws.send(JSON.stringify(snapshot(p))); }
    else if (msg.type === 'buy') {
      if (p.paused) { ws.send(JSON.stringify({ type: 'buyResult', ok: false, reason: 'self_paused' })); return; }
      const r = handlePurchase(p, msg.product, msg.txn || '');
      ws.send(JSON.stringify({ type: 'buyResult', ...r }));
      broadcast();
    }
  });
  ws.on('close', () => { saveSession(p); if (p.boosts && (p.boosts.personal || p.boosts.autoGuard)) recordIpBoost(p.ip, p); state.players.delete(ws); });
});
server.listen(PORT, () => console.log(`KingFlag v1.1 on :${PORT} paid=${PAID_ENABLED}`));
