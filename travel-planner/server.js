// 旅行规划 Docker 版后端 —— Node.js 24，零 npm 依赖
// 仅用 node:http / node:sqlite / node:fs / node:path / 全局 fetch
// 规格：~/workspace/goals/travel-planning-app/docker/SPEC.md
'use strict';

const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || '/data';
const APP_DIR = __dirname;
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const UA = 'travel-planner-docker/1.1 (contact: local-nas)';
// 定位服务地址（默认 Nominatim 官方；NAS 上若被墙，可用环境变量指到其他 Nominatim 镜像）
const NOMINATIM_BASE = (process.env.NOMINATIM_BASE || 'https://nominatim.openstreetmap.org').replace(/\/$/, '');

// ---------------------------------------------------------------- 自更新（fpk 云端更新用；Docker 下仅提供状态接口）
// ----------------------------------------------------------------
const PKG_VAR = process.env.TRIM_PKGVAR || DATA_DIR;
const UPDATE_STATUS_FILE = path.join(PKG_VAR, 'update-status.json');
const UPDATE_TRIGGER_FILE = path.join(PKG_VAR, 'check-update-now');
function getAppVersion() {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'version.json'), 'utf8'));
    return typeof v.version === 'string' ? v.version : 'unknown';
  } catch { return 'unknown'; }
}
function readUpdateStatus() {
  try {
    const s = JSON.parse(fs.readFileSync(UPDATE_STATUS_FILE, 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch { return {}; }
}

// ---------------------------------------------------------------- 时间（上海）
// ----------------------------------------------------------------
function shanghaiParts(d = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const p = {};
  for (const x of fmt.formatToParts(d)) p[x.type] = x.value;
  return p;
}
function nowISO() {
  const p = shanghaiParts();
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}+08:00`;
}
function todayStr() { const p = shanghaiParts(); return `${p.year}-${p.month}-${p.day}`; }
function nowMinutes() { const p = shanghaiParts(); return (+p.hour) * 60 + (+p.minute); }
function parseDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3]);
}
function diffDays(a, b) { return Math.round((parseDate(b) - parseDate(a)) / 86400000); }
function addDays(dateStr, n) {
  const d = new Date(parseDate(dateStr) + n * 86400000);
  return d.toISOString().slice(0, 10);
}
function parseTimeHM(s) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(s || ''));
  return m ? (+m[1]) * 60 + (+m[2]) : null;
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ---------------------------------------------------------------- 通用小工具
// ----------------------------------------------------------------
function safeJson(str, fallback) {
  if (str == null || str === '') return fallback;
  if (typeof str === 'object') return str;
  try { return JSON.parse(str); } catch { return fallback; }
}
function maskKey(key) {
  if (!key) return '';
  const k = String(key);
  if (k.length <= 4) return '••••';
  return '••••' + k.slice(-4);
}
function str(v) { return v == null ? '' : String(v); }
function num(v, d = 0) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function bool(v) { return v === true || v === 1 || v === '1' || v === 'true'; }
function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
function round1(n) { return Math.round(n * 10) / 10; }

// ---------------------------------------------------------------- 数据库
// ----------------------------------------------------------------
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));

db.exec(`
CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1), base_url TEXT NOT NULL DEFAULT 'https://api.deepseek.com', model TEXT NOT NULL DEFAULT 'deepseek-flash',
  api_key TEXT NOT NULL DEFAULT '', bark_server TEXT NOT NULL DEFAULT 'https://api.day.app', bark_key TEXT NOT NULL DEFAULT '',
  ntfy_server TEXT NOT NULL DEFAULT 'https://ntfy.sh', ntfy_topic TEXT NOT NULL DEFAULT '',
  onebot_url TEXT NOT NULL DEFAULT '', onebot_token TEXT NOT NULL DEFAULT '', qq_group_id TEXT NOT NULL DEFAULT '',
  push_channel TEXT NOT NULL DEFAULT 'bark', qweather_host TEXT NOT NULL DEFAULT '', qweather_key TEXT NOT NULL DEFAULT '',
  reminder_master INTEGER NOT NULL DEFAULT 1, reminder_departure INTEGER NOT NULL DEFAULT 1, reminder_transport INTEGER NOT NULL DEFAULT 1,
  reminder_hotel INTEGER NOT NULL DEFAULT 1, reminder_meals INTEGER NOT NULL DEFAULT 1, reminder_meetup INTEGER NOT NULL DEFAULT 1,
  reminder_arrival INTEGER NOT NULL DEFAULT 1, reminder_deviation INTEGER NOT NULL DEFAULT 1,
  palette TEXT NOT NULL DEFAULT 'RL-01', created_at TEXT, updated_at TEXT);

CREATE TABLE IF NOT EXISTS trips(id INTEGER PRIMARY KEY AUTOINCREMENT, room_code TEXT UNIQUE, origin TEXT DEFAULT '', destination TEXT NOT NULL DEFAULT '待定',
  start_date TEXT DEFAULT '', end_date TEXT DEFAULT '', days INTEGER NOT NULL DEFAULT 0, travelers INTEGER NOT NULL DEFAULT 0,
  budget_cny INTEGER NOT NULL DEFAULT 0, budget_detail_json TEXT NOT NULL DEFAULT '{}',
  must_visit TEXT DEFAULT '', interests TEXT DEFAULT '', notes TEXT DEFAULT '', pace TEXT DEFAULT '适中',
  transport_out TEXT DEFAULT '', transport_back TEXT DEFAULT '', transport_local TEXT DEFAULT '', transport_pref TEXT DEFAULT '不限',
  plan_json TEXT, weather_json TEXT, chat_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'draft', opened_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS brief_submissions(id INTEGER PRIMARY KEY AUTOINCREMENT, trip_id INTEGER NOT NULL, person_name TEXT NOT NULL,
  origin TEXT DEFAULT '', destination TEXT NOT NULL, start_date TEXT DEFAULT '', end_date TEXT DEFAULT '', days INTEGER NOT NULL DEFAULT 0,
  travelers INTEGER NOT NULL DEFAULT 0, budget_cny INTEGER NOT NULL DEFAULT 0, budget_detail_json TEXT NOT NULL DEFAULT '{}',
  must_visit TEXT DEFAULT '', interests TEXT DEFAULT '', notes TEXT DEFAULT '', pace TEXT DEFAULT '适中',
  transport_out TEXT DEFAULT '', transport_back TEXT DEFAULT '', transport_local TEXT DEFAULT '', transport_pref TEXT DEFAULT '不限',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(trip_id, person_name));

CREATE TABLE IF NOT EXISTS brief_presence(trip_id INTEGER NOT NULL, person_name TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(trip_id, person_name));

CREATE TABLE IF NOT EXISTS room_members(trip_id INTEGER NOT NULL, person_name TEXT NOT NULL, joined_at TEXT NOT NULL, PRIMARY KEY(trip_id, person_name));

CREATE TABLE IF NOT EXISTS place_picks(id INTEGER PRIMARY KEY AUTOINCREMENT, trip_id INTEGER NOT NULL, name TEXT NOT NULL, category TEXT NOT NULL,
  highlight TEXT DEFAULT '', basis TEXT DEFAULT '', source_platform TEXT DEFAULT '', source_url TEXT DEFAULT '',
  bucket TEXT NOT NULL DEFAULT 'pool', created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS places(id INTEGER PRIMARY KEY AUTOINCREMENT, query TEXT UNIQUE NOT NULL, lat REAL, lon REAL, display_name TEXT DEFAULT '',
  short_name TEXT DEFAULT '', city TEXT DEFAULT '', created_at TEXT NOT NULL);

-- 路线缓存：按行程内容哈希；行程一改就失效。complete=1 才是算完整的路线（所有站点都有坐标），
-- 不完整的也缓存 5 分钟（避免每次进页面都重算一遍慢查询），过期后重算。
CREATE TABLE IF NOT EXISTS route_cache(trip_id INTEGER NOT NULL, plan_hash TEXT NOT NULL, route_json TEXT NOT NULL, complete INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY(trip_id, plan_hash));

CREATE TABLE IF NOT EXISTS wishes(id INTEGER PRIMARY KEY AUTOINCREMENT, trip_id INTEGER NOT NULL, person_name TEXT NOT NULL, want_places TEXT DEFAULT '',
  must_play TEXT DEFAULT '', budget_cap INTEGER, pace TEXT DEFAULT '', diet TEXT DEFAULT '', transport_ok TEXT DEFAULT '',
  time_limits TEXT DEFAULT '', notes TEXT DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS checkins(id INTEGER PRIMARY KEY AUTOINCREMENT, trip_id INTEGER NOT NULL, day INTEGER NOT NULL, time TEXT NOT NULL,
  title TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual', created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS locations(device_name TEXT PRIMARY KEY, lat REAL NOT NULL, lon REAL NOT NULL, accuracy REAL, at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS location_trail(id INTEGER PRIMARY KEY AUTOINCREMENT, device_name TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS weather_cache(id INTEGER PRIMARY KEY AUTOINCREMENT, city TEXT NOT NULL, date TEXT NOT NULL, payload_json TEXT NOT NULL, provider TEXT NOT NULL, fetched_at TEXT NOT NULL, UNIQUE(city, date));
CREATE TABLE IF NOT EXISTS reminder_log(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, trip_id INTEGER, title TEXT NOT NULL, body TEXT NOT NULL, channel TEXT DEFAULT '', status TEXT NOT NULL, created_at TEXT NOT NULL);
`);
db.prepare('INSERT OR IGNORE INTO settings(id, created_at, updated_at) VALUES(1, ?, ?)').run(nowISO(), nowISO());

// 1.1.7：trips 增加 creator_name（创建者名字）；已存在的库用 ALTER TABLE 补列（列已存在时忽略报错）
try { db.exec(`ALTER TABLE trips ADD COLUMN creator_name TEXT DEFAULT ''`); } catch (e) { /* 列已存在 */ }

function getSettings() {
  return db.prepare('SELECT * FROM settings WHERE id=1').get();
}

// ---------------------------------------------------------------- 房间号
// ----------------------------------------------------------------
const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // A-Z 去 O、I + 2-9
function genRoomCode() {
  let code = '';
  for (let i = 0; i < 6; i++) code += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
  return code;
}
function allocRoomCode() {
  for (let i = 0; i < 20; i++) {
    const code = genRoomCode();
    const exists = db.prepare('SELECT 1 FROM trips WHERE room_code=?').get(code);
    if (!exists) return code;
  }
  throw new Error('房间号分配失败，请重试');
}

// ---------------------------------------------------------------- 序列化
// ----------------------------------------------------------------
function tripOut(t) {
  return {
    id: t.id, roomCode: t.room_code, origin: t.origin, destination: t.destination,
    startDate: t.start_date, endDate: t.end_date, days: t.days, travelers: t.travelers,
    budgetCny: t.budget_cny, budgetDetail: normalizeBudgetDetail(safeJson(t.budget_detail_json, {})),
    mustVisit: t.must_visit, interests: t.interests, notes: t.notes, pace: t.pace,
    transportOut: t.transport_out, transportBack: t.transport_back,
    transportLocal: t.transport_local, transportPref: t.transport_pref,
    plan: safeJson(t.plan_json, null), weather: safeJson(t.weather_json, null),
    chat: safeJson(t.chat_json, []), status: t.status, openedAt: t.opened_at,
    creatorName: t.creator_name || '',
    createdAt: t.created_at, updatedAt: t.updated_at,
  };
}
function briefOut(b) {
  return {
    id: b.id, tripId: b.trip_id, personName: b.person_name, origin: b.origin,
    destination: b.destination, startDate: b.start_date, endDate: b.end_date,
    days: b.days, travelers: b.travelers, budgetCny: b.budget_cny,
    budgetDetail: normalizeBudgetDetail(safeJson(b.budget_detail_json, {})), mustVisit: b.must_visit,
    interests: b.interests, notes: b.notes, pace: b.pace,
    transportOut: b.transport_out, transportBack: b.transport_back,
    transportLocal: b.transport_local, transportPref: b.transport_pref,
    createdAt: b.created_at, updatedAt: b.updated_at,
  };
}
function pickOut(p) {
  return {
    id: p.id, tripId: p.trip_id, name: p.name, category: p.category,
    highlight: p.highlight, basis: p.basis, sourcePlatform: p.source_platform,
    sourceUrl: p.source_url, bucket: p.bucket, createdAt: p.created_at,
  };
}
function checkinOut(c) {
  return {
    id: c.id, tripId: c.trip_id, day: c.day, time: c.time,
    title: c.title, source: c.source, createdAt: c.created_at,
  };
}

function getTripOrThrow(id) {
  const t = db.prepare('SELECT * FROM trips WHERE id=?').get(num(id, 0));
  if (!t) throw new Error('行程不存在');
  return t;
}

// ---- 房间成员（1.1.9：房间按人隔离，只有加入房间的人才能看到内容）----
// 孤儿行程：1.1.7 之前建的、creator_name 为空且没有任何成员/提交的，先当作谁都能看，
// 避免它们直接消失；一旦有人加入或提交需求，就按正常成员规则走。
function isOrphanTrip(t) {
  if ((t.creator_name || '').trim()) return false;
  if (db.prepare('SELECT 1 FROM room_members WHERE trip_id=? LIMIT 1').get(t.id)) return false;
  if (db.prepare('SELECT 1 FROM brief_submissions WHERE trip_id=? LIMIT 1').get(t.id)) return false;
  return true;
}
function isMember(t, personName) {
  if (isOrphanTrip(t)) return true;
  const name = str(personName).trim();
  if (!name) return false;
  if ((t.creator_name || '').trim() === name) return true;
  if (db.prepare('SELECT 1 FROM room_members WHERE trip_id=? AND person_name=?').get(t.id, name)) return true;
  return !!db.prepare('SELECT 1 FROM brief_submissions WHERE trip_id=? AND person_name=?').get(t.id, name);
}
function requireMember(t, personName) {
  if (!isMember(t, personName)) throw new Error('not_member');
}
function addMember(tripId, personName) {
  const name = str(personName).trim();
  if (!name) return;
  db.prepare('INSERT OR IGNORE INTO room_members(trip_id, person_name, joined_at) VALUES(?,?,?)')
    .run(tripId, name, nowISO());
}

const DEFAULT_BUDGET_DETAIL = {
  transport: 0, lodging: 0, food: 0, tickets: 0, shopping: 0, other: 0,
  undecided: { transport: false, lodging: false, food: false, tickets: false, shopping: false, other: false },
};
function normalizeBudgetDetail(input) {
  const out = JSON.parse(JSON.stringify(DEFAULT_BUDGET_DETAIL));
  const src = safeJson(input, null) || (typeof input === 'object' && input !== null ? input : null);
  if (src) {
    for (const k of ['transport', 'lodging', 'food', 'tickets', 'shopping', 'other']) {
      if (src[k] != null) out[k] = num(src[k], 0);
    }
    if (src.undecided && typeof src.undecided === 'object') {
      for (const k of Object.keys(out.undecided)) {
        if (src.undecided[k] != null) out.undecided[k] = bool(src.undecided[k]);
      }
    }
  }
  return out;
}
function tripFieldsFromBody(body) {
  const f = {};
  if (body.origin !== undefined) f.origin = str(body.origin);
  if (body.destination !== undefined) f.destination = str(body.destination);
  if (body.startDate !== undefined) f.start_date = str(body.startDate);
  if (body.endDate !== undefined) f.end_date = str(body.endDate);
  if (body.days !== undefined) f.days = num(body.days, 0);
  if (body.travelers !== undefined) f.travelers = num(body.travelers, 0);
  if (body.budgetCny !== undefined) f.budget_cny = num(body.budgetCny, 0);
  if (body.budgetDetail !== undefined) f.budget_detail_json = JSON.stringify(normalizeBudgetDetail(body.budgetDetail));
  if (body.mustVisit !== undefined) f.must_visit = str(body.mustVisit);
  if (body.interests !== undefined) f.interests = str(body.interests);
  if (body.notes !== undefined) f.notes = str(body.notes);
  if (body.pace !== undefined) f.pace = str(body.pace) || '适中';
  if (body.transportOut !== undefined) f.transport_out = str(body.transportOut);
  if (body.transportBack !== undefined) f.transport_back = str(body.transportBack);
  if (body.transportLocal !== undefined) {
    f.transport_local = Array.isArray(body.transportLocal) ? body.transportLocal.join('、') : str(body.transportLocal);
  }
  if (body.transportPref !== undefined) f.transport_pref = str(body.transportPref);
  // 起止日期已填而天数为 0 时按日期推导
  if (f.start_date && f.end_date && (!f.days || f.days === 0)) {
    const d = diffDays(f.start_date, f.end_date) + 1;
    if (d > 0) f.days = d;
  }
  return f;
}
function deriveDays(f) {
  if (f.start_date && f.end_date && (!f.days || f.days === 0)) {
    const d = diffDays(f.start_date, f.end_date) + 1;
    if (d > 0) f.days = d;
  }
  return f;
}
function tripDates(trip) {
  if (!trip.start_date) return [];
  const days = trip.days > 0 ? trip.days : (trip.end_date ? diffDays(trip.start_date, trip.end_date) + 1 : 1);
  if (!days || days <= 0) return [trip.start_date];
  const out = [];
  for (let i = 0; i < Math.min(days, 60); i++) out.push(addDays(trip.start_date, i));
  return out;
}

// ---------------------------------------------------------------- LLM 调用（SPEC 第 4 节）
// ----------------------------------------------------------------
const NO_KEY_ERROR = '未配置模型接口，请先在设置里填入 Base URL、模型名和 API Key';

function chatCompletionsUrl(baseUrl) {
  let b = (baseUrl || '').trim().replace(/\/+$/, '');
  if (!b) b = 'https://api.deepseek.com';
  return b + '/chat/completions';
}

async function callLLM(settings, messages, opts = {}) {
  const timeoutMs = opts.timeoutMs || 60000;
  const wantJson = !!opts.json;
  if (!settings || !settings.api_key) throw new Error(NO_KEY_ERROR);
  const msgs = messages.map((m) => ({ role: m.role, content: m.content }));
  if (wantJson) {
    const all = msgs.map((m) => m.content || '').join('\n');
    if (!/json/i.test(all)) {
      // 兜底：提示词必须含 JSON 一词，否则 DeepSeek 报 400
      const last = msgs[msgs.length - 1];
      last.content = (last.content || '') + '\n只输出一个 JSON 对象，不要输出其他文字。';
    }
  }
  const body = { model: settings.model, messages: msgs };
  if (wantJson) body.response_format = { type: 'json_object' };
  let res;
  try {
    res = await fetch(chatCompletionsUrl(settings.base_url), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + settings.api_key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    if (e && e.name === 'TimeoutError') throw new Error('模型调用超时（60 秒）');
    throw new Error('模型调用失败：' + (e.message || '网络错误'));
  }
  const text = await res.text();
  if (!res.ok) {
    // 上游报错原样透传 message
    let msg = `模型接口返回 HTTP ${res.status}`;
    try {
      const j = JSON.parse(text);
      if (j && j.error && j.error.message) msg = j.error.message;
      else if (j && j.message) msg = j.message;
    } catch { if (text) msg = text.slice(0, 300); }
    throw new Error(msg);
  }
  let j;
  try { j = JSON.parse(text); } catch { throw new Error('模型返回内容不是合法 JSON'); }
  const content = j && j.choices && j.choices[0] && j.choices[0].message
    ? (j.choices[0].message.content || '') : '';
  if (!wantJson) return content;
  // 截取第一个 { 到最后一个 } 解析
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) throw new Error('模型没有返回 JSON 对象');
  try { return JSON.parse(content.slice(start, end + 1)); }
  catch { throw new Error('模型返回的 JSON 解析失败'); }
}

// ---------------------------------------------------------------- 证据搜索：DuckDuckGo HTML
// ----------------------------------------------------------------
function decodeDdgHref(href) {
  if (!href) return '';
  try {
    if (href.startsWith('//')) href = 'https:' + href;
    const u = new URL(href, 'https://duckduckgo.com');
    if (u.hostname.includes('duckduckgo.com') && u.pathname.startsWith('/l/')) {
      const target = u.searchParams.get('uddg');
      if (target) return decodeURIComponent(target);
      return '';
    }
    return href;
  } catch { return href; }
}

async function ddgSearch(query, timeoutMs = 15000) {
  const url = 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query);
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error('DuckDuckGo 返回 HTTP ' + res.status);
  const html = await res.text();
  const urls = [];
  const seen = new Set();
  const patterns = [
    /class="result__a"[^>]*href="([^"]+)"/g,
    /href="([^"]+)"[^>]*class="result__a"/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(html)) !== null) {
      const u = decodeDdgHref(m[1]);
      if (/^https?:\/\//.test(u) && !seen.has(u)) { seen.add(u); urls.push(u); }
      if (urls.length >= 8) break;
    }
    if (urls.length >= 8) break;
  }
  return urls;
}

async function ddgSearchMany(queries, perTimeoutMs = 15000) {
  const results = await Promise.allSettled(queries.map((q) => ddgSearch(q, perTimeoutMs)));
  const all = [];
  const seen = new Set();
  for (const r of results) {
    if (r.status === 'fulfilled') {
      for (const u of r.value) if (!seen.has(u)) { seen.add(u); all.push(u); }
    }
  }
  return all;
}

// ---------------------------------------------------------------- 地理编码：Nominatim（places 表缓存，1 秒节流）
// ----------------------------------------------------------------
let lastNominatimAt = 0;
async function nominatimThrottle() {
  const now = Date.now();
  const wait = 1100 - (now - lastNominatimAt);
  if (wait > 0) await sleep(wait);
  lastNominatimAt = Date.now();
}

// Nominatim 限速 1 次/秒：用一条队把查询串起来，并行调用也不会一拥而上被 403
let nominatimQueue = Promise.resolve();
async function nominatimSearch(q, limit = 5) {
  const task = nominatimQueue.then(async () => {
    await nominatimThrottle();
    const url = NOMINATIM_BASE + '/search?format=json&limit=' + limit
      + '&accept-language=zh-CN&q=' + encodeURIComponent(q);
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error('Nominatim 返回 HTTP ' + res.status);
    const arr = await res.json();
    if (!Array.isArray(arr)) return [];
    return arr.map((r) => ({
      lat: parseFloat(r.lat), lon: parseFloat(r.lon),
      display_name: r.display_name || '',
      short_name: String(r.display_name || '').split(',')[0].trim(),
    })).filter((r) => Number.isFinite(r.lat) && Number.isFinite(r.lon));
  });
  nominatimQueue = task.catch(() => {});
  return task;
}

function cachePlace(query, hit, city) {
  db.prepare(`INSERT INTO places(query, lat, lon, display_name, short_name, city, created_at)
    VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(query) DO UPDATE SET lat=excluded.lat, lon=excluded.lon,
      display_name=excluded.display_name, short_name=excluded.short_name,
      city=excluded.city, created_at=excluded.created_at`).run(
    query, hit ? hit.lat : null, hit ? hit.lon : null,
    hit ? hit.display_name : '', hit ? (hit.short_name || '') : '', city || '', nowISO());
}

// 快速探针：Nominatim 从 NAS 常常连不上（每查一次最多等 15 秒），
// 先花 5 秒探一下，不通就整轮跳过 Nominatim、直接走模型兜底，
// 免得定位阶段把 25 秒预算耗光、模型兜底根本轮不上。
async function nominatimReachable() {
  try {
    const res = await fetch(NOMINATIM_BASE + '/search?format=json&limit=1&q=Shanghai', {
      headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch { return false; }
}

async function geocodeCity(city, netOk = true) {
  if (!city) return null;
  const key = 'city:' + city;
  const cached = db.prepare('SELECT * FROM places WHERE query=?').get(key);
  if (cached && cached.lat != null) return { lat: cached.lat, lon: cached.lon, display_name: cached.display_name, short_name: cached.short_name };
  if (!netOk) return null;
  try {
    const res = await nominatimSearch(city, 1);
    if (res.length) { cachePlace(key, res[0], city); return res[0]; }
  } catch { /* 忽略，走 null */ }
  return null;
}

// 带括号区域提示的地点按区域所在区县选门店；同名异地 >100km 丢弃
// netOk=false（探针确认 Nominatim 不通）时只读缓存、不发网络请求
async function geocodePlace(title, city, center, netOk = true) {
  const m = String(title || '').match(/[（(]([^）)]+)[）)]/);
  const area = m ? m[1] : '';
  const name = String(title || '').replace(/[（(][^）)]*[）)]/g, '').trim();
  if (!name) return null;
  const queries = [];
  if (area && city) queries.push(`${name} ${area} ${city}`);
  if (city) queries.push(`${name} ${city}`);
  queries.push(name);
  for (const q of queries) {
    const cached = db.prepare('SELECT * FROM places WHERE query=?').get(q);
    if (cached && cached.lat != null) {
      if (center && haversineKm(cached.lat, cached.lon, center.lat, center.lon) > 100) continue;
      return { lat: cached.lat, lon: cached.lon, display_name: cached.display_name, short_name: cached.short_name || name };
    }
    // 无缓存，或缓存的是旧的失败空值：一律重新查网络（旧空值不再钉死重试）
    if (!netOk) return null;
    let res = [];
    let netErr = false;
    try { res = await nominatimSearch(q, 5); } catch { res = []; netErr = true; }
    // 网络本身不通时换个问法也没用，直接放弃本站、不再烧预算
    if (netErr) return null;
    let pick = null;
    for (const r of res) {
      if (center && haversineKm(r.lat, r.lon, center.lat, center.lon) > 100) continue;
      pick = r; break;
    }
    // 只缓存真正查到的坐标，空值不写库——失败了下次还能重试
    if (pick) cachePlace(q, pick, city);
    if (pick) return { lat: pick.lat, lon: pick.lon, display_name: pick.display_name, short_name: pick.short_name || name };
  }
  return null;
}

function shortNameOf(title) {
  return String(title || '').replace(/[（(][^）)]*[）)]/g, '').trim().slice(0, 12) || String(title || '');
}

async function osrmDistanceKm(a, b) {
  const url = `https://router.project-osrm.org/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=false`;
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error('OSRM HTTP ' + res.status);
  const j = await res.json();
  const d = j && j.routes && j.routes[0] && j.routes[0].distance;
  if (!Number.isFinite(d)) throw new Error('OSRM 无路线');
  return d / 1000;
}

// ---------------------------------------------------------------- 天气
// ----------------------------------------------------------------
const WMO_TEXT = {
  0: '晴', 1: '多云', 2: '多云', 3: '阴', 45: '雾', 48: '雾',
  51: '毛毛雨', 53: '毛毛雨', 55: '毛毛雨', 56: '冻毛毛雨', 57: '冻毛毛雨',
  61: '小雨', 63: '中雨', 65: '大雨', 66: '冻雨', 67: '冻雨',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
  80: '阵雨', 81: '阵雨', 82: '暴雨', 85: '阵雪', 86: '阵雪',
  95: '雷阵雨', 96: '冰雹', 99: '冰雹',
};

function getCachedDay(city, date) {
  const row = db.prepare('SELECT * FROM weather_cache WHERE city=? AND date=?').get(city, date);
  if (!row) return null;
  const payload = safeJson(row.payload_json, null);
  if (!payload) return null;
  const fetched = Date.parse(row.fetched_at);
  // 过去的日期缓存永久有效；未来日期缓存 6 小时内有效
  if (date < todayStr()) return payload;
  if (Number.isFinite(fetched) && Date.now() - fetched < 6 * 3600 * 1000) return payload;
  return null;
}
function putCachedDay(city, date, day, provider) {
  db.prepare(`INSERT INTO weather_cache(city, date, payload_json, provider, fetched_at)
    VALUES(?,?,?,?,?) ON CONFLICT(city, date) DO UPDATE SET
    payload_json=excluded.payload_json, provider=excluded.provider, fetched_at=excluded.fetched_at`)
    .run(city, date, JSON.stringify(day), provider, nowISO());
}

async function qweatherDaily(host, key, city) {
  const base = /^https?:\/\//.test(host) ? host.replace(/\/+$/, '') : 'https://' + host.replace(/\/+$/, '');
  const geoRes = await fetch(`${base}/geo/v2/city/lookup?location=${encodeURIComponent(city)}&key=${encodeURIComponent(key)}`, {
    headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000),
  });
  const geoText = await geoRes.text();
  let geo;
  try { geo = JSON.parse(geoText); } catch { throw new Error(`城市查询失败：HTTP ${geoRes.status}`); }
  if (geo.code !== '200' || !geo.location || !geo.location.length) {
    throw new Error(`城市查询失败：${qweatherCodeText(geo.code, geoRes.status)}`);
  }
  const locId = geo.location[0].id;
  const days = new Map();
  const fetches = [
    fetch(`${base}/v7/weather/7d?location=${locId}&key=${encodeURIComponent(key)}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) }),
    fetch(`${base}/v7/weather/30d?location=${locId}&key=${encodeURIComponent(key)}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) }),
  ];
  const results = await Promise.allSettled(fetches);
  let lastErr = '';
  for (const r of results) {
    if (r.status !== 'fulfilled') { lastErr = r.reason && r.reason.message ? r.reason.message : '请求失败'; continue; }
    const res = r.value;
    const text = await res.text();
    let j;
    try { j = JSON.parse(text); } catch { lastErr = `和风返回非 JSON（HTTP ${res.status}）`; continue; }
    if (j.code !== '200' || !Array.isArray(j.daily)) {
      lastErr = `和风预报失败：${qweatherCodeText(j.code, res.status)}`;
      continue;
    }
    for (const d of j.daily) {
      days.set(d.fxDate, {
        date: d.fxDate, text: d.textDay || '', high: num(d.tempMax, null), low: num(d.tempMin, null),
        rain: d.precip != null ? num(d.precip, null) : null,
        provider: 'qweather', source: '和风天气',
      });
    }
  }
  return { days, error: days.size ? '' : lastErr };
}

function qweatherCodeText(code, httpStatus) {
  const c = String(code || '');
  if (c === '401' || httpStatus === 401) return 'Key 无效或未授权（401）';
  if (c === '403' || httpStatus === 403) return 'Host 与 Key 非同一项目（403）';
  if (c === '402' || httpStatus === 402) return '额度用完（402）';
  if (c === '429' || httpStatus === 429) return '请求超限（429）';
  if (c === '400') return '请求参数错误（400）';
  if (c) return `和风返回 code ${c}（HTTP ${httpStatus}）`;
  return `HTTP ${httpStatus}`;
}

async function openMeteoDaily(lat, lon, start, end, archive) {
  const base = archive ? 'https://archive-api.open-meteo.com/v1/archive' : 'https://api.open-meteo.com/v1/forecast';
  const vars = archive
    ? 'weathercode,temperature_2m_max,temperature_2m_min,precipitation_sum'
    : 'weathercode,temperature_2m_max,temperature_2m_min,precipitation_probability_max';
  const url = `${base}?latitude=${lat}&longitude=${lon}&daily=${vars}&timezone=Asia%2FShanghai&start_date=${start}&end_date=${end}`;
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error('Open-Meteo 返回 HTTP ' + res.status);
  const j = await res.json();
  if (j.error) throw new Error('Open-Meteo：' + (j.reason || '请求失败'));
  const d = j.daily || {};
  const out = new Map();
  const dates = d.time || [];
  for (let i = 0; i < dates.length; i++) {
    const code = d.weathercode ? d.weathercode[i] : null;
    let rain = null;
    if (d.precipitation_probability_max && d.precipitation_probability_max[i] != null) rain = d.precipitation_probability_max[i];
    else if (d.precipitation_sum && d.precipitation_sum[i] != null) rain = d.precipitation_sum[i] > 0 ? 50 : 0;
    out.set(dates[i], {
      date: dates[i], text: WMO_TEXT[code] || '多云',
      high: d.temperature_2m_max ? Math.round(d.temperature_2m_max[i]) : null,
      low: d.temperature_2m_min ? Math.round(d.temperature_2m_min[i]) : null,
      rain, provider: archive ? 'archive' : 'openmeteo',
      source: 'Open-Meteo',
    });
  }
  return out;
}

async function computeWeather(trip, force = false) {
  if (!force && trip.weather_json) {
    const cached = safeJson(trip.weather_json, null);
    const dates = tripDates(trip);
    if (cached && cached.days && cached.days.length && dates.length
      && cached.days.length === dates.length && cached.days[0].date === dates[0]) {
      return cached;
    }
  }
  const dates = tripDates(trip);
  if (!dates.length) return { days: [], source: '', warning: '未填写出发日期，无法查询天气' };
  const s = getSettings();
  const today = todayStr();
  const out = new Map();
  let qweatherOk = 0;
  let qweatherErr = '';
  const qConfigured = !!(s.qweather_host && s.qweather_key);
  if (qConfigured) {
    try {
      const q = await qweatherDaily(s.qweather_host, s.qweather_key, trip.destination);
      for (const [d, day] of q.days) {
        if (dates.includes(d)) { out.set(d, day); qweatherOk++; }
      }
      if (q.error) qweatherErr = q.error;
    } catch (e) { qweatherErr = e.message || '和风查询失败'; }
  }
  // Open-Meteo 兜底：按缺失日期分组拉取（过去实测 / 16 天内预报 / 超范围去年同期）
  const missing = dates.filter((d) => !out.has(d));
  if (missing.length) {
    const cachedHits = [];
    const need = [];
    for (const d of missing) {
      const c = getCachedDay(trip.destination, d);
      if (c) { out.set(d, c); cachedHits.push(d); } else need.push(d);
    }
    if (need.length) {
      try {
        const geo = await geocodeCity(trip.destination);
        if (geo) {
          // forecast API 覆盖 [今天-92 天, 今天+14 天]；更早的过去日期走归档；超预报范围走去年同期
          const groups = { forecast: [], archive: [], lastyear: [] };
          for (const d of need) {
            const delta = diffDays(today, d);
            if (delta < -92) groups.archive.push(d);
            else if (delta <= 14) groups.forecast.push(d);
            else groups.lastyear.push(d);
          }
          const jobs = [];
          const pushRange = (list, archive, lastYear) => {
            if (!list.length) return;
            const start = list[0], end = list[list.length - 1];
            const sDate = lastYear ? addDays(start, -365) : start;
            const eDate = lastYear ? addDays(end, -365) : end;
            jobs.push((async () => {
              try {
                const res = await openMeteoDaily(geo.lat, geo.lon, sDate, eDate, archive);
                for (const [k, v] of res) {
                  const realDate = lastYear ? addDays(k, 365) : k;
                  const day = { ...v, date: realDate, provider: lastYear ? 'lastyear' : v.provider };
                  out.set(realDate, day);
                  putCachedDay(trip.destination, realDate, day, day.provider);
                }
              } catch {
                // 整段失败时逐日重试（避免一段越界拖垮整段内其他日期）
                for (const d of list) {
                  try {
                    const sd = lastYear ? addDays(d, -365) : d;
                    const res = await openMeteoDaily(geo.lat, geo.lon, sd, sd, archive);
                    const v = res.get(sd);
                    if (v) {
                      const day = { ...v, date: d, provider: lastYear ? 'lastyear' : v.provider };
                      out.set(d, day);
                      putCachedDay(trip.destination, d, day, day.provider);
                    }
                  } catch { /* 该日留空 */ }
                }
              }
            })());
          };
          pushRange(groups.forecast, false, false);
          pushRange(groups.archive, true, false);
          pushRange(groups.lastyear, true, true);
          await Promise.allSettled(jobs);
          // 预报不可用时（如 Open-Meteo 当日限额耗尽），未来日期改取去年同期归档并标 provider lastyear，好过留空“未知”；过去日期失败则留空，不拿去年的冒充实测
          const stillMissing = need.filter((d) => !out.has(d) && diffDays(today, d) > 0);
          for (const d of stillMissing) {
            try {
              const sd = addDays(d, -365);
              const res = await openMeteoDaily(geo.lat, geo.lon, sd, sd, true);
              const v = res.get(sd);
              if (v) {
                const day = { ...v, date: d, provider: 'lastyear' };
                out.set(d, day);
                putCachedDay(trip.destination, d, day, 'lastyear');
              }
            } catch { /* 该日留空 */ }
          }
        }
      } catch { /* 兜底失败则留空 */ }
    }
  }
  const days = dates.map((d) => out.get(d) || {
    date: d, text: '未知', high: null, low: null, rain: null, provider: '', source: '',
  });
  let source;
  if (qweatherOk === dates.length) source = '和风天气';
  else if (qweatherOk > 0) source = '和风天气 + Open-Meteo';
  else source = 'Open-Meteo';
  let warning = '';
  if (qConfigured && qweatherOk === 0) {
    warning = `和风天气查询失败（${qweatherErr || '未知原因'}），已改用 Open-Meteo 数据；请去设置里测试和风连接`;
  }
  const weather = { days, source, warning };
  db.prepare('UPDATE trips SET weather_json=?, updated_at=? WHERE id=?')
    .run(JSON.stringify(weather), nowISO(), trip.id);
  return weather;
}

function stampWeatherIntoPlan(plan, weather) {
  if (!plan || !Array.isArray(plan.days) || !weather || !Array.isArray(weather.days)) return plan;
  const byDate = new Map(weather.days.map((d) => [d.date, d]));
  for (const day of plan.days) {
    // plan 的 day 没有日期时按行程起止推导需外部传入；这里只覆盖已带 date 的
    if (day.date && byDate.has(day.date)) {
      const w = byDate.get(day.date);
      day.weather = `${w.text} ${w.low != null ? w.low : ''}~${w.high != null ? w.high : ''}°C`;
    }
  }
  return plan;
}

// ---------------------------------------------------------------- 推送三通道
// ----------------------------------------------------------------
async function barkPush(settings, title, body) {
  if (!settings.bark_key) return { ok: false, error: '未配置 Bark Key，请先在设置里填写' };
  const server = (settings.bark_server || 'https://api.day.app').replace(/\/+$/, '');
  const url = `${server}/${encodeURIComponent(settings.bark_key)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, body }),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok) return { ok: false, error: `Bark 返回 HTTP ${res.status}：${text.slice(0, 200)}` };
  try { const j = JSON.parse(text); if (j.code && j.code !== 200) return { ok: false, error: `Bark 返回 code ${j.code}：${j.message || ''}` }; } catch { /* 非 JSON 也算成功 */ }
  return { ok: true };
}

async function ntfyPush(settings, title, body) {
  if (!settings.ntfy_topic) return { ok: false, error: '未配置 ntfy 主题，请先在设置里填写' };
  const server = (settings.ntfy_server || 'https://ntfy.sh').replace(/\/+$/, '');
  const res = await fetch(`${server}/${encodeURIComponent(settings.ntfy_topic)}`, {
    method: 'POST',
    headers: { Title: title, 'Content-Type': 'text/plain; charset=utf-8' },
    body,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return { ok: false, error: `ntfy 返回 HTTP ${res.status}` };
  return { ok: true };
}

async function qqPush(settings, title, body) {
  if (!settings.onebot_url) return { ok: false, error: '未配置 OneBot 地址，请先在设置里填写' };
  if (!settings.qq_group_id) return { ok: false, error: '未配置监听群号，请先在设置里填写' };
  const base = settings.onebot_url.replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json' };
  if (settings.onebot_token) headers.Authorization = 'Bearer ' + settings.onebot_token;
  const res = await fetch(`${base}/send_group_msg`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ group_id: Number(settings.qq_group_id) || settings.qq_group_id, message: `${title}\n${body}` }),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok) return { ok: false, error: `OneBot 返回 HTTP ${res.status}：${text.slice(0, 200)}` };
  try {
    const j = JSON.parse(text);
    if (j.status && j.status !== 'ok') return { ok: false, error: `OneBot 返回：${j.message || j.wording || text.slice(0, 200)}` };
  } catch { /* 忽略 */ }
  return { ok: true };
}

async function pushViaChannel(settings, title, body) {
  const channel = settings.push_channel || 'bark';
  let r;
  if (channel === 'ntfy') r = await ntfyPush(settings, title, body);
  else if (channel === 'qq') r = await qqPush(settings, title, body);
  else r = await barkPush(settings, title, body);
  return { channel, ...r };
}

// ---------------------------------------------------------------- 提醒引擎
// ----------------------------------------------------------------
function classifyItem(item) {
  const cat = item.category || '';
  const t = (item.title || '') + ' ' + (item.detail || '');
  if (cat === '餐饮' || /早餐|午餐|晚餐|吃饭|餐厅|小吃|早茶|夜宵/.test(t)) return 'meals';
  if (cat === '住宿' || /入住|酒店|民宿/.test(t)) return 'hotel';
  if (/集合|见面|碰头|会合/.test(t)) return 'meetup';
  if (/出发|启程|前往机场|去机场|赶往/.test(t)) return 'departure';
  if (cat === '交通' || /高铁|火车|飞机|航班|大巴|打车|地铁|公交|轮渡|轮船/.test(t)) return 'transport';
  return null;
}
const KIND_LABEL = { departure: '出发', transport: '交通', hotel: '住宿', meals: '餐饮', meetup: '集合' };

async function runReminderChecks() {
  const s = getSettings();
  const sent = [];
  if (!s.reminder_master) return { sent };
  const today = todayStr();
  const nowMin = nowMinutes();
  const trips = db.prepare(
    "SELECT * FROM trips WHERE plan_json IS NOT NULL AND start_date <= ? AND end_date >= ?"
  ).all(today, today);
  for (const trip of trips) {
    const plan = safeJson(trip.plan_json, null);
    if (!plan || !Array.isArray(plan.days)) continue;
    const dayIdx = diffDays(trip.start_date, today) + 1;
    const day = plan.days.find((d) => d.day === dayIdx);
    if (!day || !Array.isArray(day.items)) continue;
    for (const item of day.items) {
      if (!item.time) continue;
      const kind = classifyItem(item);
      if (!kind) continue;
      if (!s['reminder_' + kind]) continue;
      const lead = kind === 'meals' ? 30 : 60;
      const tMin = parseTimeHM(item.time);
      if (tMin == null) continue;
      const remindAt = tMin - lead;
      if (nowMin < remindAt || nowMin > tMin + 10) continue;
      // 已打卡则抑制
      const checked = db.prepare('SELECT 1 FROM checkins WHERE trip_id=? AND day=? AND time=? AND title=?')
        .get(trip.id, dayIdx, item.time, item.title);
      if (checked) continue;
      // 当天同 kind+标题去重
      const logged = db.prepare("SELECT 1 FROM reminder_log WHERE kind=? AND trip_id=? AND title=? AND substr(created_at,1,10)=?")
        .get('time:' + kind, trip.id, item.title, today);
      if (logged) continue;
      const title = `行程提醒 · ${trip.destination}`;
      const body = `${item.time} ${item.title}（${KIND_LABEL[kind]}提醒，提前${lead}分钟）`;
      let push = { channel: s.push_channel || 'bark', ok: false, error: '未推送' };
      try { push = await pushViaChannel(s, title, body); } catch (e) { push = { channel: s.push_channel || 'bark', ok: false, error: e.message }; }
      db.prepare('INSERT INTO reminder_log(kind, trip_id, title, body, channel, status, created_at) VALUES(?,?,?,?,?,?,?)')
        .run('time:' + kind, trip.id, item.title, body, push.channel, push.ok ? 'sent' : 'failed', nowISO());
      sent.push({ kind: 'time:' + kind, tripId: trip.id, title: item.title, channel: push.channel, status: push.ok ? 'sent' : 'failed', error: push.error || '' });
    }
    // 到达 / 偏离：按最新位置与当天站点比对
    await checkArrivalDeviation(s, trip, day, dayIdx, today, nowMin, sent);
  }
  return { sent };
}

async function checkArrivalDeviation(s, trip, day, dayIdx, today, nowMin, sent) {
  const devices = db.prepare('SELECT * FROM locations').all();
  if (!devices.length) return;
  // 当天站点（只用 places 缓存，不现场地理编码，避免拖慢提醒轮次）
  const stops = [];
  for (const item of day.items || []) {
    if (item.category === '交通') continue;
    const row = db.prepare("SELECT * FROM places WHERE short_name=? OR display_name LIKE ? ORDER BY created_at DESC LIMIT 1")
      .get(item.title, item.title + '%');
    if (row && row.lat != null) stops.push({ title: item.title, time: item.time, lat: row.lat, lon: row.lon });
  }
  if (!stops.length) return;
  for (const dev of devices) {
    let nearest = null, nearestD = Infinity;
    for (const st of stops) {
      const d = haversineKm(dev.lat, dev.lon, st.lat, st.lon) * 1000;
      if (d < nearestD) { nearestD = d; nearest = st; }
    }
    if (!nearest) continue;
    // 到达：200 米内
    if (s.reminder_arrival && nearestD <= 200) {
      const exists = db.prepare('SELECT 1 FROM checkins WHERE trip_id=? AND day=? AND title=? AND source=?')
        .get(trip.id, dayIdx, nearest.title, 'location');
      if (!exists) {
        db.prepare('INSERT INTO checkins(trip_id, day, time, title, source, created_at) VALUES(?,?,?,?,?,?)')
          .run(trip.id, dayIdx, nearest.time || '', nearest.title, 'location', nowISO());
        const title = `已到达 · ${trip.destination}`;
        const body = `${dev.device_name} 已到达 ${nearest.title}`;
        let push = { channel: s.push_channel || 'bark', ok: false, error: '' };
        try { push = await pushViaChannel(s, title, body); } catch (e) { push.error = e.message; }
        db.prepare('INSERT INTO reminder_log(kind, trip_id, title, body, channel, status, created_at) VALUES(?,?,?,?,?,?,?)')
          .run('arrival', trip.id, nearest.title, body, push.channel, push.ok ? 'sent' : 'failed', nowISO());
        sent.push({ kind: 'arrival', tripId: trip.id, title: nearest.title, channel: push.channel, status: push.ok ? 'sent' : 'failed' });
      }
    }
    // 偏离：当前应到站点（时间在前后 1 小时内）距离超过 2km，每天每设备每行程只报一次
    if (s.reminder_deviation) {
      let current = null;
      for (const st of day.items || []) {
        if (!st.time) continue;
        const tMin = parseTimeHM(st.time);
        if (tMin != null && Math.abs(nowMin - tMin) <= 60) { current = st; break; }
      }
      if (current) {
        const row = db.prepare("SELECT * FROM places WHERE short_name=? OR display_name LIKE ? ORDER BY created_at DESC LIMIT 1")
          .get(current.title, current.title + '%');
        if (row && row.lat != null) {
          const d = haversineKm(dev.lat, dev.lon, row.lat, row.lon) * 1000;
          if (d > 2000) {
            const logged = db.prepare("SELECT 1 FROM reminder_log WHERE kind='deviation' AND trip_id=? AND title=? AND substr(created_at,1,10)=?")
              .get(trip.id, dev.device_name, today);
            if (!logged) {
              const title = `位置偏离 · ${trip.destination}`;
              const body = `${dev.device_name} 距当前站点 ${current.title} 约 ${Math.round(d / 100) / 10} 公里，可能走错路了`;
              let push = { channel: s.push_channel || 'bark', ok: false, error: '' };
              try { push = await pushViaChannel(s, title, body); } catch (e) { push.error = e.message; }
              db.prepare('INSERT INTO reminder_log(kind, trip_id, title, body, channel, status, created_at) VALUES(?,?,?,?,?,?,?)')
                .run('deviation', trip.id, dev.device_name, body, push.channel, push.ok ? 'sent' : 'failed', nowISO());
              sent.push({ kind: 'deviation', tripId: trip.id, title: dev.device_name, channel: push.channel, status: push.ok ? 'sent' : 'failed' });
            }
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------- 动作实现
// ----------------------------------------------------------------
function insertTrip(fields) {
  const now = nowISO();
  const cols = ['room_code', 'origin', 'destination', 'start_date', 'end_date', 'days', 'travelers',
    'budget_cny', 'budget_detail_json', 'must_visit', 'interests', 'notes', 'pace',
    'transport_out', 'transport_back', 'transport_local', 'transport_pref',
    'plan_json', 'weather_json', 'chat_json', 'status', 'opened_at', 'creator_name', 'created_at', 'updated_at'];
  const vals = [
    fields.room_code, fields.origin || '', fields.destination || '待定', fields.start_date || '',
    fields.end_date || '', fields.days || 0, fields.travelers || 0, fields.budget_cny || 0,
    fields.budget_detail_json || '{}', fields.must_visit || '', fields.interests || '',
    fields.notes || '', fields.pace || '适中', fields.transport_out || '', fields.transport_back || '',
    fields.transport_local || '', fields.transport_pref || '不限',
    fields.plan_json || null, fields.weather_json || null, fields.chat_json || '[]',
    fields.status || 'draft', fields.opened_at || null, fields.creator_name || '', now, now,
  ];
  const res = db.prepare(`INSERT INTO trips(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`).run(...vals);
  return db.prepare('SELECT * FROM trips WHERE id=?').get(res.lastInsertRowid);
}

const actions = {};

// ---- 行程 / 房间 ----
actions.createroom = async (body) => {
  const t = insertTrip({ destination: '待定', room_code: allocRoomCode(), creator_name: str(body && body.personName).trim() });
  addMember(t.id, t.creator_name);
  return { id: t.id, roomCode: t.room_code };
};

actions.createtrip = async (body) => {
  if (!str(body.destination).trim()) throw new Error('目的地必填');
  const f = deriveDays(tripFieldsFromBody(body));
  const t = insertTrip({ ...f, room_code: allocRoomCode(), creator_name: str(body.personName).trim() });
  addMember(t.id, t.creator_name);
  const picks = Array.isArray(body.picks) ? body.picks : [];
  for (const p of picks) {
    if (!p || !str(p.name).trim()) continue;
    db.prepare('INSERT INTO place_picks(trip_id, name, category, highlight, basis, source_platform, source_url, bucket, created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(t.id, str(p.name), str(p.category) || '景点', str(p.highlight), str(p.basis),
        str(p.sourcePlatform), str(p.sourceUrl), str(p.bucket) || 'pool', nowISO());
  }
  syncMustVisitPicks(t.id);
  return { id: t.id, roomCode: t.room_code };
};

actions.listtrips = async (body) => {
  // 1.1.9：只返回请求人是成员的行程；personName 为空时返回空列表，绝不返回全部
  const name = str(body && body.personName).trim();
  const rows = db.prepare('SELECT * FROM trips ORDER BY updated_at DESC, id DESC').all();
  const trips = rows.filter((t) => isMember(t, name)).map(tripOut);
  const cutoff = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 19) + '+08:00';
  const candidates = db.prepare(
    "SELECT id, room_code, creator_name FROM trips WHERE opened_at IS NULL AND created_at >= ? ORDER BY created_at DESC, id DESC"
  ).all(cutoff);
  const latest = candidates.find((t) => isMember(t, name));
  return {
    trips,
    latestUnopenedRoom: latest ? { id: latest.id, roomCode: latest.room_code } : null,
  };
};

// 详情页取行程本身：非成员抛 not_member（前端据此显示加入提示，不返回内容）
actions.gettrip = async (body) => {
  const trip = getTripOrThrow(body.id);
  requireMember(trip, body.personName);
  return { trip: tripOut(trip) };
};

actions.updatetrip = async (body) => {
  const trip = getTripOrThrow(body.id);
  requireMember(trip, body.personName);
  if (body.destination !== undefined && !str(body.destination).trim()) throw new Error('目的地必填');
  const f = deriveDays(tripFieldsFromBody(body));
  const keys = Object.keys(f);
  if (keys.length) {
    const set = keys.map((k) => `${k}=?`).join(', ');
    db.prepare(`UPDATE trips SET ${set}, updated_at=? WHERE id=?`).run(...keys.map((k) => f[k]), nowISO(), trip.id);
  }
  // 创建者名字只补一次（已有则不覆盖，避免他人改需求时改掉创建者）
  if (str(body.personName).trim()) {
    db.prepare(`UPDATE trips SET creator_name=? WHERE id=? AND (creator_name IS NULL OR creator_name='')`)
      .run(str(body.personName).trim(), trip.id);
  }
  syncMustVisitPicks(trip.id);
  const updated = db.prepare('SELECT * FROM trips WHERE id=?').get(trip.id);
  return { id: updated.id, roomCode: updated.room_code, trip: tripOut(updated) };
};

actions.deletetrip = async (body) => {
  const trip = getTripOrThrow(body.id);
  requireMember(trip, body.personName);
  for (const tbl of ['brief_submissions', 'brief_presence', 'place_picks', 'wishes', 'checkins', 'room_members']) {
    db.prepare(`DELETE FROM ${tbl} WHERE trip_id=?`).run(trip.id);
  }
  db.prepare('DELETE FROM trips WHERE id=?').run(trip.id);
  return { deleted: true };
};

actions.findtripbyroomcode = async (body) => {
  const code = str(body.code).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  if (!code) return { trip: null };
  const t = db.prepare('SELECT * FROM trips WHERE room_code=?').get(code);
  // 1.1.9：只返回存在性与 id/房间号，不返回行程内容（内容要加入后才能看）；加入走 joinroom
  return { trip: t ? { id: t.id, roomCode: t.room_code } : null };
};

// 加入房间：按房间号找到行程就记入 room_members，返回完整行程；找不到返回 {trip: null}
actions.joinroom = async (body) => {
  const code = str(body.code).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  const name = str(body.personName).trim();
  if (!code) return { trip: null };
  if (!name) throw new Error('请先填写名字');
  const t = db.prepare('SELECT * FROM trips WHERE room_code=?').get(code);
  if (!t) return { trip: null };
  addMember(t.id, name);
  return { trip: tripOut(t) };
};

// Docker 版内部接口（不在 space 39 个动作内）：打开详情页时标记已打开，首页房间号随之消失
actions.markopened = async (body) => {
  const trip = getTripOrThrow(body.id);
  requireMember(trip, body.personName);
  const now = nowISO();
  db.prepare('UPDATE trips SET opened_at=?, updated_at=? WHERE id=?').run(now, now, trip.id);
  return { id: trip.id, openedAt: now };
};

// ---- 设置 ----
actions.getsettings = async () => {
  const s = getSettings();
  return {
    baseUrl: s.base_url, model: s.model,
    hasApiKey: !!s.api_key, apiKeyMask: maskKey(s.api_key),
    barkServer: s.bark_server, hasBarkKey: !!s.bark_key, barkKeyMask: maskKey(s.bark_key),
    ntfyServer: s.ntfy_server, hasNtfyTopic: !!s.ntfy_topic, ntfyTopicMask: maskKey(s.ntfy_topic),
    onebotUrl: s.onebot_url, hasOnebotToken: !!s.onebot_token, onebotTokenMask: maskKey(s.onebot_token),
    qqGroupId: s.qq_group_id, pushChannel: s.push_channel,
    qweatherHost: s.qweather_host, hasQweatherKey: !!s.qweather_key, qweatherKeyMask: maskKey(s.qweather_key),
    palette: s.palette,
  };
};

actions.getupdateinfo = async () => {
  const st = readUpdateStatus();
  return {
    currentVersion: getAppVersion(),
    remoteVersion: st.remoteVersion || null,
    lastCheck: st.lastCheck || null,
    state: st.state || 'idle',
    message: st.message || '尚未检查更新',
  };
};
actions.checkupdate = async () => {
  try {
    fs.mkdirSync(PKG_VAR, { recursive: true });
    fs.writeFileSync(UPDATE_TRIGGER_FILE, String(Date.now()));
  } catch (e) {
    throw new Error('无法触发更新检查：' + e.message);
  }
  return { ok: true, message: '已触发检查，稍后刷新查看结果' };
};

actions.savesettings = async (body) => {
  if (!str(body.baseUrl).trim()) throw new Error('Base URL 必填');
  if (!str(body.model).trim()) throw new Error('模型名必填');
  const s = getSettings();
  const set = (col, val) => { db.prepare(`UPDATE settings SET ${col}=? WHERE id=1`).run(val); };
  set('base_url', str(body.baseUrl).trim());
  set('model', str(body.model).trim());
  // Key 字段：非空则替换，空则保留已存，clear* 为 true 则清空
  if (bool(body.clearKey)) set('api_key', '');
  else if (str(body.apiKey).trim()) set('api_key', str(body.apiKey).trim());
  if (bool(body.clearBarkKey)) set('bark_key', '');
  else if (str(body.barkKey).trim()) set('bark_key', str(body.barkKey).trim());
  if (body.barkServer !== undefined) set('bark_server', str(body.barkServer).trim() || 'https://api.day.app');
  if (bool(body.clearNtfyTopic)) set('ntfy_topic', '');
  else if (str(body.ntfyTopic).trim()) set('ntfy_topic', str(body.ntfyTopic).trim());
  if (body.ntfyServer !== undefined) set('ntfy_server', str(body.ntfyServer).trim() || 'https://ntfy.sh');
  if (bool(body.clearOnebotToken)) set('onebot_token', '');
  else if (str(body.onebotToken).trim()) set('onebot_token', str(body.onebotToken).trim());
  if (body.onebotUrl !== undefined) set('onebot_url', str(body.onebotUrl).trim());
  if (body.qqGroupId !== undefined) set('qq_group_id', str(body.qqGroupId).trim());
  if (body.pushChannel !== undefined && ['bark', 'ntfy', 'qq'].includes(str(body.pushChannel))) {
    set('push_channel', str(body.pushChannel));
  }
  if (bool(body.clearQweatherKey)) set('qweather_key', '');
  else if (str(body.qweatherKey).trim()) set('qweather_key', str(body.qweatherKey).trim());
  if (body.qweatherHost !== undefined) set('qweather_host', str(body.qweatherHost).trim());
  if (body.palette !== undefined) set('palette', str(body.palette));
  set('updated_at', nowISO());
  return { saved: true };
};

// ---- 成员汇总 ----
actions.submitbrief = async (body) => {
  const trip = getTripOrThrow(body.tripId);
  if (!str(body.personName).trim()) throw new Error('请填写提交人的名字');
  requireMember(trip, body.personName);
  if (!str(body.destination).trim()) throw new Error('目的地必填');
  const f = deriveDays(tripFieldsFromBody(body));
  const now = nowISO();
  // 1.1.10：创建者的需求就存在行程记录里。创建者经“我的需求”提交时直接改行程记录，
  // 不在 brief_submissions 里另建一条——否则创建者会在汇总里出现两次、提交计数多算一人。
  // 已有的重复提交行一并清掉（以本次提交为准）。
  const creatorName = (trip.creator_name || '').trim();
  if (creatorName && creatorName === str(body.personName).trim()) {
    const keys = Object.keys(f);
    if (keys.length) {
      const set = keys.map((k) => `${k}=?`).join(', ');
      db.prepare(`UPDATE trips SET ${set}, updated_at=? WHERE id=?`).run(...keys.map((k) => f[k]), now, trip.id);
    }
    db.prepare('DELETE FROM brief_submissions WHERE trip_id=? AND person_name=?').run(trip.id, str(body.personName).trim());
    db.prepare('DELETE FROM brief_presence WHERE trip_id=? AND person_name=?').run(trip.id, str(body.personName).trim());
    addMember(trip.id, str(body.personName).trim());
    const updated = db.prepare('SELECT * FROM trips WHERE id=?').get(trip.id);
    syncMustVisitPicks(trip.id);
    return { id: updated.id, submission: null, trip: tripOut(updated) };
  }
  const existing = db.prepare('SELECT id FROM brief_submissions WHERE trip_id=? AND person_name=?')
    .get(trip.id, str(body.personName).trim());
  const vals = [
    f.origin || '', f.destination, f.start_date || '', f.end_date || '', f.days || 0,
    f.travelers || 0, f.budget_cny || 0, f.budget_detail_json || '{}', f.must_visit || '',
    f.interests || '', f.notes || '', f.pace || '适中', f.transport_out || '',
    f.transport_back || '', f.transport_local || '', f.transport_pref || '不限',
  ];
  if (existing) {
    db.prepare(`UPDATE brief_submissions SET origin=?, destination=?, start_date=?, end_date=?, days=?,
      travelers=?, budget_cny=?, budget_detail_json=?, must_visit=?, interests=?, notes=?, pace=?,
      transport_out=?, transport_back=?, transport_local=?, transport_pref=?, updated_at=? WHERE id=?`)
      .run(...vals, now, existing.id);
    db.prepare('DELETE FROM brief_presence WHERE trip_id=? AND person_name=?').run(trip.id, str(body.personName).trim());
    addMember(trip.id, str(body.personName).trim());
    syncMustVisitPicks(trip.id);
    return { id: existing.id, submission: briefOut(db.prepare('SELECT * FROM brief_submissions WHERE id=?').get(existing.id)) };
  }
  const res = db.prepare(`INSERT INTO brief_submissions(trip_id, person_name, origin, destination, start_date,
    end_date, days, travelers, budget_cny, budget_detail_json, must_visit, interests, notes, pace,
    transport_out, transport_back, transport_local, transport_pref, created_at, updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(trip.id, str(body.personName).trim(), ...vals, now, now);
  db.prepare('DELETE FROM brief_presence WHERE trip_id=? AND person_name=?').run(trip.id, str(body.personName).trim());
  addMember(trip.id, str(body.personName).trim());
  syncMustVisitPicks(trip.id);
  return { id: res.lastInsertRowid, submission: briefOut(db.prepare('SELECT * FROM brief_submissions WHERE id=?').get(res.lastInsertRowid)) };
};

actions.listbriefsubmissions = async (body) => {
  const trip = getTripOrThrow(body.tripId);
  requireMember(trip, body.personName);
  const rows = db.prepare('SELECT * FROM brief_submissions WHERE trip_id=? ORDER BY created_at ASC').all(trip.id);
  return { submissions: rows.map(briefOut), editing: livePresenceNames(trip.id) };
};

actions.deletebriefsubmission = async (body) => {
  const row = db.prepare('SELECT * FROM brief_submissions WHERE id=?').get(num(body.id, 0));
  if (!row) throw new Error('该条提交不存在');
  requireMember(getTripOrThrow(row.trip_id), body.personName);
  db.prepare('DELETE FROM brief_submissions WHERE id=?').run(row.id);
  return { deleted: true };
};

// ---- 成员“正在填写”状态（1.1.7 presence）----
const PRESENCE_TTL_MS = 60000; // 60 秒无心跳视为不在填
function livePresenceNames(tripId) {
  const rows = db.prepare('SELECT person_name, updated_at FROM brief_presence WHERE trip_id=?').all(tripId);
  const cutoff = Date.now() - PRESENCE_TTL_MS;
  const live = [];
  for (const r of rows) {
    const t = Date.parse(r.updated_at);
    if (Number.isFinite(t) && t >= cutoff) live.push(r.person_name);
    else db.prepare('DELETE FROM brief_presence WHERE trip_id=? AND person_name=?').run(tripId, r.person_name);
  }
  return live;
}
actions.markbriefediting = async (body) => {
  const trip = getTripOrThrow(body.tripId);
  const name = str(body.personName).trim();
  if (!name) throw new Error('请填写名字');
  requireMember(trip, body.personName);
  db.prepare('INSERT OR REPLACE INTO brief_presence(trip_id, person_name, updated_at) VALUES(?,?,?)')
    .run(trip.id, name, nowISO());
  return { ok: true };
};
actions.clearbriefediting = async (body) => {
  const trip = getTripOrThrow(body.tripId);
  requireMember(trip, body.personName);
  const name = str(body.personName).trim();
  if (!name) return { ok: true };
  db.prepare('DELETE FROM brief_presence WHERE trip_id=? AND person_name=?').run(trip.id, name);
  return { ok: true };
};

// ---- 地点 ----
async function runPlaceSearch(destination, opts = {}) {
  const dest = str(destination).trim();
  if (!dest) throw new Error('目的地必填');
  const settings = getSettings();
  if (!settings.api_key) throw new Error(NO_KEY_ERROR);
  const origin = str(opts.origin || '');
  const exclude = Array.isArray(opts.exclude) ? opts.exclude : [];
  const deadline = Date.now() + 45000;
  const queries = [
    `${dest} 景点 推荐`,
    `${dest} 美食 餐厅 推荐 大众点评`,
    `${dest} 住宿 酒店 推荐`,
    `${dest} 购物 特产 推荐`,
    `${dest} 体验 玩法 攻略 小红书`,
  ];
  const evidencePromise = ddgSearchMany(queries, 15000);
  const evidence = await evidencePromise;
  const remaining = Math.max(5000, deadline - Date.now());
  const system = '你是旅行地点筛选助手。你只输出一个 JSON 对象，不要输出其他文字。';
  const user = [
    `目的地：${dest}`,
    origin ? `出发地：${origin}` : '',
    opts.days ? `天数：${opts.days}` : '',
    opts.travelers ? `人数：${opts.travelers}` : '',
    opts.interests ? `兴趣偏好：${opts.interests}` : '',
    opts.mustVisit ? `必去点：${opts.mustVisit}` : '',
    opts.pace ? `节奏：${opts.pace}` : '',
    exclude.length ? `排除以下地点（不要重复推荐）：${exclude.join('、')}` : '',
    '请从以下五类中各推荐 2-4 个真实地点，共 12-18 个：景点、美食、住宿、购物、体验。',
    '只推荐真实存在的地点，不要编造不存在的地点、评分或价格。',
    '每个地点给出一句话亮点；basis 写评分或价格依据（如“大众点评 4.7分·人均¥298”），没有可靠依据时写“综合攻略”，不要编造数字。',
    'sourcePlatform 只能是：大众点评、美团、高德地图、小红书、综合攻略、携程。',
    'sourceUrl 必须从下面给出的证据链接里选，没有对应链接时留空字符串，不要编造链接。',
    '证据链接：',
    ...(evidence.length ? evidence.map((u) => '- ' + u) : ['（本次搜索无结果，请按模型知识推荐，basis 与 sourcePlatform 都写“综合攻略”，sourceUrl 留空）']),
    '只输出一个 JSON 对象，格式：{"places":[{"name":"地点名","category":"景点|美食|住宿|购物|体验","highlight":"一句话亮点","basis":"依据","sourcePlatform":"平台","sourceUrl":"链接或空字符串"}]}',
  ].filter(Boolean).join('\n');
  const parsed = await callLLM(settings, [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ], { json: true, timeoutMs: remaining });
  let places = Array.isArray(parsed.places) ? parsed.places : [];
  const evidenceSet = new Set(evidence);
  places = places.filter((p) => p && str(p.name).trim()).map((p) => ({
    name: str(p.name).trim(),
    category: ['景点', '美食', '住宿', '购物', '体验'].includes(p.category) ? p.category : '景点',
    highlight: str(p.highlight || ''),
    basis: str(p.basis || '综合攻略'),
    sourcePlatform: str(p.sourcePlatform || '综合攻略'),
    sourceUrl: str(p.sourceUrl || ''),
  }));
  if (evidence.length) {
    // sourceUrl 必须命中本次搜索结果集合，否则丢弃该条
    places = places.filter((p) => {
      if (!p.sourceUrl) { p.basis = '综合攻略'; p.sourcePlatform = '综合攻略'; return true; }
      return evidenceSet.has(p.sourceUrl);
    });
  } else {
    for (const p of places) { p.basis = '综合攻略'; p.sourcePlatform = '综合攻略'; p.sourceUrl = ''; }
  }
  return places.slice(0, 18);
}

// 需求表单里填的“必去 / 途径点”（创建者 + 各成员提交）同步进地点清单的“必须去”桶：
// 只补没有的，不删不改——清单里移走/删掉的卡片由用户自己管，表单里删了名字也不会自动清卡片。
function syncMustVisitPicks(tripId) {
  const trip = getTripOrThrow(tripId);
  const names = [];
  const addNames = (text) => {
    for (const n of str(text).split(/[,，、；;\n]+/)) {
      const name = n.trim();
      if (name && !names.includes(name)) names.push(name);
    }
  };
  addNames(trip.must_visit);
  for (const b of db.prepare('SELECT must_visit FROM brief_submissions WHERE trip_id=?').all(tripId)) addNames(b.must_visit);
  let added = 0;
  for (const name of names) {
    const exists = db.prepare('SELECT 1 FROM place_picks WHERE trip_id=? AND name=?').get(tripId, name);
    if (exists) continue;
    db.prepare('INSERT INTO place_picks(trip_id, name, category, highlight, basis, source_platform, source_url, bucket, created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(tripId, name, '景点', '', '填在需求表单里的必去地点', '', '', 'must', nowISO());
    added++;
  }
  return added;
}

actions.suggestplaces = async (body) => {
  const trip = getTripOrThrow(body.tripId);
  requireMember(trip, body.personName);
  const replace = !!body.replace;
  // 先把表单里填的必去地点同步进“必须去”桶（再搜 AI 推荐时这些名字会被排除，不会重复进候选池）
  const mustAdded = syncMustVisitPicks(trip.id);
  // 表单里点推荐时，目的地/偏好以表单当前填的为准（还没保存的行程记录可能是旧的）
  const dest = str(body.destination).trim() || trip.destination;
  const places = await runPlaceSearch(dest, {
    origin: str(body.origin).trim() || trip.origin, days: trip.days, travelers: trip.travelers,
    interests: body.interests !== undefined ? str(body.interests) : trip.interests,
    mustVisit: body.mustVisit !== undefined ? str(body.mustVisit) : trip.must_visit,
    pace: body.pace !== undefined ? str(body.pace) : trip.pace,
    exclude: db.prepare('SELECT name FROM place_picks WHERE trip_id=?').all(trip.id).map((r) => r.name),
  });
  let replaced = 0;
  if (replace) {
    // 换一批：清掉当前还没挑的候选池（必须去 / 选去的不动）；刚清掉的也在排除列表里，不会原样推荐回来
    replaced = db.prepare("DELETE FROM place_picks WHERE trip_id=? AND bucket='pool'").run(trip.id).changes;
  }
  let added = 0;
  for (const p of places) {
    const exists = db.prepare('SELECT 1 FROM place_picks WHERE trip_id=? AND name=?').get(trip.id, p.name);
    if (exists) continue;
    db.prepare('INSERT INTO place_picks(trip_id, name, category, highlight, basis, source_platform, source_url, bucket, created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(trip.id, p.name, p.category, p.highlight, p.basis, p.sourcePlatform, p.sourceUrl, 'pool', nowISO());
    added++;
  }
  return { places, added, replaced, mustAdded };
};

// 还没建房间的新建表单：只搜不存，挑好的随表单保存时一起进地点清单
actions.searchplaces = async (body) => {
  const dest = str(body.destination).trim();
  if (!dest) throw new Error('先填目的地');
  const places = await runPlaceSearch(dest, {
    origin: str(body.origin), days: num(body.days, 0), travelers: num(body.travelers, 0),
    interests: str(body.interests), mustVisit: str(body.mustVisit), pace: str(body.pace) || '适中',
    exclude: Array.isArray(body.exclude) ? body.exclude.filter((x) => typeof x === 'string') : [],
  });
  return { places };
};

actions.listplacepicks = async (body) => {
  const trip = getTripOrThrow(body.tripId);
  requireMember(trip, body.personName);
  const rows = db.prepare('SELECT * FROM place_picks WHERE trip_id=? ORDER BY created_at ASC').all(trip.id);
  return { picks: rows.map(pickOut) };
};

actions.setplacebucket = async (body) => {
  const row = db.prepare('SELECT * FROM place_picks WHERE id=?').get(num(body.id, 0));
  if (!row) throw new Error('该地点不存在');
  requireMember(getTripOrThrow(row.trip_id), body.personName);
  const bucket = str(body.bucket);
  if (!['pool', 'must', 'consider'].includes(bucket)) throw new Error('bucket 只能是 pool / must / consider');
  db.prepare('UPDATE place_picks SET bucket=? WHERE id=?').run(bucket, row.id);
  return { pick: pickOut(db.prepare('SELECT * FROM place_picks WHERE id=?').get(row.id)) };
};

actions.addplacepick = async (body) => {
  const trip = getTripOrThrow(body.tripId);
  requireMember(trip, body.personName);
  if (!str(body.name).trim()) throw new Error('地点名必填');
  const res = db.prepare('INSERT INTO place_picks(trip_id, name, category, highlight, basis, source_platform, source_url, bucket, created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(trip.id, str(body.name).trim(), str(body.category) || '景点', str(body.highlight),
      str(body.basis), str(body.sourcePlatform), str(body.sourceUrl),
      ['pool', 'must', 'consider'].includes(str(body.bucket)) ? str(body.bucket) : 'pool', nowISO());
  return { pick: pickOut(db.prepare('SELECT * FROM place_picks WHERE id=?').get(res.lastInsertRowid)) };
};

actions.deleteplacepick = async (body) => {
  const row = db.prepare('SELECT * FROM place_picks WHERE id=?').get(num(body.id, 0));
  if (!row) throw new Error('该地点不存在');
  requireMember(getTripOrThrow(row.trip_id), body.personName);
  db.prepare('DELETE FROM place_picks WHERE id=?').run(row.id);
  return { deleted: true };
};

// ---- 规划 ----
const PLANNER_RULES = `你是一位旅行规划师。只输出一个 JSON 对象，不要输出其他文字。
硬性规则：
- 必须去的地点必须排入行程；选去的地点优先安排，排不下时在 tips 里说明取舍。
- 预算逐项对照上限排钱；未定项没有硬性上限，不要按 0 元处理；金额为纯数字（元）。
- 用户指定的交通方式是硬约束，不得擅自更换。
- 去程/返程交通条目挂 12306 或携程链接，打车条目挂滴滴入口 https://common.diditaxi.com.cn/general/webEntry。
- 每天行程按时间顺序排列；每条行程有 time（HH:MM）、title、detail、category（游览|交通|住宿|餐饮|门票|购物|其他）、cost（数字）。
- sourceUrl 只能使用下面给出的证据链接，没有对应链接时留空，不要编造链接。
- 打车价格只认滴滴证据；高铁车次/时刻/二等座价只认 12306 或携程证据；住宿价格认携程/美团/大众点评证据。
- 天气字段不要自己编造，服务端会用真实天气覆盖。
输出 JSON 结构：
{"summary":"行程总结长文","analysis":{"overview":"目的地判断","dayAllocation":"天数分配","budgetLogic":"预算拆分逻辑","transportComparison":"交通比较"},"days":[{"day":1,"title":"第 1 天 · 标题","weather":"","items":[{"time":"09:00","title":"地点","detail":"说明","category":"游览","cost":0,"sourcePlatform":"大众点评","basis":"来源：大众点评 4.7分","sourceUrl":""}]}],"transportLegs":[{"from":"出发地","to":"目的地","mode":"高铁","distance":"约 300 公里","duration":"约 2 小时","cost":184,"basis":"12306 二等座"}],"budget":{"transport":0,"lodging":0,"food":0,"tickets":0,"shopping":0,"other":0,"total":0},"tips":["..."],"conflicts":[{"point":"冲突：...","resolution":"折中：..."}],"coverage":[{"person":"名字","wish":"想...","how":"已安排..."}],"weatherNote":""}`;

function briefText(b) {
  const parts = [];
  parts.push(`姓名：${b.person_name}`);
  if (b.origin) parts.push(`出发地：${b.origin}`);
  parts.push(`目的地：${b.destination}`);
  if (b.start_date) parts.push(`出发：${b.start_date}`);
  if (b.end_date) parts.push(`返回：${b.end_date}`);
  if (b.days) parts.push(`天数：${b.days}`);
  if (b.travelers) parts.push(`人数：${b.travelers}`);
  if (b.budget_cny) parts.push(`总预算：${b.budget_cny} 元`);
  const bd = safeJson(b.budget_detail_json, null);
  if (bd) {
    const names = { transport: '交通', lodging: '住宿', food: '餐饮', tickets: '门票', shopping: '购物', other: '其他' };
    const items = [];
    for (const [k, n] of Object.entries(names)) {
      if (bd.undecided && bd.undecided[k]) items.push(`${n}：未定`);
      else if (bd[k]) items.push(`${n}：${bd[k]} 元`);
    }
    if (items.length) parts.push('预算明细：' + items.join('、'));
  }
  if (b.must_visit) parts.push(`必去：${b.must_visit}`);
  if (b.interests) parts.push(`兴趣：${b.interests}`);
  if (b.notes) parts.push(`备注：${b.notes}`);
  parts.push(`节奏：${b.pace || '适中'}`);
  if (b.transport_out) parts.push(`去程交通：${b.transport_out}`);
  if (b.transport_back) parts.push(`返程交通：${b.transport_back}`);
  if (b.transport_local) parts.push(`当地交通：${b.transport_local}`);
  if (b.transport_pref) parts.push(`交通偏好：${b.transport_pref}`);
  return parts.join('\n');
}

// 生成前的资料收集：天气和证据并行查，总共最多等 20 秒；
// 超时就用已拿到的数据继续生成，不卡住（提示词本身能处理空天气/空证据）。
// 注意：超时的那一路仍在后台跑完，和风查到了还会把 weather_json 写回库里，下次直接用缓存。
async function gatherPlanContext(trip) {
  let weather = { days: [], source: '', warning: '' };
  let evidence = [];
  const weatherP = computeWeather(trip, false).then((w) => { weather = w; }).catch(() => {});
  const evidenceP = ddgSearchMany([
    `${trip.destination} 旅游攻略`,
    `${trip.destination} 美食 餐厅 推荐`,
    `${trip.destination} 酒店 住宿 推荐`,
    `${trip.origin ? trip.origin + ' 到 ' + trip.destination + ' 高铁' : trip.destination + ' 高铁'}`,
    `${trip.destination} 交通 路线`,
  ], 15000).then((e) => { evidence = e; }).catch(() => {});
  const done = Promise.allSettled([weatherP, evidenceP]);
  const budget = new Promise((r) => setTimeout(r, 20000));
  await Promise.race([done, budget]);
  return { weather, evidence };
}

async function buildPlanPrompt(trip, extraInstruction) {
  const briefs = db.prepare('SELECT * FROM brief_submissions WHERE trip_id=? ORDER BY created_at ASC').all(trip.id);
  const picks = db.prepare('SELECT * FROM place_picks WHERE trip_id=? ORDER BY created_at ASC').all(trip.id);
  const must = picks.filter((p) => p.bucket === 'must');
  const consider = picks.filter((p) => p.bucket === 'consider');
  const { weather, evidence } = await gatherPlanContext(trip);
  const weatherLines = weather.days.map((d) =>
    `${d.date}：${d.text} ${d.low != null ? d.low : ''}~${d.high != null ? d.high : ''}°C${d.rain != null ? ' 降雨概率 ' + d.rain + '%' : ''}`).join('\n');
  const lines = [];
  lines.push('创建者需求：');
  lines.push(briefText(trip));
  if (briefs.length) {
    lines.push('\n同行成员需求：');
    for (const b of briefs) lines.push(briefText(b));
  }
  if (must.length) lines.push('\n必须去的地点：' + must.map((p) => p.name).join('、'));
  if (consider.length) lines.push('\n选去的地点（优先安排）：' + consider.map((p) => p.name).join('、'));
  lines.push('\n逐日真实天气（请写入 weatherNote，不要编造天气）：');
  lines.push(weatherLines || '（无天气数据）');
  lines.push('\n证据链接（sourceUrl 只能从中选）：');
  lines.push(...(evidence.length ? evidence.map((u) => '- ' + u) : ['（本次搜索无结果，sourceUrl 留空）']));
  if (extraInstruction) lines.push('\n本次调整要求：' + extraInstruction);
  return { prompt: lines.join('\n'), weather, evidence };
}

function normalizePlan(plan) {
  if (!plan || typeof plan !== 'object') throw new Error('模型返回的行程结构不正确');
  if (!Array.isArray(plan.days)) plan.days = [];
  for (const d of plan.days) {
    if (!Array.isArray(d.items)) d.items = [];
    for (const it of d.items) {
      if (it.cost == null || !Number.isFinite(Number(it.cost))) it.cost = 0;
      it.cost = Number(it.cost);
    }
  }
  if (!plan.budget || typeof plan.budget !== 'object') plan.budget = {};
  const b = plan.budget;
  for (const k of ['transport', 'lodging', 'food', 'tickets', 'shopping', 'other']) {
    if (!Number.isFinite(Number(b[k]))) b[k] = 0;
    b[k] = Number(b[k]);
  }
  if (!Number.isFinite(Number(b.total))) {
    b.total = ['transport', 'lodging', 'food', 'tickets', 'shopping', 'other'].reduce((s, k) => s + b[k], 0);
  }
  if (!Array.isArray(plan.tips)) plan.tips = [];
  if (!Array.isArray(plan.conflicts)) plan.conflicts = [];
  if (!Array.isArray(plan.coverage)) plan.coverage = [];
  if (!Array.isArray(plan.transportLegs)) plan.transportLegs = [];
  if (!plan.analysis || typeof plan.analysis !== 'object') plan.analysis = {};
  return plan;
}

function stampPlanWeather(plan, trip, weather) {
  if (!plan || !Array.isArray(plan.days)) return plan;
  const dates = tripDates(trip);
  const byDate = new Map((weather.days || []).map((d) => [d.date, d]));
  plan.days.forEach((day, i) => {
    const date = dates[i];
    const w = date ? byDate.get(date) : null;
    if (w) day.weather = `${w.text} ${w.low != null ? w.low : ''}~${w.high != null ? w.high : ''}°C`;
    if (date) day.date = date;
  });
  if (weather.days && weather.days.length) {
    plan.weatherNote = weather.days.map((d) =>
      `${d.date} ${d.text} ${d.low != null ? d.low : ''}~${d.high != null ? d.high : ''}°C`).join('；')
      + `（数据：${weather.source}）`;
  }
  return plan;
}

// ---- 生成 / 调整任务（后台跑，客户端轮询） ----
// 背景：生成行程要先查天气+搜证据、再等模型写完整份行程，慢的时候超过飞牛网关的
// 请求时限，网关直接回一个非 JSON 的 HTTP 500，前端只能报“服务器没有返回有效数据”。
// 所以生成/调整改成：接口立刻返回，后台继续跑，前端轮询 genstatus 等结果。
// 任务即使在网关断开后也会在服务端跑完并把行程写入库，进房间时能接着等它。
const genJobs = new Map(); // tripId -> { kind, state: 'running'|'done'|'failed', startedAt, error }
async function runGenerateJob(tripId, personName) {
  const job = genJobs.get(tripId);
  try {
    const trip = getTripOrThrow(tripId);
    requireMember(trip, personName);
    const settings = getSettings();
    if (!settings.api_key) throw new Error(NO_KEY_ERROR);
    const { prompt, weather } = await buildPlanPrompt(trip, '');
    const plan = await callLLM(settings, [
      { role: 'system', content: PLANNER_RULES },
      { role: 'user', content: prompt },
    ], { json: true, timeoutMs: 60000 });
    const normalized = stampPlanWeather(normalizePlan(plan), trip, weather);
    db.prepare('UPDATE trips SET plan_json=?, status=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(normalized), 'generated', nowISO(), tripId);
    if (job) job.state = 'done';
  } catch (e) {
    if (job) { job.state = 'failed'; job.error = e.message || '生成失败'; }
    console.error('[genjob]', tripId, e && e.message ? e.message : e);
  }
}
async function runAdjustJob(tripId, personName, instruction) {
  const job = genJobs.get(tripId);
  try {
    const trip = getTripOrThrow(tripId);
    requireMember(trip, personName);
    const settings = getSettings();
    if (!settings.api_key) throw new Error(NO_KEY_ERROR);
    const currentPlan = safeJson(trip.plan_json, null);
    if (!currentPlan) throw new Error('还没有生成行程，无法调整');
    const { prompt, weather } = await buildPlanPrompt(trip, str(instruction).trim());
    const plan = await callLLM(settings, [
      { role: 'system', content: PLANNER_RULES },
      { role: 'user', content: prompt + '\n\n当前行程（JSON）：\n' + JSON.stringify(currentPlan) },
    ], { json: true, timeoutMs: 60000 });
    const normalized = stampPlanWeather(normalizePlan(plan), trip, weather);
    const chat = safeJson(trip.chat_json, []);
    chat.push({ role: 'user', text: str(instruction).trim(), at: nowISO() });
    chat.push({ role: 'assistant', text: '已按你的要求调整行程。', at: nowISO() });
    db.prepare('UPDATE trips SET plan_json=?, chat_json=?, updated_at=? WHERE id=?')
      .run(JSON.stringify(normalized), JSON.stringify(chat), nowISO(), tripId);
    if (job) job.state = 'done';
  } catch (e) {
    if (job) { job.state = 'failed'; job.error = e.message || '调整失败'; }
    console.error('[genjob]', tripId, e && e.message ? e.message : e);
  }
}
function startGenJob(tripId, personName, kind, instruction) {
  const existing = genJobs.get(tripId);
  if (existing && existing.state === 'running') return existing;
  const job = { kind, state: 'running', startedAt: Date.now(), error: '' };
  genJobs.set(tripId, job);
  if (kind === 'adjust') runAdjustJob(tripId, personName, instruction);
  else runGenerateJob(tripId, personName);
  return job;
}

actions.generateplan = async (body) => {
  const trip = getTripOrThrow(body.id);
  requireMember(trip, body.personName);
  const settings = getSettings();
  if (!settings.api_key) throw new Error(NO_KEY_ERROR);
  startGenJob(trip.id, body.personName, 'generate');
  return { started: true, running: true };
};

actions.genstatus = async (body) => {
  const trip = getTripOrThrow(body.id);
  requireMember(trip, body.personName);
  const job = genJobs.get(trip.id);
  const plan = safeJson(trip.plan_json, null);
  const hasPlan = !!(plan && Array.isArray(plan.days) && plan.days.length);
  if (!job) return { running: false, error: '', hasPlan };
  if (job.state === 'running') return { running: true, error: '', hasPlan };
  if (job.state === 'failed') return { running: false, error: job.error || '生成失败', hasPlan };
  return { running: false, error: '', hasPlan };
};

actions.adjustplan = async (body) => {
  const trip = getTripOrThrow(body.id);
  requireMember(trip, body.personName);
  if (!str(body.instruction).trim()) throw new Error('请填写调整指令');
  const settings = getSettings();
  if (!settings.api_key) throw new Error(NO_KEY_ERROR);
  const currentPlan = safeJson(trip.plan_json, null);
  if (!currentPlan) throw new Error('还没有生成行程，无法调整');
  startGenJob(trip.id, body.personName, 'adjust', str(body.instruction).trim());
  return { started: true, running: true };
};

actions.saveplan = async (body) => {
  const trip = getTripOrThrow(body.id);
  requireMember(trip, body.personName);
  if (!body.plan || typeof body.plan !== 'object') throw new Error('行程内容必填');
  const plan = normalizePlan(body.plan);
  db.prepare('UPDATE trips SET plan_json=?, status=?, updated_at=? WHERE id=?')
    .run(JSON.stringify(plan), 'generated', nowISO(), trip.id);
  return { plan };
};

// ---- 天气 ----
actions.getweather = async (body) => {
  const trip = getTripOrThrow(body.id);
  requireMember(trip, body.personName);
  const weather = await computeWeather(trip, bool(body.force));
  return { days: weather.days, source: weather.source, warning: weather.warning, weather };
};

actions.testqweather = async () => {
  const s = getSettings();
  if (!s.qweather_host || !s.qweather_key) {
    throw new Error('请先在设置里填写和风天气 API Host 和 API Key，再测试');
  }
  const base = /^https?:\/\//.test(s.qweather_host) ? s.qweather_host.replace(/\/+$/, '') : 'https://' + s.qweather_host.replace(/\/+$/, '');
  const key = s.qweather_key;
  const steps = [];
  const step = async (name, url) => {
    const t0 = Date.now();
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
      const text = await res.text();
      let j = null;
      try { j = JSON.parse(text); } catch { /* 非 JSON */ }
      const ms = Date.now() - t0;
      const code = j && j.code ? String(j.code) : '';
      const ok = res.ok && code === '200';
      let verdict;
      if (ok) verdict = '通过';
      else if (res.status === 401 || code === '401') verdict = '失败：Key 无效或未授权';
      else if (res.status === 403 || code === '403') verdict = '失败：Host 与 Key 非同一项目';
      else if (res.status === 402 || code === '402') verdict = '失败：额度用完';
      else if (res.status === 429 || code === '429') verdict = '失败：请求超限';
      else verdict = `失败：${qweatherCodeText(code, res.status)}`;
      return { name, ok, status: res.status, code: code || String(res.status), ms, verdict };
    } catch (e) {
      return { name, ok: false, status: 0, code: '', ms: Date.now() - t0, verdict: '失败：' + (e.message || '网络错误') };
    }
  };
  // ① 城市查询
  const geoStep = await step('城市查询', `${base}/geo/v2/city/lookup?location=${encodeURIComponent('上海')}&key=${encodeURIComponent(key)}`);
  steps.push(geoStep);
  let locId = '101020100';
  if (geoStep.ok) {
    try {
      const res = await fetch(`${base}/geo/v2/city/lookup?location=${encodeURIComponent('上海')}&key=${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(15000) });
      const j = await res.json();
      if (j.location && j.location[0]) locId = j.location[0].id;
    } catch { /* 用默认 */ }
  }
  // ② 7 天预报
  steps.push(await step('7 天预报', `${base}/v7/weather/7d?location=${locId}&key=${encodeURIComponent(key)}`));
  // ③ 30 天预报
  steps.push(await step('30 天预报', `${base}/v7/weather/30d?location=${locId}&key=${encodeURIComponent(key)}`));
  return { steps };
};

// ---- 路线 ----
function simpleHash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// 每日路线：各站点并行定位、各段距离并行算，整体最多等 25 秒（超时返回已算出的部分，
// 不让网关截断；没算完的定位查询在后台继续跑，会把 places 缓存写暖，下次更快）
// 模型兜底定位：Nominatim 查不到的地点，一次问模型要大致经纬度（著名地点通常准到几百米）。
// 只接受数字坐标；有城市中心时要求在 100 公里内，否则视为编造而丢弃。
// 模型给的坐标只进路线缓存，不写 places 表（避免近似值污染正经定位缓存）。
async function geocodeViaLLM(settings, city, titles, center) {
  const out = new Map();
  if (!settings || !settings.api_key || !titles.length) return out;
  try {
    const res = await callLLM(settings, [
      { role: 'system', content: '你是一个地理助手，只输出 JSON，不要输出其他文字。' },
      { role: 'user', content: `给出以下地点在${city || ''}的大致经纬度。只输出一个 JSON 对象，格式：{"results":[{"title":"地点名","lat":31.23,"lon":121.48}]}。某个地点如果不确定精确位置，就给它所在区域（区/商圈/街道）的大致中心坐标；实在连区域都不知道的再省略。\n地点：\n${titles.map((t) => '- ' + t).join('\n')}` },
    ], { json: true, timeoutMs: 20000 });
    for (const r of (res && res.results) || []) {
      if (!r || typeof r.lat !== 'number' || typeof r.lon !== 'number') continue;
      if (!Number.isFinite(r.lat) || !Number.isFinite(r.lon)) continue;
      if (r.lat < -90 || r.lat > 90 || r.lon < -180 || r.lon > 180) continue;
      if (center && haversineKm(r.lat, r.lon, center.lat, center.lon) > 100) continue;
      out.set(r.title, { lat: r.lat, lon: r.lon });
    }
  } catch (e) {
    console.error('[geocode llm]', e && e.message ? e.message : e);
  }
  return out;
}

async function computeLeg(a, b, items, stopItems, i, trip) {
  const straight = haversineKm(a.lat, a.lon, b.lat, b.lon);
  let dist = straight, straightFlag = true;
  try {
    const d = await osrmDistanceKm(a, b);
    if (d <= straight * 2) { dist = d; straightFlag = false; }
  } catch { /* 回退直线 */ }
  let mode = modeForDistance(dist, trip);
  const idxA = items.indexOf(stopItems[i]);
  const idxB = items.indexOf(stopItems[i + 1]);
  if (idxA !== -1 && idxB !== -1 && idxB > idxA) {
    for (let k = idxA + 1; k < idxB; k++) {
      if (items[k] && items[k].category === '交通') {
        const m = extractMode((items[k].title || '') + ' ' + (items[k].detail || ''));
        if (m) { mode = m; break; }
      }
    }
  }
  return {
    from: a.title, to: b.title, distanceKm: round1(dist),
    straight: straightFlag, mode, minutes: minutesFor(dist, mode),
  };
}

// 每日路线：①探针确认 Nominatim 通不通，不通整轮跳过、直接走模型兜底
// ②各站并行定位（Nominatim）③查不到的站一次问模型补坐标 ④各段距离并行算。
// 整体最多等 30 秒（超时返回已算出的部分，不让网关截断）。
async function computeRoute(trip, plan, settings, budgetMs = 30000) {
  const planDays = plan.days || [];
  const days = new Array(planDays.length).fill(null);
  const toOut = () => ({ days: days.filter(Boolean).map((d) => ({ day: d.day, stops: d.stops, legs: d.legs || [] })) });
  const run = (async () => {
    const netOk = await nominatimReachable();
    const center = netOk ? await geocodeCity(trip.destination, netOk).catch(() => null) : null;
    // ① 各站并行定位（Nominatim 不通时只读缓存、不发网络请求）
    await Promise.allSettled(planDays.map(async (day, di) => {
      const items = Array.isArray(day.items) ? day.items : [];
      const stopItems = items.filter((it) => it.category !== '交通');
      const stops = await Promise.all(stopItems.map(async (it) => {
        const g = await geocodePlace(it.title, trip.destination, center, netOk).catch(() => null);
        return {
          title: it.title,
          shortName: g ? (g.short_name || shortNameOf(it.title)) : shortNameOf(it.title),
          lat: g ? g.lat : null, lon: g ? g.lon : null,
        };
      }));
      days[di] = { day: day.day, items, stopItems, stops, legs: [] };
    }));
    // ② 模型兜底：Nominatim 查不到的站一次问模型补坐标
    const missing = [];
    for (const d of days) {
      if (!d) continue;
      for (const s of d.stops) if (s.lat == null && !missing.includes(s.title)) missing.push(s.title);
    }
    if (missing.length && settings && settings.api_key) {
      const byTitle = await geocodeViaLLM(settings, trip.destination, missing, center);
      for (const d of days) {
        if (!d) continue;
        for (const s of d.stops) {
          if (s.lat == null && byTitle.has(s.title)) {
            const c = byTitle.get(s.title);
            s.lat = c.lat; s.lon = c.lon;
          }
        }
      }
    }
    // ③ 各段距离并行算（每天内部 Promise.all 保序）
    await Promise.all(days.map(async (d) => {
      if (!d) return;
      const { items, stopItems, stops } = d;
      const legJobs = [];
      for (let i = 0; i < stops.length - 1; i++) {
        const a = stops[i], b = stops[i + 1];
        if (a.lat == null || b.lat == null) { legJobs.push(Promise.resolve(null)); continue; }
        legJobs.push(computeLeg(a, b, items, stopItems, i, trip).catch(() => null));
      }
      d.legs = (await Promise.all(legJobs)).filter(Boolean);
    }));
    return toOut();
  })();
  const timeout = new Promise((r) => setTimeout(() => r({ ...toOut(), partial: true }), budgetMs));
  return Promise.race([run, timeout]);
}

actions.getdayroute = async (body) => {
  const trip = getTripOrThrow(body.id);
  requireMember(trip, body.personName);
  const plan = safeJson(trip.plan_json, null);
  if (!plan || !Array.isArray(plan.days) || !plan.days.length) throw new Error('还没有生成行程');
  const planHash = simpleHash(JSON.stringify(plan.days || []));
  const cached = db.prepare('SELECT * FROM route_cache WHERE trip_id=? AND plan_hash=?').get(trip.id, planHash);
  if (cached) {
    const ageMin = (Date.now() - new Date(cached.updated_at).getTime()) / 60000;
    if (Number(cached.complete) === 1 || ageMin < 5) return JSON.parse(cached.route_json);
  }
  const route = await computeRoute(trip, plan, getSettings(), 30000);
  const allStops = (route.days || []).flatMap((d) => d.stops || []);
  const complete = allStops.length > 0 && allStops.every((s) => s.lat != null && s.lon != null)
    && (route.days || []).length === (plan.days || []).length && !route.partial;
  db.prepare(`INSERT INTO route_cache(trip_id, plan_hash, route_json, complete, updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(trip_id, plan_hash) DO UPDATE SET route_json=excluded.route_json, complete=excluded.complete, updated_at=excluded.updated_at`)
    .run(trip.id, planHash, JSON.stringify(route), complete ? 1 : 0, nowISO());
  return route;
};

function extractMode(text) {
  const t = String(text || '');
  if (/步行/.test(t)) return '步行';
  if (/地铁/.test(t)) return '地铁';
  if (/公交/.test(t)) return '公交';
  if (/打车|出租|滴滴/.test(t)) return '打车';
  if (/高铁/.test(t)) return '高铁';
  if (/火车/.test(t)) return '火车';
  if (/飞机|航班/.test(t)) return '飞机';
  if (/骑行|单车/.test(t)) return '骑行';
  if (/自驾|租车|包车/.test(t)) return '自驾';
  return null;
}

function modeForDistance(distKm, trip) {
  const local = str(trip.transport_local || '');
  if (distKm <= 1.2) return local.includes('步行') || !local ? '步行' : '步行';
  if (distKm <= 6) {
    if (local.includes('地铁')) return '地铁';
    if (local.includes('公交')) return '公交';
    return '地铁/公交';
  }
  if (distKm <= 25) {
    if (local.includes('打车')) return '打车';
    return '打车';
  }
  return '高铁/火车';
}

function minutesFor(distKm, mode) {
  const speed = mode === '步行' ? 5 : mode === '骑行' ? 15
    : (mode === '地铁' || mode === '公交' || mode === '地铁/公交') ? 25
    : (mode === '高铁' || mode === '火车') ? 120
    : mode === '飞机' ? 600 : 30;
  return Math.max(1, Math.round(distKm / speed * 60));
}

actions.resolveplace = async (body) => {
  const q = str(body.query).trim();
  if (!q) throw new Error('地点必填');
  const cached = db.prepare('SELECT * FROM places WHERE query=?').get(q);
  if (cached && cached.lat != null) return { lat: cached.lat, lon: cached.lon, displayName: cached.display_name };
  let res = [];
  try { res = await nominatimSearch(q, 1); } catch { res = []; }
  if (!res.length) {
    cachePlace(q, null, '');
    return { lat: null, lon: null };
  }
  cachePlace(q, res[0], '');
  return { lat: res[0].lat, lon: res[0].lon, displayName: res[0].display_name };
};

// ---- 设置 / 测试 ----
actions.testmodelconnection = async () => {
  const settings = getSettings();
  if (!settings.api_key) throw new Error(NO_KEY_ERROR);
  const reply = await callLLM(settings, [
    { role: 'user', content: '你好，请只回复“连接正常”。' },
  ], { timeoutMs: 30000 });
  return { connected: true, reply: String(reply).trim() };
};

actions.testpush = async () => {
  const settings = getSettings();
  const r = await pushViaChannel(settings, '旅行规划测试推送', '推送通道正常');
  if (!r.ok) throw new Error(r.error || '推送失败');
  return { sent: true, channel: r.channel };
};

// ---- 提醒 / 位置 / 打卡 ----
actions.getremindersettings = async () => {
  const s = getSettings();
  return {
    master: !!s.reminder_master, departure: !!s.reminder_departure,
    transport: !!s.reminder_transport, hotel: !!s.reminder_hotel,
    meals: !!s.reminder_meals, meetup: !!s.reminder_meetup,
    arrival: !!s.reminder_arrival, deviation: !!s.reminder_deviation,
  };
};

actions.saveremindersettings = async (body) => {
  const keys = ['master', 'departure', 'transport', 'hotel', 'meals', 'meetup', 'arrival', 'deviation'];
  for (const k of keys) {
    if (typeof body[k] !== 'boolean') throw new Error(`提醒开关 ${k} 必须是 boolean`);
  }
  const set = (col, val) => { db.prepare(`UPDATE settings SET ${col}=? WHERE id=1`).run(val ? 1 : 0); };
  set('reminder_master', body.master);
  set('reminder_departure', body.departure);
  set('reminder_transport', body.transport);
  set('reminder_hotel', body.hotel);
  set('reminder_meals', body.meals);
  set('reminder_meetup', body.meetup);
  set('reminder_arrival', body.arrival);
  set('reminder_deviation', body.deviation);
  db.prepare('UPDATE settings SET updated_at=? WHERE id=1').run(nowISO());
  return { saved: true };
};

actions.runreminderchecks = async () => {
  return runReminderChecks();
};

actions.reportlocation = async (body) => {
  const lat = Number(body.lat);
  const lon = Number(body.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error('lat、lon 必填且须为数字');
  // 兼容 OwnTracks 载荷：_type/tst/tid/acc
  const deviceName = str(body.deviceName || body.device_name || body.tid || 'unknown').trim() || 'unknown';
  const accuracy = body.accuracy != null ? Number(body.accuracy) : (body.acc != null ? Number(body.acc) : null);
  let at = str(body.at || '');
  if (!at && body.tst != null) {
    const ms = Number(body.tst) * (Number(body.tst) > 1e12 ? 1 : 1000);
    if (Number.isFinite(ms)) at = new Date(ms).toISOString();
  }
  if (!at) at = nowISO();
  const now = nowISO();
  db.prepare(`INSERT INTO locations(device_name, lat, lon, accuracy, at, updated_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(device_name) DO UPDATE SET lat=excluded.lat, lon=excluded.lon,
    accuracy=excluded.accuracy, at=excluded.at, updated_at=excluded.updated_at`)
    .run(deviceName, lat, lon, accuracy, at, now);
  db.prepare('INSERT INTO location_trail(device_name, lat, lon, at, created_at) VALUES(?,?,?,?,?)')
    .run(deviceName, lat, lon, at, now);
  // 每设备最多保留 200 条
  db.prepare(`DELETE FROM location_trail WHERE device_name=? AND id NOT IN
    (SELECT id FROM location_trail WHERE device_name=? ORDER BY id DESC LIMIT 200)`)
    .run(deviceName, deviceName);
  return { ok: true, device: deviceName };
};

actions.getlocationstatus = async () => {
  const devices = db.prepare('SELECT * FROM locations ORDER BY updated_at DESC').all();
  const out = devices.map((d) => ({
    deviceName: d.device_name, lat: d.lat, lon: d.lon, accuracy: d.accuracy,
    at: d.at, updatedAt: d.updated_at,
    trailCount: db.prepare('SELECT COUNT(*) AS c FROM location_trail WHERE device_name=?').get(d.device_name).c,
  }));
  return { devices: out };
};

actions.checkin = async (body) => {
  const trip = getTripOrThrow(body.tripId);
  requireMember(trip, body.personName);
  if (body.day == null || !str(body.time) || !str(body.title).trim()) throw new Error('tripId、day、time、title 必填');
  const now = nowISO();
  const res = db.prepare('INSERT INTO checkins(trip_id, day, time, title, source, created_at) VALUES(?,?,?,?,?,?)')
    .run(trip.id, num(body.day), str(body.time), str(body.title).trim(), str(body.source) || 'manual', now);
  const checkin = checkinOut(db.prepare('SELECT * FROM checkins WHERE id=?').get(res.lastInsertRowid));
  // 推送下一站提醒
  try {
    const s = getSettings();
    const plan = safeJson(trip.plan_json, null);
    if (plan && Array.isArray(plan.days) && s.reminder_master) {
      const day = plan.days.find((d) => d.day === num(body.day));
      if (day && Array.isArray(day.items)) {
        const tMin = parseTimeHM(body.time);
        const next = day.items.filter((it) => it.time && parseTimeHM(it.time) != null && parseTimeHM(it.time) > tMin)
          .sort((a, b) => parseTimeHM(a.time) - parseTimeHM(b.time))[0];
        if (next) {
          await pushViaChannel(s, `下一站 · ${trip.destination}`, `${next.time} ${next.title}`);
        }
      }
    }
  } catch { /* 推送失败不影响打卡 */ }
  return { checkin };
};

actions.uncheckin = async (body) => {
  const trip = getTripOrThrow(body.tripId);
  requireMember(trip, body.personName);
  if (body.day == null || !str(body.time) || !str(body.title).trim()) throw new Error('tripId、day、time、title 必填');
  const row = db.prepare('SELECT * FROM checkins WHERE trip_id=? AND day=? AND time=? AND title=?')
    .get(trip.id, num(body.day), str(body.time), str(body.title).trim());
  if (!row) throw new Error('没有找到这条打卡记录');
  db.prepare('DELETE FROM checkins WHERE id=?').run(row.id);
  return { deleted: true };
};

actions.listcheckins = async (body) => {
  const trip = getTripOrThrow(body.tripId);
  requireMember(trip, body.personName);
  const rows = db.prepare('SELECT * FROM checkins WHERE trip_id=? ORDER BY created_at ASC').all(trip.id);
  return { checkins: rows.map(checkinOut) };
};

actions.sendbarknow = async (body) => {
  if (!str(body.title).trim() || !str(body.body).trim()) throw new Error('title、body 必填');
  const s = getSettings();
  if (!s.bark_key) return { configured: false, attempted: false };
  const r = await barkPush(s, str(body.title), str(body.body));
  return { configured: true, attempted: true, ok: r.ok, error: r.error || '' };
};

// ---------------------------------------------------------------- HTTP 服务
// ----------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

function placeholderHtml() {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>旅行规划</title></head><body style="font-family:sans-serif;max-width:640px;margin:40px auto;padding:0 16px;color:#181A1F"><h1>旅行规划</h1><p>前端尚未部署，后端 API 已就绪。</p><p>健康检查：<a href="api/health">api/health</a></p></body></html>`;
}

function serveStatic(res, pathname) {
  // 1.1.7：静态文件加 Cache-Control: no-cache，浏览器每次重新验证，
  // 自更新换了 app.js/style.css 后刷新即拿到新内容，不再显示旧界面
  let rel;
  if (pathname === '/' || pathname === '/index.html') rel = 'index.html';
  else if (pathname.startsWith('/public/')) rel = pathname.slice('/public/'.length);
  // 前端入口引用的相对资源（index.html 内 src="app.js" / href="style.css"）：
  // 1.0.0 只放行 /、/index.html、/public/*，导致 /app.js、/style.css 404，
  // 页面只剩标题、内容空白；1.1.0 起补上这两个根级静态文件
  else if (pathname === '/app.js' || pathname === '/style.css') rel = pathname.slice(1);
  else { sendJson(res, 404, { ok: false, error: 'Not found' }); return; }
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== PUBLIC_DIR) {
    sendJson(res, 404, { ok: false, error: 'Not found' });
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      if (rel === 'index.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(placeholderHtml());
        return;
      }
      sendJson(res, 404, { ok: false, error: '文件不存在' });
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 10 * 1024 * 1024) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf-8').trim();
      if (!text) { resolve({}); return; }
      try { resolve(JSON.parse(text)); }
      catch { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname.startsWith('/public/') || pathname === '/app.js' || pathname === '/style.css')) {
      serveStatic(res, pathname);
      return;
    }
    if (req.method === 'POST' && pathname.startsWith('/api/')) {
      const action = decodeURIComponent(pathname.slice('/api/'.length));
      let body;
      try { body = await readJsonBody(req); }
      catch (e) { sendJson(res, 200, { ok: false, error: e.message }); return; }
      const fn = actions[action];
      if (!fn) { sendJson(res, 200, { ok: false, error: '未知接口：' + action }); return; }
      try {
        const data = await fn(body || {});
        sendJson(res, 200, { ok: true, ...(data || {}) });
      } catch (e) {
        sendJson(res, 200, { ok: false, error: e.message || '操作失败' });
      }
      return;
    }
    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (e) {
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: e.message || '服务器错误' });
  }
});

server.listen(PORT, () => {
  console.log(`travel-planner backend listening on :${PORT} (DATA_DIR=${DATA_DIR})`);
});

// 提醒引擎：进程内每 10 分钟跑一轮；启动 30 秒后先跑一次（失败只记日志）
setInterval(() => {
  runReminderChecks().catch((e) => console.error('[reminder]', e.message));
}, 10 * 60 * 1000);
setTimeout(() => {
  runReminderChecks().catch((e) => console.error('[reminder]', e.message));
}, 30000);

process.on('unhandledRejection', (e) => console.error('[unhandled]', e && e.message ? e.message : e));
