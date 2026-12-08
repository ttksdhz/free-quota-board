/* 旅行规划 Docker 版 — 前端单页应用
   API: POST /api/<动作名>，JSON {"ok":true,...} / {"ok":false,"error":"..."}
   不含任何真实 Key；Key 只经设置页保存到服务端。 */
'use strict';

/* ---------- 工具 ---------- */
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
const esc = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const enc = (v) => encodeURIComponent(String(v == null ? '' : v));

async function api(action, body) {
  const res = await fetch('api/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* 非 JSON */ }
  if (!data) throw new Error('服务器没有返回有效数据（HTTP ' + res.status + '）');
  if (!data.ok) throw new Error(data.error || '请求失败');
  return data;
}
function toast(msg) {
  const root = $('#toast-root');
  const el = document.createElement('div');
  el.className = 'toast'; el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}
async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg || '已复制');
    return true;
  } catch (e) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove();
      toast(okMsg || '已复制');
      return true;
    } catch (e2) { toast('复制失败'); return false; }
  }
}
function fmtDate(d) {
  if (!d) return '';
  const s = String(d).slice(0, 10);
  return s.replace(/-/g, '/');
}
function daysBetween(a, b) {
  if (!a || !b) return 0;
  const d1 = new Date(a + 'T00:00:00'), d2 = new Date(b + 'T00:00:00');
  const n = Math.round((d2 - d1) / 86400000) + 1;
  return n > 0 ? n : 0;
}
function money(n) {
  n = Number(n) || 0;
  return '¥' + n.toLocaleString('zh-CN');
}

/* ---------- 字段归一化（兼容 camelCase / snake_case） ---------- */
function pick(o, ...keys) {
  if (!o) return undefined;
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
}
function parseJson(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch (e) { return fallback; }
}
function normTrip(t) {
  if (!t) return null;
  return {
    id: t.id,
    roomCode: pick(t, 'roomCode', 'room_code') || '',
    origin: t.origin || '',
    destination: pick(t, 'destination') || '待定',
    startDate: pick(t, 'startDate', 'start_date') || '',
    endDate: pick(t, 'endDate', 'end_date') || '',
    days: Number(pick(t, 'days') || 0),
    travelers: Number(pick(t, 'travelers') || 0),
    budgetCny: Number(pick(t, 'budgetCny', 'budget_cny') || 0),
    budgetDetail: parseJson(pick(t, 'budgetDetail', 'budget_detail_json'), {}),
    mustVisit: pick(t, 'mustVisit', 'must_visit') || '',
    interests: t.interests || '',
    notes: t.notes || '',
    pace: t.pace || '适中',
    transportOut: pick(t, 'transportOut', 'transport_out') || '',
    transportBack: pick(t, 'transportBack', 'transport_back') || '',
    transportLocal: parseJson(pick(t, 'transportLocal', 'transport_local'), []) || [],
    transportPref: pick(t, 'transportPref', 'transport_pref') || '',
    plan: parseJson(pick(t, 'plan', 'plan_json'), null),
    chat: parseJson(pick(t, 'chat', 'chat_json'), []) || [],
    status: t.status || 'draft',
    openedAt: pick(t, 'openedAt', 'opened_at') || '',
    creatorName: pick(t, 'creatorName', 'creator_name') || '',
    createdAt: pick(t, 'createdAt', 'created_at') || '',
    updatedAt: pick(t, 'updatedAt', 'updated_at') || '',
  };
}
function normPick(p) {
  return {
    id: p.id, tripId: pick(p, 'tripId', 'trip_id'),
    name: p.name || '', category: p.category || '景点',
    highlight: p.highlight || '', basis: p.basis || '',
    sourcePlatform: pick(p, 'sourcePlatform', 'source_platform') || '',
    sourceUrl: pick(p, 'sourceUrl', 'source_url') || '',
    bucket: p.bucket || 'pool',
  };
}
function normBrief(b) {
  const t = normTrip(b) || {};
  return Object.assign(t, {
    id: b.id, tripId: pick(b, 'tripId', 'trip_id'),
    personName: pick(b, 'personName', 'person_name') || '',
  });
}
function normWish(w) {
  return {
    id: w.id, tripId: pick(w, 'tripId', 'trip_id'),
    personName: pick(w, 'personName', 'person_name') || '',
    wantPlaces: pick(w, 'wantPlaces', 'want_places') || '',
    mustPlay: pick(w, 'mustPlay', 'must_play') || '',
    budgetCap: pick(w, 'budgetCap', 'budget_cap'),
    pace: w.pace || '', diet: w.diet || '',
    transportOk: pick(w, 'transportOk', 'transport_ok') || '',
    timeLimits: pick(w, 'timeLimits', 'time_limits') || '',
    notes: w.notes || '',
    createdAt: pick(w, 'createdAt', 'created_at') || '',
  };
}

/* ---------- 状态 ---------- */
const state = {
  view: 'home',
  trips: [],
  latestUnopenedRoom: null,
  tripsError: false,
  tripsLoading: true,
  showNewForm: false,
  formDismissed: false,   // 用户点“收起”显式收起后，空行程也不再强制展开表单
  joinOpen: false,
  roomJustCreated: null,      // {id, roomCode} 本次点按创建的房间
  justJoined: false,          // 1.1.9：恢复 1.1.7——刚加入房间时自动展开“我的需求”表单
  _autoBriefFor: null,        // 1.1.9：恢复 1.1.7——目的地待定时自动展开“调整需求”表单的房间 id
  trip: null,                 // 当前详情行程
  briefs: [],
  editingNames: [],           // 正在填需求的人名（presence，60 秒过期）
  picks: [],
  wishes: [],
  weather: null,
  route: null,
  checkins: [],
  settings: null,
  reminders: null,
  briefEditing: false,
  wishEditingId: null,
  wishFormOpen: false,       // 同行者想法表单是否展开
  editPlan: false,
  generating: false,
  genStep: 0,
  pollTimer: null,
  presenceTimer: null,        // “正在填写”心跳定时器（20 秒一次）
  formPicks: [],              // 表单内 AI 推荐地点分桶结果
  formRemovedPickIds: [],
  previewLoading: false,
  previewTimer: null,
  myName: localStorage.getItem('tp_my_name') || '',
  rememberMe: localStorage.getItem('tp_remember_me') === '1', // “记住我”：勾过则下次打开不再弹框
};
const GEN_STEPS = [
  '① 读取需求与想法',
  '② 查天气预报',
  '③ 查大众点评 / 美团 / 携程餐厅酒店评分价格',
  '④ 看小红书攻略避坑',
  '⑤ 查 12306 高铁车次、滴滴打车费用并按高德路线核对距离',
  '⑥ 综合预算排出逐日行程',
];

/* ---------- 路由 ---------- */
function go(hash) { location.hash = hash; }
function parseHash() {
  const h = (location.hash || '').replace(/^#/, '');
  if (h.startsWith('/trip/')) return { view: 'detail', id: Number(h.slice(6).split('?')[0]) };
  if (h === '/settings') return { view: 'settings' };
  return { view: 'home' };
}
window.addEventListener('hashchange', () => { render(); });

async function render() {
  stopPoll();
  const r = parseHash();
  state.view = r.view;
  const app = $('#app');
  if (r.view === 'home') { await renderHome(app); }
  else if (r.view === 'detail') { await renderDetail(app, r.id); }
  else if (r.view === 'settings') { await renderSettings(app); }
  window.scrollTo(0, 0);
}
function stopPoll() {
  if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  stopPresenceHeartbeat();
}

/* ---------- 成员“正在填写”状态（1.1.7 presence） ---------- */
function startPresenceHeartbeat() {
  stopPresenceHeartbeat();
  const mark = async () => {
    if (!state.trip || !state.myName) return;
    try { await api('markbriefediting', { tripId: state.trip.id, personName: state.myName }); } catch (e) { /* 下次心跳再试 */ }
  };
  mark();
  state.presenceTimer = setInterval(mark, 20000);
}
function stopPresenceHeartbeat() {
  if (state.presenceTimer) { clearInterval(state.presenceTimer); state.presenceTimer = null; }
}
async function clearPresence() {
  stopPresenceHeartbeat();
  if (!state.trip || !state.myName) return;
  try { await api('clearbriefediting', { tripId: state.trip.id, personName: state.myName }); } catch (e) { /* 尽力而为 */ }
}

/* ---------- 主题 ---------- */
function applyPalette(p) {
  document.documentElement.setAttribute('data-palette', p || 'RL-01');
}
(function initPalette() {
  const saved = localStorage.getItem('tp_palette');
  applyPalette(saved || 'RL-01');
})();

/* ---------- 首页 ---------- */
async function loadTrips() {
  state.tripsLoading = true; state.tripsError = false;
  try {
    const data = await api('listtrips', { personName: state.myName });
    const raw = data.trips || data.list || [];
    state.trips = raw.map(normTrip);
    const lur = data.latestUnopenedRoom || data.latest_unopened_room || null;
    state.latestUnopenedRoom = lur ? {
      id: lur.id, roomCode: pick(lur, 'roomCode', 'room_code') || '',
    } : null;
  } catch (e) {
    state.tripsError = true; state.trips = [];
  }
  state.tripsLoading = false;
}

function tripStatusBadge(t) {
  const done = !!(t.plan && t.plan.days && t.plan.days.length);
  return done
    ? '<span class="badge done">已生成行程</span>'
    : '<span class="badge draft">待生成</span>';
}
function tripSummaryLine(t) {
  const parts = [];
  if (t.startDate) parts.push(fmtDate(t.startDate) + (t.endDate ? ' – ' + fmtDate(t.endDate) : ''));
  if (t.days) parts.push(t.days + ' 天');
  if (t.travelers) parts.push(t.travelers + ' 人');
  if (t.budgetCny) parts.push('预算 ' + money(t.budgetCny));
  return parts.join(' · ');
}

function joinCardRoomHtml(room) {
  // 已建房间态：房间号直接做到黑色卡片里（与空间版一致），不再另起白色房间号卡
  return `
    <div class="jc-head">
      <span class="jc-ico" aria-hidden="true"><svg viewBox="0 0 40 40" width="40" height="40"><circle cx="20" cy="20" r="20" fill="rgba(244,242,234,.12)"/><circle cx="15" cy="15" r="5" fill="#F4F2EA"/><path d="M6 30c0-5 4-8 9-8s9 3 9 8z" fill="#F4F2EA"/><circle cx="27" cy="16" r="4" fill="#F4F2EA" opacity=".8"/><path d="M24 30c.8-4 3.6-6.4 7-6.4 1.8 0 3.4.7 4.6 1.8" fill="none" stroke="#F4F2EA" stroke-width="1.8" opacity=".8"/></svg></span>
      <div>
        <h2>一起规划</h2>
        <p>房间已创建，点房间号就能复制，发给同行的人一起规划。</p>
      </div>
    </div>
    <div class="room-pill-row">
      <div class="room-pill" id="home-room-pill" role="button" tabindex="0" title="点按复制">${esc(room.roomCode)}</div>
      <button class="btn btn-primary" id="home-copy-room">复制房间号</button>
    </div>
    <p class="jc-note">对方在首页点「加入房间」输入这个房间号，就能和你一起规划。</p>
    <div class="btn-row">
      <button class="btn btn-primary" id="home-open-room">打开房间，填需求 →</button>
      <button class="linkbtn" id="home-new-room">再建一个房间</button>
      <button class="linkbtn" id="home-join-other">加入别的房间</button>
    </div>
    <div id="join-panel"></div>`;
}

async function renderHome(app) {
  await loadTrips();
  if (state.trips.length === 0 && !state.formDismissed) state.showNewForm = true;
  // 本次新建的房间优先，否则用服务端推导的 latestUnopenedRoom
  const room = state.roomJustCreated || state.latestUnopenedRoom;
  const listHtml = state.tripsLoading
    ? '<div class="loading">正在打开你的旅行手账…</div>'
    : state.tripsError
      ? '<div class="error-box">读取失败，请下拉重试或稍后再打开</div>'
      : state.trips.length === 0
        ? '<div class="empty">还没有行程，先建一个房间或新建一份规划吧。</div>'
        : state.trips.map((t) => {
          const done = !!(t.plan && t.plan.days && t.plan.days.length);
          const isDraftRoom = !t.destination || t.destination === '待定';
          const costLine = done && t.plan.budget
            ? `<div class="cost">预计花费 <b>${money(t.plan.budget.total || 0)}</b> / 预算 ${t.budgetCny ? money(t.budgetCny) : '不限'}</div>`
            : '';
          return `
          <div class="card trip-card" data-trip-id="${t.id}">
            <div class="head">
              <div class="route">${esc(t.origin || '')}${t.origin ? ' → ' : ''}${esc(t.destination)}</div>
              ${tripStatusBadge(t)}
            </div>
            <div class="meta">
              ${isDraftRoom ? '<span>需求待填</span>' : (tripSummaryLine(t) ? `<span>${esc(tripSummaryLine(t))}</span>` : '')}
            </div>
            ${costLine}
          </div>`;
        }).join('');

  app.innerHTML = `
  <header class="topbar">
    <h1>我的旅行规划</h1>
    <div class="actions">
      <button class="btn" id="btn-settings">设置</button>
      <button class="btn btn-primary" id="btn-new-trip">${state.showNewForm ? '收起' : '＋ 新建规划'}</button>
    </div>
  </header>
  ${state.myName ? `<div class="identity-bar">你是：${esc(state.myName)} <button class="linkbtn" id="btn-switch-identity-home">切换</button></div>` : ''}

  <section class="join-card">
    ${room ? joinCardRoomHtml(room) : `
    <h2>一起规划</h2>
    <p>自己建一个房间，或用房间号加入同行人的房间。</p>
    <div class="row">
      <button class="btn btn-primary" id="btn-create-room">＋ 创建房间</button>
      <button class="btn" id="btn-join-room">加入房间 →</button>
    </div>
    <div id="join-panel"></div>`}
  </section>

  <div id="new-form-slot"></div>

  <div id="trip-list">${listHtml}</div>`;

  // 事件绑定
  $('#btn-settings').onclick = () => go('/settings');
  const switchHomeBtn = $('#btn-switch-identity-home');
  if (switchHomeBtn) switchHomeBtn.onclick = () => {
    // 不清名字：弹框预填当前名字，“记住我”反映当前状态；确认后按新选择保存/清除记住标记
    showIdentityModal(() => { renderHome($('#app')); }, '进入');
  };
  $('#btn-new-trip').onclick = () => {
    state.showNewForm = !state.showNewForm;
    state.formDismissed = !state.showNewForm;
    renderHome(app);
  };
  const createBtn = $('#btn-create-room');
  if (createBtn) createBtn.onclick = onCreateRoom;
  const joinBtn = $('#btn-join-room');
  if (joinBtn) joinBtn.onclick = () => { state.joinOpen = true; renderJoinPanel(); };
  $$('.trip-card', app).forEach((el) => {
    el.onclick = () => go('/trip/' + el.dataset.tripId);
  });
  bindRoomBlock();
  renderJoinPanel();
  renderNewFormSlot();
}

function bindRoomBlock() {
  const pill = $('#home-room-pill');
  const room = state.roomJustCreated || state.latestUnopenedRoom;
  if (!room) return;
  const doCopy = async (btn) => {
    const ok = await copyText(room.roomCode, '房间号已复制');
    if (ok && btn) { const old = btn.textContent; btn.textContent = '已复制 ✓'; setTimeout(() => { btn.textContent = old; }, 1800); }
  };
  if (pill) pill.onclick = () => doCopy($('#home-copy-room'));
  const copyBtn = $('#home-copy-room');
  if (copyBtn) copyBtn.onclick = () => doCopy(copyBtn);
  const openBtn = $('#home-open-room');
  if (openBtn) openBtn.onclick = () => go('/trip/' + room.id);
  const newBtn = $('#home-new-room');
  if (newBtn) newBtn.onclick = onCreateRoom;
  const joinBtn = $('#home-join-other');
  if (joinBtn) joinBtn.onclick = () => { state.joinOpen = true; renderJoinPanel(); const p = $('#join-panel'); if (p) p.scrollIntoView({ behavior: 'smooth', block: 'center' }); };
}

async function onCreateRoom() {
  const btn = $('#btn-create-room');
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '创建中…'; }
  try {
    const data = await api('createroom', { personName: state.myName });
    const roomCode = pick(data, 'roomCode', 'room_code') || '';
    state.roomJustCreated = { id: data.id, roomCode };
    state.latestUnopenedRoom = state.roomJustCreated;
    await loadTrips();
    state.roomJustCreated = { id: data.id, roomCode };
    renderHome($('#app'));
    toast('房间已创建');
  } catch (e) {
    toast(e.message || '创建失败');
    if (btn) { btn.disabled = false; btn.textContent = old; }
  }
}

function renderJoinPanel() {
  const panel = $('#join-panel');
  if (!panel) return;
  if (!state.joinOpen) { panel.innerHTML = ''; return; }
  panel.innerHTML = `
    <div style="margin-top:14px; border-top:1px solid rgba(244,242,234,.25); padding-top:14px;">
      <label style="color:var(--dark-muted)">房间号（6 位字母或数字）</label>
      <div style="display:flex; gap:8px; flex-wrap:wrap;">
        <input id="join-code" class="room-code-input" maxlength="6" placeholder="ABC123" autocomplete="off"
          style="flex:1; min-width:160px; background:rgba(244,242,234,.08); color:var(--dark-ink); border-color:rgba(244,242,234,.35);">
        <button class="btn btn-primary" id="join-submit">加入房间</button>
      </div>
      <div class="hint" id="join-hint" style="color:var(--dark-muted)"></div>
      <button class="linkbtn" id="join-back" style="color:var(--dark-muted); margin-top:6px;">← 返回，重新选择</button>
    </div>`;
  const input = $('#join-code');
  input.focus();
  input.addEventListener('input', () => {
    input.value = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoin(); });
  $('#join-submit').onclick = doJoin;
  $('#join-back').onclick = () => { state.joinOpen = false; renderJoinPanel(); };

  async function doJoin() {
    const hint = $('#join-hint');
    const code = input.value.trim();
    if (code.length < 6) {
      hint.textContent = '房间号是 6 位字母或数字，看看是不是少输了';
      hint.classList.add('err');
      return;
    }
    hint.textContent = ''; hint.classList.remove('err');
    const btn = $('#join-submit');
    btn.disabled = true; btn.textContent = '加入中…';
    try {
      // 1.1.9：加入走 joinroom（记入房间成员），成功才进房间；并恢复 1.1.7——加入落地自动展开“我的需求”表单
      const data = await api('joinroom', { code, personName: state.myName });
      const trip = normTrip(data.trip);
      if (!trip) {
        hint.textContent = '没找到这个房间号，检查一下有没有输错';
        hint.classList.add('err');
        btn.disabled = false; btn.textContent = '加入房间';
        return;
      }
      state.justJoined = true;
      go('/trip/' + trip.id);
    } catch (e) {
      hint.textContent = e.message || '加入失败，请稍后再试';
      hint.classList.add('err');
      btn.disabled = false; btn.textContent = '加入房间';
    }
  }
}

/* ---------- 新建表单槽位 ---------- */
function renderNewFormSlot() {
  const slot = $('#new-form-slot');
  if (!slot) return;
  if (!state.showNewForm) { slot.innerHTML = ''; return; }
  slot.innerHTML = `
    <div class="card" id="new-trip-card">
      <div class="rail"><i></i><i></i><i></i></div>
      <h2>新建规划</h2>
      <p class="sub">填好需求，保存后开始生成行程。</p>
      <details class="fold" id="howto-fold">
        <summary>填写说明</summary>
        <div class="body">
          <p>1. 先填目的地、日期、人数和预算，AI 会按你的上限排钱；勾了「我还没想好」的项不单独设限。</p>
          <p>2. 出发地和目的地填完后，稍等一下会出现 AI 推荐地点，点卡片上的「必须去」或「选去」即可。</p>
          <p>3. 建房间后把 6 位房间号发给同行人，每人各自填一份需求，人齐了再统一生成规划。</p>
          <p>4. 生成后可以在行程里点「我到了」打卡，也可以在右下角找规划师调整行程。</p>
        </div>
      </details>
      <div id="trip-form-root"></div>
    </div>`;
  mountTripForm($('#trip-form-root'), null, {
    onCancel: () => { state.showNewForm = false; state.formDismissed = true; renderHome($('#app')); },
    onSaved: (trip) => { state.showNewForm = false; state.formDismissed = false; go('/trip/' + trip.id); },
  });
}

/* ---------- 需求表单（新建与“调整需求”共用） ---------- */
const TRANSPORT_OUT = ['不限', '高铁', '飞机', '自驾', '火车', '长途汽车', '轮船'];
const TRANSPORT_LOCAL = ['地铁', '公交', '打车', '步行', '骑行', '租车', '包车'];
const BUDGET_ITEMS = [
  ['transport', '交通'], ['lodging', '住宿'], ['food', '餐饮'],
  ['tickets', '门票'], ['shopping', '购物'], ['other', '其他'],
];
const PLACE_CATS = ['景点', '美食', '住宿', '购物', '体验'];

function budgetDetailOf(t) {
  const d = (t && t.budgetDetail) || {};
  const out = { transport: 0, lodging: 0, food: 0, tickets: 0, shopping: 0, other: 0, undecided: {} };
  for (const [k] of BUDGET_ITEMS) {
    out[k] = Number(d[k] || 0);
    out.undecided[k] = !!(d.undecided && d.undecided[k]);
  }
  return out;
}
function localList(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') return v ? v.split(',').map((s) => s.trim()).filter(Boolean) : [];
  return [];
}

function mountTripForm(root, trip, opts) {
  const isEdit = !!trip;
  const t = trip || {};
  const bd = budgetDetailOf(t);
  const local = localList(t.transportLocal);
  state.formPicks = [];
  state.formRemovedPickIds = [];
  state.previewLoading = false;

  root.innerHTML = `
  <form id="trip-form" novalidate>
    <div class="form-grid">
      <div class="field full">
        <label>目的地 <span class="req">*</span></label>
        <input id="f-destination" placeholder="如成都" value="${esc(t.destination && t.destination !== '待定' ? t.destination : '')}">
      </div>
      <div class="field">
        <label>出发地</label>
        <input id="f-origin" placeholder="如扬州" value="${esc(t.origin || '')}">
      </div>
      <div class="field">
        <label>人数 <span class="req">*</span></label>
        <input id="f-travelers" type="number" min="1" step="1" placeholder="比如：2" value="${t.travelers ? esc(t.travelers) : ''}">
      </div>
      <div class="field">
        <label>出发日期</label>
        <input id="f-start" type="date" value="${esc(t.startDate || '')}">
      </div>
      <div class="field">
        <label>返回日期</label>
        <input id="f-end" type="date" value="${esc(t.endDate || '')}">
      </div>
      <div class="field">
        <label>天数</label>
        <input id="f-days" type="number" min="1" step="1" placeholder="比如：3" value="${t.days ? esc(t.days) : ''}">
        <div class="hint">选了起止日期会自动推导天数。</div>
      </div>
      <div class="field">
        <label>总预算（元，全部人合计）</label>
        <input id="f-budget" type="number" min="0" step="1" placeholder="0 = 不限" value="${t.budgetCny ? esc(t.budgetCny) : ''}">
      </div>
      <div class="field full">
        <label>预算明细</label>
        <div class="hint" style="margin:0 0 8px;">填了哪项，生成行程时就按哪项的上限来排；没填的、或勾了「我还没想好」的项不单独设限。</div>
        ${BUDGET_ITEMS.map(([k, name]) => `
          <div class="budget-row">
            <span class="bname">${name}</span>
            <input type="number" min="0" step="1" data-budget="${k}" placeholder="金额（元）"
              value="${bd[k] ? esc(bd[k]) : ''}" ${bd.undecided[k] ? 'disabled' : ''}>
            <label class="undecided"><input type="checkbox" data-undecided="${k}" ${bd.undecided[k] ? 'checked' : ''}> 我还没想好</label>
          </div>`).join('')}
      </div>
      <div class="field full">
        <label>必去 / 途径点</label>
        <input id="f-must" placeholder="会全部排进行程，逗号分隔" value="${esc(t.mustVisit || '')}">
      </div>
      <div class="field">
        <label>节奏</label>
        <div class="seg" id="f-pace">
          ${['轻松', '适中', '紧凑'].map((p) => `<button type="button" data-pace="${p}" class="${(t.pace || '适中') === p ? 'on' : ''}">${p}</button>`).join('')}
        </div>
      </div>
      <div class="field">
        <label>交通偏好补充</label>
        <input id="f-transport-pref" placeholder="去程想坐靠窗、少换乘、不坐夜班车" value="${esc(t.transportPref || '')}">
      </div>
      <div class="field">
        <label>去程交通</label>
        <div class="seg" id="f-out">${TRANSPORT_OUT.map((m) => `<button type="button" data-v="${m}" class="${(t.transportOut || '不限') === m ? 'on' : ''}">${m}</button>`).join('')}</div>
      </div>
      <div class="field">
        <label>返程交通</label>
        <div class="seg" id="f-back">${TRANSPORT_OUT.map((m) => `<button type="button" data-v="${m}" class="${(t.transportBack || '不限') === m ? 'on' : ''}">${m}</button>`).join('')}</div>
      </div>
      <div class="field full">
        <label>当地交通（可多选）</label>
        <div class="chips" id="f-local">${TRANSPORT_LOCAL.map((m) => `<button type="button" class="chip ${local.includes(m) ? 'on' : ''}" data-v="${m}">${m}</button>`).join('')}</div>
      </div>
      <div class="field full">
        <label>兴趣偏好</label>
        <input id="f-interests" placeholder="如：古镇、火锅、博物馆" value="${esc(t.interests || '')}">
      </div>
      <div class="field full">
        <label>其他备注</label>
        <textarea id="f-notes" placeholder="想补充的都写在这里">${esc(t.notes || '')}</textarea>
      </div>
    </div>

    <div id="preview-slot"></div>
    <div id="form-buckets" class="hidden">
      <div class="dropzone">
        <h4>必须去 <span class="small" id="must-count"></span></h4>
        <div class="dz-hint">点卡片上的「必须去」。保存时会并入必去点。</div>
        <div id="must-list"></div>
      </div>
      <div class="dropzone">
        <h4>选去 <span class="small" id="consider-count"></span></h4>
        <div class="dz-hint">点卡片上的「选去」。排不下时会说明取舍。</div>
        <div id="consider-list"></div>
      </div>
    </div>

    <div class="hint err hidden" id="form-error"></div>
    <div class="btn-row">
      <button type="submit" class="btn btn-primary" id="form-submit">保存并开始规划</button>
      ${opts && opts.onCancel ? '<button type="button" class="btn" id="form-cancel">取消</button>' : ''}
    </div>
  </form>`;

  const form = $('#trip-form', root);
  const $f = (id) => $('#' + id, root);

  // 单选段
  function bindSeg(id, attr) {
    $$('#' + id + ' button', root).forEach((b) => {
      b.onclick = () => { $$('#' + id + ' button', root).forEach((x) => x.classList.remove('on')); b.classList.add('on'); };
    });
  }
  bindSeg('f-pace', 'data-pace');
  bindSeg('f-out', 'data-v');
  bindSeg('f-back', 'data-v');
  $$('#f-local .chip', root).forEach((b) => { b.onclick = () => b.classList.toggle('on'); });
  const segVal = (id, attr) => { const b = $('#' + id + ' button.on', root); return b ? b.dataset[attr] : ''; };

  // 预算“还没想好”勾选禁用金额框
  $$('[data-undecided]', root).forEach((cb) => {
    cb.onchange = () => {
      const inp = $(`[data-budget="${cb.dataset.undecided}"]`, root);
      inp.disabled = cb.checked;
      if (cb.checked) inp.value = '';
    };
  });

  // 日期推导天数
  function deriveDays() {
    const s = $f('f-start').value, e = $f('f-end').value;
    if (s && e) { const n = daysBetween(s, e); if (n > 0) $f('f-days').value = n; }
  }
  $f('f-start').addEventListener('change', deriveDays);
  $f('f-end').addEventListener('change', deriveDays);

  // 出发地 + 目的地填完停顿约 1 秒自动触发 previewplaces
  function schedulePreview() {
    clearTimeout(state.previewTimer);
    state.previewTimer = setTimeout(() => {
      const dest = $f('f-destination').value.trim();
      const org = $f('f-origin').value.trim();
      if (dest && org) runPreview(root, collectValues());
    }, 1000);
  }
  $f('f-destination').addEventListener('input', schedulePreview);
  $f('f-origin').addEventListener('input', schedulePreview);

  function collectValues() {
    const bdOut = { transport: 0, lodging: 0, food: 0, tickets: 0, shopping: 0, other: 0, undecided: {} };
    for (const [k] of BUDGET_ITEMS) {
      const cb = $(`[data-undecided="${k}"]`, root);
      const inp = $(`[data-budget="${k}"]`, root);
      bdOut.undecided[k] = cb.checked;
      bdOut[k] = cb.checked ? 0 : (Number(inp.value) || 0);
    }
    let days = Number($f('f-days').value) || 0;
    if (!days && $f('f-start').value && $f('f-end').value) days = daysBetween($f('f-start').value, $f('f-end').value);
    const mustExtra = state.formPicks.filter((p) => p.bucket === 'must').map((p) => p.name);
    const mustBase = $f('f-must').value.split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
    const mustAll = Array.from(new Set([...mustBase, ...mustExtra]));
    return {
      destination: $f('f-destination').value.trim(),
      origin: $f('f-origin').value.trim(),
      startDate: $f('f-start').value || '',
      endDate: $f('f-end').value || '',
      days,
      travelers: Number($f('f-travelers').value) || 0,
      budgetCny: Number($f('f-budget').value) || 0,
      budgetDetail: bdOut,
      mustVisit: mustAll.join('，'),
      interests: $f('f-interests').value.trim(),
      notes: $f('f-notes').value.trim(),
      pace: segVal('f-pace', 'pace') || '适中',
      transportOut: segVal('f-out', 'v') || '不限',
      transportBack: segVal('f-back', 'v') || '不限',
      transportLocal: $$('#f-local .chip.on', root).map((b) => b.dataset.v),
      transportPref: $f('f-transport-pref').value.trim(),
    };
  }

  if (opts && opts.onCancel) $f('form-cancel').onclick = opts.onCancel;

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $f('form-error');
    errEl.classList.add('hidden'); errEl.textContent = '';
    const v = collectValues();
    if (!v.destination) { errEl.textContent = '先填目的地。'; errEl.classList.remove('hidden'); return; }
    if (!v.travelers || v.travelers < 1) { errEl.textContent = '人数还没填，填一下再保存。'; errEl.classList.remove('hidden'); $f('f-travelers').focus(); return; }
    const submitBtn = $f('form-submit');
    const origLabel = submitBtn.textContent;
    submitBtn.disabled = true; submitBtn.textContent = '保存中…';
    try {
      if (opts && opts.onSubmit) {
        await opts.onSubmit(v);
        submitBtn.disabled = false; submitBtn.textContent = origLabel;
        return;
      }
      if (!isEdit) {
        const picks = state.formPicks.map((p) => ({
          name: p.name, category: p.category, highlight: p.highlight,
          basis: p.basis, sourcePlatform: p.sourcePlatform, sourceUrl: p.sourceUrl, bucket: p.bucket,
        }));
        const data = await api('createtrip', Object.assign({}, v, { picks, personName: state.myName }));
        toast('已保存');
        if (opts && opts.onSaved) opts.onSaved(normTrip({ id: data.id, roomCode: pick(data, 'roomCode', 'room_code'), destination: v.destination }));
      } else {
        await api('updatetrip', Object.assign({ id: trip.id, personName: state.myName }, v));
        // 同步地点分桶：新增 / 移动 / 删除
        for (const p of state.formPicks) {
          if (p.id) { if (p.bucketChanged) await api('setplacebucket', { id: p.id, bucket: p.bucket, personName: state.myName }); }
          else await api('addplacepick', { tripId: trip.id, personName: state.myName, name: p.name, category: p.category, highlight: p.highlight, basis: p.basis, sourcePlatform: p.sourcePlatform, sourceUrl: p.sourceUrl, bucket: p.bucket });
        }
        for (const pid of state.formRemovedPickIds) { try { await api('deleteplacepick', { id: pid, personName: state.myName }); } catch (e2) { /* 忽略 */ } }
        toast('需求已更新');
        if (opts && opts.onSaved) opts.onSaved(trip);
      }
    } catch (err) {
      errEl.textContent = err.message || '保存失败';
      errEl.classList.remove('hidden');
      submitBtn.disabled = false; submitBtn.textContent = origLabel;
    }
  });

  // 编辑已有行程时，把已存地点清单也放进表单分桶
  if (isEdit && trip.id) {
    api('listplacepicks', { tripId: trip.id, personName: state.myName }).then((data) => {
      const list = (data.picks || data.places || data.list || []).map(normPick);
      state.formPicks = list.filter((p) => p.bucket === 'must' || p.bucket === 'consider');
      renderFormBuckets(root);
    }).catch(() => {});
  }
}

/* ---------- AI 推荐地点（表单态） ---------- */
async function runPreview(root, values) {
  const slot = $('#preview-slot', root);
  if (!slot) return;
  if (state.previewLoading) return;
  state.previewLoading = true;
  slot.innerHTML = '<div class="card" style="margin:8px 0;"><div class="sub">正在找' + esc(values.destination) + '的好地方…</div></div>';
  try {
    const exclude = state.formPicks.map((p) => p.name);
    const data = await api('previewplaces', {
      destination: values.destination, origin: values.origin,
      days: values.days, travelers: values.travelers,
      interests: values.interests, mustVisit: values.mustVisit,
      pace: values.pace, exclude,
    });
    const places = (data.places || data.list || []).filter((p) => p && p.name);
    if (!places.length) { slot.innerHTML = '<div class="hint">这次没找到合适的地点，换个写法再试试。</div>'; return; }
    slot.innerHTML = `
      <div class="mt12"><h3>AI 推荐地点</h3>
      <p class="sub">点卡片上的「必须去」或「选去」按钮。</p></div>
      <div id="preview-list">${places.map((p, i) => placeCardHtml(p, i)).join('')}</div>`;
    $$('.place-card', slot).forEach((el) => {
      const p = places[Number(el.dataset.idx)];
      bindPlaceCardButtons(el, p, (bucket) => moveFormPick(p, bucket, root));
    });
  } catch (e) {
    slot.innerHTML = '<div class="hint err">' + esc(e.message || '推荐地点失败，稍后再试') + '</div>';
  } finally {
    state.previewLoading = false;
  }
}

function placeCardHtml(p, i) {
  const name = esc(p.name || '');
  return `
  <div class="place-card" data-idx="${i}" data-name="${esc(p.name || '')}">
    <div class="pname">${name} <span class="cat-tag">${esc(p.category || '景点')}</span></div>
    ${p.highlight ? `<div class="phl">${esc(p.highlight)}</div>` : ''}
    ${p.basis ? `<div class="pbasis">${esc(p.basis)}</div>` : ''}
    <div class="pfoot">
      ${p.sourcePlatform ? `<span class="stamp">${esc(p.sourcePlatform)}</span>` : ''}
      ${p.sourceUrl ? `<a class="mini-link" href="${esc(p.sourceUrl)}" target="_blank" rel="noopener">来源页</a>` : ''}
      <button type="button" class="btn btn-sm" data-to="must">必须去</button>
      <button type="button" class="btn btn-sm" data-to="consider">选去</button>
    </div>
  </div>`;
}

function moveFormPick(p, bucket, root) {
  const existing = state.formPicks.find((x) => x.name === p.name);
  if (existing) {
    if (existing.bucket !== bucket) { existing.bucket = bucket; existing.bucketChanged = true; }
  } else {
    state.formPicks.push({
      id: p.id || null, name: p.name, category: p.category || '景点',
      highlight: p.highlight || '', basis: p.basis || '',
      sourcePlatform: p.sourcePlatform || '', sourceUrl: p.sourceUrl || '',
      bucket, bucketChanged: false,
    });
  }
  renderFormBuckets(root);
  toast('已加入「' + (bucket === 'must' ? '必须去' : '选去') + '」');
}

function renderFormBuckets(root) {
  const box = $('#form-buckets', root);
  if (!box) return;
  const must = state.formPicks.filter((p) => p.bucket === 'must');
  const consider = state.formPicks.filter((p) => p.bucket === 'consider');
  box.classList.toggle('hidden', state.formPicks.length === 0);
  $('#must-count', box).textContent = must.length ? '（' + must.length + '）' : '';
  $('#consider-count', box).textContent = consider.length ? '（' + consider.length + '）' : '';
  const renderList = (el, list, otherBucket) => {
    el.innerHTML = list.length ? list.map((p) => `
      <div class="place-card" data-name="${esc(p.name)}">
        <div class="pname">${esc(p.name)} <span class="cat-tag">${esc(p.category)}</span></div>
        ${p.highlight ? `<div class="phl">${esc(p.highlight)}</div>` : ''}
        ${p.basis ? `<div class="pbasis">${esc(p.basis)}</div>` : ''}
        <div class="pfoot">
          ${p.sourcePlatform ? `<span class="stamp">${esc(p.sourcePlatform)}</span>` : ''}
          <button type="button" class="btn btn-sm" data-to="${otherBucket}">${otherBucket === 'must' ? '移到必须去' : '移到选去'}</button>
          <button type="button" class="btn btn-sm btn-danger" data-remove="1">移除</button>
        </div>
      </div>`).join('') : '<div class="dz-hint">暂无</div>';
    $$('.place-card', el).forEach((card) => {
      const p = list.find((x) => x.name === card.dataset.name);
      const mv = $('[data-to]', card);
      if (mv) mv.onclick = () => moveFormPick(p, otherBucket, root);
      const rm = $('[data-remove]', card);
      if (rm) rm.onclick = () => {
        if (p.id) state.formRemovedPickIds.push(p.id);
        state.formPicks = state.formPicks.filter((x) => x !== p);
        renderFormBuckets(root);
      };
    });
  };
  renderList($('#must-list', box), must, 'consider');
  renderList($('#consider-list', box), consider, 'must');
}

function bindPlaceCardButtons(el, data, onDrop) {
  $$('[data-to]', el).forEach((b) => { b.onclick = () => onDrop(b.dataset.to); });
}

/* ---------- 详情页 ---------- */
async function loadTripById(id) {
  // 1.1.9：详情页取行程本身走 gettrip（带身份）；非成员服务端抛 not_member，loadDetailData 透传给 renderDetail 显示加入提示
  const data = await api('gettrip', { id, personName: state.myName });
  const found = normTrip(data.trip);
  if (!found) throw new Error('找不到这个行程');
  return found;
}
async function loadDetailData(id) {
  const t = await loadTripById(id);
  state.trip = t;
  const [briefs, picks, wishes, checkins] = await Promise.all([
    api('listbriefsubmissions', { tripId: id, personName: state.myName }).then((d) => { state.editingNames = Array.isArray(d.editing) ? d.editing : []; return (d.submissions || d.briefs || d.list || []).map(normBrief); }).catch(() => []),
    api('listplacepicks', { tripId: id, personName: state.myName }).then((d) => (d.picks || d.places || d.list || []).map(normPick)).catch(() => []),
    api('listwishes', { tripId: id, personName: state.myName }).then((d) => (d.wishes || d.list || []).map(normWish)).catch(() => []),
    api('listcheckins', { tripId: id, personName: state.myName }).then((d) => (d.checkins || d.list || [])).catch(() => []),
  ]);
  state.briefs = briefs; state.picks = picks; state.wishes = wishes; state.checkins = checkins;
  state.weather = null; state.route = null;
  if (t.startDate) {
    api('getweather', { id, personName: state.myName }).then((d) => {
      state.weather = d;
      const el = $('#weather-slot');
      if (el && state.view === 'detail') el.innerHTML = weatherHtml();
    }).catch(() => {});
  }
  if (t.plan && t.plan.days && t.plan.days.length) {
    api('getdayroute', { id, personName: state.myName }).then((d) => {
      state.route = d;
      if (state.view === 'detail') renderPlanSection();
    }).catch(() => {});
  }
}

function briefCounts() {
  const t = state.trip;
  const submitted = 1 + state.briefs.length; // 创建者 + 已提交成员
  const expected = t.travelers || 0;
  const ready = expected > 0 && submitted === expected;
  return { submitted, expected, ready, missing: expected > 0 ? Math.max(0, expected - submitted) : 0 };
}

/* ---------- 每次进应用先问“你是谁”（1.1.8：带“记住我”） ---------- */
function showIdentityModal(onDone, buttonText) {
  const root = $('#modal-root');
  root.innerHTML = `
    <div class="modal-backdrop" id="identity-bg">
      <div class="modal">
        <h3>你是谁？</h3>
        <p>用来区分大家的需求。</p>
        <div class="field"><input id="identity-name" placeholder="名字或昵称" maxlength="20" autocomplete="off" value="${esc(state.myName)}"></div>
        <label class="remember"><input type="checkbox" id="identity-remember" ${state.rememberMe ? 'checked' : ''}> 记住我</label>
        <div class="hint err hidden" id="identity-error">先写上你的名字或昵称</div>
        <div class="btn-row">
          <button class="btn btn-primary" id="identity-confirm">${esc(buttonText || '进入房间')}</button>
        </div>
      </div>
    </div>`;
  const input = $('#identity-name');
  const rememberBox = $('#identity-remember');
  const errEl = $('#identity-error');
  const confirm = () => {
    const name = input.value.trim();
    if (!name) { errEl.classList.remove('hidden'); input.focus(); return; }
    state.myName = name;
    localStorage.setItem('tp_my_name', name);
    if (rememberBox.checked) {
      state.rememberMe = true;
      localStorage.setItem('tp_remember_me', '1');
    } else {
      state.rememberMe = false;
      localStorage.removeItem('tp_remember_me');
    }
    root.innerHTML = '';
    if (onDone) onDone();
  };
  $('#identity-confirm').onclick = confirm;
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') confirm(); });
  // 点背景不关闭，必须先填名字
  setTimeout(() => input.focus(), 60);
}

// 1.1.9：非成员打开房间只显示加入提示，不显示任何内容（不透房间号、不透目的地）
function renderJoinPrompt(app, id) {
  app.innerHTML = `
  <header class="topbar">
    <button class="btn btn-ghost" id="btn-back">← 全部行程</button>
  </header>
  <div class="card">
    <div class="rail"><i></i><i></i><i></i></div>
    <h2>这个房间是别人的</h2>
    <p class="sub">只有加入这个房间的人才能看到里面的内容。输入房间号加入吧。</p>
    <label>房间号（6 位字母或数字）</label>
    <div style="display:flex; gap:8px; flex-wrap:wrap;">
      <input id="join-code-prompt" class="room-code-input" maxlength="6" placeholder="ABC123" autocomplete="off" style="flex:1; min-width:160px;">
      <button class="btn btn-primary" id="join-submit-prompt">加入房间</button>
    </div>
    <div class="hint err" id="join-hint-prompt"></div>
  </div>`;
  $('#btn-back').onclick = () => go('');
  const input = $('#join-code-prompt');
  input.addEventListener('input', () => {
    input.value = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doJoinPrompt(); });
  $('#join-submit-prompt').onclick = doJoinPrompt;
  setTimeout(() => input.focus(), 60);

  async function doJoinPrompt() {
    const hint = $('#join-hint-prompt');
    const code = input.value.trim();
    if (code.length < 6) {
      hint.textContent = '房间号是 6 位字母或数字，看看是不是少输了';
      return;
    }
    hint.textContent = '';
    const btn = $('#join-submit-prompt');
    btn.disabled = true; btn.textContent = '加入中…';
    try {
      const data = await api('joinroom', { code, personName: state.myName });
      const trip = normTrip(data.trip);
      if (!trip) {
        hint.textContent = '没找到这个房间号，检查一下有没有输错';
        btn.disabled = false; btn.textContent = '加入房间';
        return;
      }
      state.justJoined = true;
      await renderDetail(app, trip.id);
    } catch (e) {
      hint.textContent = e.message || '加入失败，请稍后再试';
      btn.disabled = false; btn.textContent = '加入房间';
    }
  }
}

async function renderDetail(app, id) {
  app.innerHTML = '<div class="loading">正在打开你的旅行手账…</div>';
  try {
    await loadDetailData(id);
  } catch (e) {
    if (e && e.message === 'not_member') {
      // 非成员：没身份先问名字，问完再显示加入提示
      if (!state.myName) { showIdentityModal(() => { renderDetail(app, id); }); return; }
      renderJoinPrompt(app, id);
      return;
    }
    app.innerHTML = '<div class="error-box">读取失败，请下拉重试或稍后再打开</div><div class="center"><button class="btn" onclick="location.hash=\'\'">← 全部行程</button></div>';
    return;
  }
  // 兜底：正常情况身份在应用启动时已问过；万一进房间时身份为空，再弹一次
  if (!state.myName) {
    showIdentityModal(() => { renderDetail(app, id); });
    return;
  }
  // 打开详情页：置 opened_at（后端若无此动作则忽略失败）
  api('markopened', { id, personName: state.myName }).catch(() => {});
  state.justJoinedHandled = false;
  const t = state.trip;
  const hasPlan = !!(t.plan && t.plan.days && t.plan.days.length);
  const counts = briefCounts();
  const modelNote = state.settings && state.settings.hasApiKey
    ? '规划模型：' + esc(state.settings.model || '')
    : '未配置模型接口，去设置里填入 Key 后再生成';

  app.innerHTML = `
  <header class="topbar">
    <button class="btn btn-ghost" id="btn-back">← 全部行程</button>
  </header>
  <div class="tri-stripe" aria-hidden="true"></div>

  <div class="detail-head">
    <div class="detail-title-row"><span class="route">${esc(t.origin || '')}${t.origin ? ' → ' : ''}${esc(t.destination)}</span>${tripStatusBadge(t)}</div>
    <div class="meta">${esc(tripSummaryLine(t) || '需求待填')}</div>
    ${t.mustVisit ? `<div class="meta">必去：${esc(t.mustVisit)}</div>` : ''}
    ${t.interests ? `<div class="meta">偏好：${esc(t.interests)}</div>` : ''}
    ${state.myName ? `<div class="identity-bar">你是：${esc(state.myName)} <button class="linkbtn" id="btn-switch-identity">切换</button></div>` : ''}
  </div>

  <div class="btn-row">
    <button class="btn btn-primary" id="btn-generate" ${state.generating ? 'disabled' : ''}>${state.generating ? '生成中…' : (hasPlan ? '重新生成行程' : '生成行程')}</button>
    <button class="btn" id="btn-edit-brief">调整需求</button>
    ${hasPlan ? `<button class="btn" id="btn-edit-plan">${state.editPlan ? '取消编辑' : '编辑行程'}</button>
    ${state.editPlan ? '<button class="btn btn-primary" id="btn-save-plan">保存修改</button>' : ''}` : ''}
  </div>
  <div class="hint" id="gen-hint">${genButtonHint(counts, hasPlan)}</div>
  <div class="hint">${esc(modelNote)}</div>
  <div id="gen-progress"></div>
  <div id="brief-form-slot"></div>

  ${hasPlan ? `
    <div id="room-share-slot"></div>
    <div id="weather-slot"></div>
    <div id="brief-slot"></div>
    <div id="plan-slot"></div>
    <div id="places-slot"></div>
    <div id="wishes-slot"></div>
  ` : `
    <div id="room-share-slot"></div>
    <div id="weather-slot"></div>
    <div id="brief-slot"></div>
    <div id="places-slot"></div>
    <div class="card center noplan"><div class="empty" style="padding:12px;">还没有行程单<br><span class="small">先点上方「调整需求」把这个房间的需求填好（目的地、日期、人数），同行人再用房间号加入、各自提交需求。</span></div></div>
    <div id="wishes-slot"></div>
  `}
  <div class="del-footer" id="delete-slot">
    <hr>
    <button class="linkbtn" id="btn-delete-trip">删除这次规划</button>
    <div class="del-confirm hidden" id="del-confirm">
      <span>确定删掉这次${esc(t.destination || '待定')}之行？</span>
      <button class="btn btn-sm btn-danger" id="btn-confirm-delete">确认删除</button>
      <button class="btn btn-sm" id="btn-cancel-delete">不删了</button>
    </div>
  </div>
  <div id="fab-root"></div>`;

  $('#btn-back').onclick = () => go('');
  const switchIdBtn = $('#btn-switch-identity');
  if (switchIdBtn) switchIdBtn.onclick = () => {
    // 不清名字：弹框预填当前名字，“记住我”反映当前状态；确认后按新选择保存/清除记住标记
    showIdentityModal(() => { renderDetail(app, state.trip.id); });
  };
  $('#btn-generate').onclick = () => onGenerate(false);
  const genHint = $('#gen-hint');
  if (genHint) {
    const skip = $('#gen-skip');
    if (skip) skip.onclick = () => onGenerate(true);
  }
  const openBriefForm = () => {
    const slot = $('#brief-form-slot');
    if (!slot) return;
    slot.dataset.open = '1';
    slot.innerHTML = '<div class="card"><div class="rail"><i></i><i></i><i></i></div><h2>调整需求</h2><div id="edit-form-root"></div></div>';
    mountTripForm($('#edit-form-root'), state.trip, {
      onCancel: () => { clearPresence(); slot.innerHTML = ''; slot.dataset.open = ''; },
      onSaved: async () => { await clearPresence(); slot.innerHTML = ''; slot.dataset.open = ''; await reloadDetail(); },
    });
    startPresenceHeartbeat();
    slot.scrollIntoView({ behavior: 'smooth' });
  };
  $('#btn-edit-brief').onclick = () => {
    const slot = $('#brief-form-slot');
    if (slot.dataset.open === '1') { clearPresence(); slot.innerHTML = ''; slot.dataset.open = ''; return; }
    openBriefForm();
  };
  // 删除这次规划（页脚，两步确认）
  const delBtn = $('#btn-delete-trip');
  const delConfirmBox = $('#del-confirm');
  if (delBtn) delBtn.onclick = () => { if (delConfirmBox) delConfirmBox.classList.remove('hidden'); delBtn.classList.add('hidden'); };
  const delCancel = $('#btn-cancel-delete');
  if (delCancel) delCancel.onclick = () => { if (delConfirmBox) delConfirmBox.classList.add('hidden'); if (delBtn) delBtn.classList.remove('hidden'); };
  const delOk = $('#btn-confirm-delete');
  if (delOk) delOk.onclick = async () => {
    delOk.disabled = true; delOk.textContent = '删除中…';
    try { await api('deletetrip', { id: state.trip.id, personName: state.myName }); toast('已删除'); go(''); }
    catch (e) { toast(e.message || '删除失败'); delOk.disabled = false; delOk.textContent = '确认删除'; }
  };
  const editPlanBtn = $('#btn-edit-plan');
  if (editPlanBtn) editPlanBtn.onclick = () => { state.editPlan = !state.editPlan; renderDetail(app, id); };
  const savePlanBtn = $('#btn-save-plan');
  if (savePlanBtn) savePlanBtn.onclick = saveEditedPlan;

  renderRoomShare();
  renderWeatherSlot();
  renderBriefSection();
  // 1.1.9：恢复 1.1.7 的进房间自动展开——刚加入房间自动展开“我的需求”表单；
  // 1.1.10：表单只带房间共有的目的地/日期/人数作起点，不再预填创建者的整份答案。
  // 否则目的地待定时自动展开“调整需求”表单；只展开其一，避免两个表单同时挡在前面
  const wasJustJoined = !!state.justJoined;
  if (wasJustJoined && !state.justJoinedHandled) {
    state.justJoinedHandled = true;
    state.justJoined = false;
    openMyBriefForm();
    const bt = $('#brief-toggle');
    if (bt) bt.textContent = '收起';
  } else if ((!t.destination || t.destination === '待定') && state._autoBriefFor !== id) {
    state._autoBriefFor = id;
    openBriefForm();
  }
  renderPlacesSection();
  renderWishesSection();
  if (hasPlan) renderPlanSection();
  if (hasPlan) mountFab();
  updateGenButton();
  if (state.briefFormOpen) {
    const bs = $('#brief-slot');
    if (bs) bs.scrollIntoView({ behavior: 'smooth' });
  }
  // 成员汇总每 4 秒轮询
  state.pollTimer = setInterval(async () => {
    if (state.view !== 'detail') return;
    if (state.briefEditing) return;
    try {
      const d = await api('listbriefsubmissions', { tripId: state.trip.id, personName: state.myName });
      state.briefs = (d.submissions || d.briefs || d.list || []).map(normBrief);
      state.editingNames = Array.isArray(d.editing) ? d.editing : [];
      const w = await api('listwishes', { tripId: state.trip.id, personName: state.myName });
      state.wishes = (w.wishes || w.list || []).map(normWish);
      renderBriefSection();
      renderWishesSection();
      updateGenButton();
    } catch (e) { /* 下一轮再试 */ }
  }, 4000);
}

async function reloadDetail() {
  const id = state.trip.id;
  await renderDetail($('#app'), id);
}

function genButtonHint(counts, hasPlan) {
  const t = state.trip;
  if (counts.expected === 0) return '这个房间的需求还没填：先点「调整需求」填上目的地、日期和人数，同行人再各自提交需求，齐了统一生成一份规划。';
  if (!counts.ready) return '等成员提交需求（' + counts.submitted + '/' + counts.expected + '） <button class="linkbtn" id="gen-skip">不等了，先按已提交的需求生成</button>';
  return hasPlan ? '所有人都提交了（' + counts.submitted + '/' + counts.expected + ' 人），可以重新生成。' : '所有人都提交了（' + counts.submitted + '/' + counts.expected + ' 人），可以统一生成规划了。';
}
function updateGenButton() {
  const btn = $('#btn-generate');
  const hint = $('#gen-hint');
  if (!btn || !state.trip) return;
  const counts = briefCounts();
  const hasPlan = !!(state.trip.plan && state.trip.plan.days && state.trip.plan.days.length);
  btn.disabled = state.generating || (!counts.ready && counts.expected > 0);
  if (counts.expected === 0) btn.textContent = '先填好需求里的人数';
  else if (!counts.ready) btn.textContent = '等成员提交需求（' + counts.submitted + '/' + counts.expected + '）';
  else btn.textContent = state.generating ? '生成中…' : (hasPlan ? '重新生成行程' : '生成行程');
  if (hint) {
    hint.innerHTML = genButtonHint(counts, hasPlan);
    const skip = $('#gen-skip');
    if (skip) skip.onclick = () => onGenerate(true);
  }
}

async function onGenerate(force) {
  const counts = briefCounts();
  if (!force && counts.expected === 0) { toast('先填好需求里的人数'); return; }
  if (!force && !counts.ready && counts.expected > 0) { toast('还差 ' + counts.missing + ' 人提交需求'); return; }
  state.generating = true; state.genStep = 0;
  updateGenButton();
  const prog = $('#gen-progress');
  const renderProg = () => {
    if (!prog) return;
    prog.innerHTML = `
      <div class="progress-wrap card">
        <div class="progress-steps">${GEN_STEPS.map((s, i) =>
          `<div class="step ${i < state.genStep ? 'done' : i === state.genStep ? 'on' : ''}">${i < state.genStep ? '✓ ' : ''}${esc(s)}</div>`).join('')}</div>
        <div class="progress-bar">${GEN_STEPS.map((_, i) => `<i class="${i <= state.genStep ? 'on' : ''}"></i>`).join('')}</div>
      </div>`;
  };
  renderProg();
  const stepTimer = setInterval(() => {
    if (state.genStep < GEN_STEPS.length - 1) { state.genStep++; renderProg(); }
  }, 6000);
  try {
    const data = await api('generateplan', { id: state.trip.id, personName: state.myName });
    state.genStep = GEN_STEPS.length;
    renderProg();
    if (data.plan) state.trip.plan = parseJson(data.plan, data.plan);
    toast('行程已生成');
    clearInterval(stepTimer);
    state.generating = false;
    await reloadDetail();
  } catch (e) {
    clearInterval(stepTimer);
    state.generating = false;
    if (prog) prog.innerHTML = '<div class="error-box">' + esc(e.message || '生成失败') + '</div>';
    updateGenButton();
  }
}

/* ---------- 房间分享卡 ---------- */
function renderRoomShare() {
  const slot = $('#room-share-slot');
  if (!slot || !state.trip) return;
  const t = state.trip;
  const dest = t.destination && t.destination !== '待定' ? t.destination : '目的地待定';
  const invite = '我正在规划去' + dest + '的旅行，一起来搭把手！打开「旅行规划」，在首页输入房间号 ' + t.roomCode + ' 就能加入，一起填需求、一起挑地方。';
  slot.innerHTML = `
  <div class="card">
    <div class="rail"><i></i><i></i><i></i></div>
    <h2>规划房间号 · 邀请同行人</h2>
    <p class="sub">同行的人在首页输入这个房间号，就能进同一个房间一起规划。</p>
    <div class="room-pill-row">
      <div class="room-pill big" id="share-room-pill" role="button" tabindex="0" title="点按复制">${esc(t.roomCode)}</div>
      <button class="btn btn-primary" id="share-copy-room">复制房间号</button>
    </div>
    <div class="btn-row">
      <button class="btn" id="share-copy-invite">复制邀请文案</button>
      <button class="btn" id="share-qr-toggle">二维码</button>
    </div>
    <div class="qr-wrap hidden" id="share-qr">
      <img src="https://api.qrserver.com/v1/create-qr-code/?size=160x160&data=${enc(t.roomCode)}" alt="房间号二维码" id="share-qr-img">
      <div class="hint">扫码只含房间号本身，在首页输入即可加入。</div>
    </div>
  </div>`;
  const doCopy = async (btn) => {
    const ok = await copyText(t.roomCode, '房间号已复制');
    if (ok && btn) { const old = btn.textContent; btn.textContent = '已复制 ✓'; setTimeout(() => { btn.textContent = old; }, 1800); }
  };
  $('#share-room-pill').onclick = () => doCopy($('#share-copy-room'));
  $('#share-copy-room').onclick = (e) => doCopy(e.currentTarget);
  $('#share-copy-invite').onclick = () => copyText(invite, '邀请文案已复制');
  const qrImg = $('#share-qr-img');
  qrImg.onerror = () => { const w = $('#share-qr'); if (w) w.classList.add('hidden'); const b = $('#share-qr-toggle'); if (b) b.classList.add('hidden'); };
  $('#share-qr-toggle').onclick = () => {
    const w = $('#share-qr');
    w.classList.toggle('hidden');
    $('#share-qr-toggle').textContent = w.classList.contains('hidden') ? '二维码' : '收起二维码';
  };
}

/* ---------- 天气条 ---------- */
function renderWeatherSlot() {
  const slot = $('#weather-slot');
  if (!slot) return;
  slot.innerHTML = weatherHtml();
}
function weatherHtml() {
  const t = state.trip;
  if (!t || !t.startDate) return '';
  const w = state.weather;
  if (!w) return '<div class="card"><div class="sub">正在查天气…</div></div>';
  const days = w.days || [];
  const source = w.source || '';
  const srcText = /和风/.test(source) || (days.some((d) => d.provider === 'qweather'))
    ? '数据：和风天气'
    : '数据：Open-Meteo（备用数据源）';
  const warn = w.warning || '';
  return `
  <div class="card">
    <h2>天气</h2>
    ${days.length ? `<div class="weather-strip">${days.map((d) => `
      <div class="weather-day">
        <div class="d">${esc(String(d.date || '').slice(5))}</div>
        <div class="t">${esc(d.text || '')}</div>
        <div class="hl">${d.low != null ? d.low + '° ~ ' + d.high + '°' : ''}</div>
        <div class="r">${d.rain != null ? '降雨 ' + d.rain + '%' : ''}</div>
      </div>`).join('')}</div>` : '<div class="sub">暂无逐日天气。</div>'}
    <div class="weather-src">${esc(srcText)}</div>
    ${warn ? `<div class="weather-warn">${esc(warn)}去设置里测试和风连接。</div>` : ''}
  </div>`;
}

/* ---------- 成员汇总 ---------- */
function briefFieldRows(b) {
  return [
    ['目的地', b.destination || '未填'],
    ['天数', b.days ? b.days + ' 天' : '未填'],
    ['人数', b.travelers ? b.travelers + ' 人' : '未填'],
    ['总预算', b.budgetCny ? money(b.budgetCny) : '不限'],
    ['节奏', b.pace ? ({ slow: '慢', medium: '适中', fast: '快' }[b.pace] || b.pace) : '适中'],
  ];
}
function renderBriefSection() {
  const slot = $('#brief-slot');
  if (!slot || !state.trip) return;
  const t = state.trip;
  const counts = briefCounts();
  const sub = counts.expected > 0
    ? '已提交 ' + counts.submitted + '/' + counts.expected + ' 人 · 实时同步'
    : '已提交 ' + counts.submitted + ' 人 · 人数待创建者填写';
  const statusLine = counts.expected === 0
    ? '人数待创建者填写，填好人数后才能判齐。'
    : counts.ready
      ? '所有人都提交了（' + counts.submitted + '/' + counts.expected + ' 人），可以统一生成规划了。'
      : '还差 ' + counts.missing + ' 人提交需求…';
  const placeholders = counts.expected > 0 ? Math.max(0, counts.expected - counts.submitted) : 0;
  const myName = state.myName;
  const myBrief = myName ? state.briefs.find((b) => b.personName === myName) : null;
  // 1.1.7：成员小框按状态显示——填完“（名字）的需求”，正在填“（名字）正在填写”
  const editingSet = new Set(state.editingNames || []);
  const submittedNames = state.briefs.map((b) => b.personName);
  const creatorName = (t.creatorName || '').trim();
  const creatorLabel = creatorName ? `（${creatorName}）` : '创建者';
  const isCreator = !!myName && !!creatorName && myName === creatorName; // 1.1.10：创建者的需求在行程记录里，没有单独提交行也算“已有”
  const creatorFilling = creatorName ? editingSet.has(creatorName) : false;
  // 只在填、还没提交的人（创建者除外，已在创建者框里显示）
  const fillingOnly = (state.editingNames || []).filter((n) => n && !submittedNames.includes(n) && n !== creatorName);
  const effPlaceholders = Math.max(0, placeholders - fillingOnly.length);
  const creatorBoxHtml = creatorFilling ? `
      <div class="member-card creator filling">
        <h4>${esc(creatorLabel)}正在填写 <span class="badge">创建者</span></h4>
        <div class="sub">正在填写…</div>
      </div>` : `
      <div class="member-card creator">
        <h4>${esc(creatorLabel)}的需求 <span class="badge">创建者</span></h4>
        ${briefFieldRows(t).map(([k, v]) => `<div class="mrow"><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join('') || '<div class="small">需求待填</div>'}
      </div>`;
  const memberBoxHtml = (b) => {
    if (editingSet.has(b.personName)) {
      return `
        <div class="member-card filling">
          <h4>（${esc(b.personName)}）正在填写</h4>
          <div class="sub">正在填写…</div>
        </div>`;
    }
    return `
        <div class="member-card">
          <h4>（${esc(b.personName)}）的需求</h4>
          ${briefFieldRows(b).map(([k, v]) => `<div class="mrow"><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join('')}
          <button class="linkbtn muted" data-del-brief="${b.id}">删除这份提交</button>
        </div>`;
  };

  slot.innerHTML = `
  <div class="card">
    <div class="rail"><i></i><i></i><i></i></div>
    <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:10px; flex-wrap:wrap;">
      <div>
        <h2>成员汇总 · 需求收集</h2>
        <div class="sub">${esc(sub)}</div>
      </div>
      <button class="btn btn-sm" id="brief-toggle">${state.briefFormOpen ? '收起' : (myBrief || isCreator ? '改我的需求' : '＋ 填写我的需求')}</button>
    </div>
    <details class="fold"><summary>说明</summary><div class="body"><p>房间里每个人各自填一份和创建者相同的需求表单，互不覆盖；应到人数就是需求里填的「人数」。</p></div></details>
    ${counts.expected === 0 ? '<div class="slot dashed">创建者还没在需求里填人数，填好后这里会按人数显示还差几人提交。</div>' : `<p style="margin:8px 0 0; font-weight:600;">${esc(statusLine)}</p>`}
    <div class="member-grid">
      ${creatorBoxHtml}
      ${state.briefs.map(memberBoxHtml).join('')}
      ${fillingOnly.map((n) => `
        <div class="member-card filling">
          <h4>（${esc(n)}）正在填写</h4>
          <div class="sub">正在填写…</div>
        </div>`).join('')}
      ${Array.from({ length: effPlaceholders }, (_, i) => `
        <div class="member-slot">成员 ${counts.submitted + fillingOnly.length + i + 1} · 待提交<br>还没提交需求</div>`).join('')}
    </div>
    <div id="my-brief-form"></div>
  </div>`;

  $('#brief-toggle').onclick = () => {
    state.briefFormOpen = !state.briefFormOpen;
    if (state.briefFormOpen) { openMyBriefForm(); const t = $('#brief-toggle'); if (t) t.textContent = '收起'; }
    else { clearPresence(); state.briefEditing = false; $('#my-brief-form').innerHTML = ''; renderBriefSection(); }
  };
  $$('[data-del-brief]', slot).forEach((b) => {
    b.onclick = async () => {
      if (!confirm('删除这份成员提交？')) return;
      try { await api('deletebriefsubmission', { id: Number(b.dataset.delBrief), personName: state.myName }); await refreshBriefsOnly(); } catch (e) { toast(e.message); }
    };
  });
  if (state.briefFormOpen) openMyBriefForm();
}
async function refreshBriefsOnly() {
  try {
    const d = await api('listbriefsubmissions', { tripId: state.trip.id, personName: state.myName });
    state.briefs = (d.submissions || d.briefs || d.list || []).map(normBrief);
    state.editingNames = Array.isArray(d.editing) ? d.editing : [];
    renderBriefSection();
    updateGenButton();
  } catch (e) { toast(e.message); }
}
// 1.1.10：需求表单按人隔离——只显示自己的需求。
// 有自己的已提交需求就改自己的；创建者还没单独提交时，行程记录就是创建者自己的需求；
// 其他人第一次填时只带房间共有的目的地/日期/人数作起点，预算/必去/节奏/交通/备注等个人项留空，
// 不再把创建者的整份答案预填进来。
function openMyBriefForm() {
  state.briefFormOpen = true;
  state.briefEditing = true;
  startPresenceHeartbeat();
  const host = $('#my-brief-form');
  if (!host) return;
  const myName = state.myName;
  const myBrief = myName ? state.briefs.find((b) => b.personName === myName) : null;
  const creatorName = ((state.trip && state.trip.creatorName) || '').trim();
  const isCreator = !!myName && !!creatorName && myName === creatorName;
  let base;
  if (myBrief) base = myBrief;
  else if (isCreator) base = state.trip;
  else base = {
    destination: state.trip.destination,
    startDate: state.trip.startDate,
    endDate: state.trip.endDate,
    days: state.trip.days,
    travelers: state.trip.travelers,
  };
  host.innerHTML = `
    <div style="border-top:1px solid var(--line); margin-top:12px; padding-top:12px;">
      <h3>我的需求</h3>
      <div class="field" style="max-width:280px;">
        <label>我的名字 <span class="req">*</span></label>
        <input id="my-name" placeholder="名字或昵称" value="${esc(myName)}">
      </div>
      <div id="my-brief-form-root"></div>
    </div>`;
  const nameInput = $('#my-name');
  nameInput.addEventListener('change', () => {
    state.myName = nameInput.value.trim();
    localStorage.setItem('tp_my_name', state.myName);
  });
  mountTripForm($('#my-brief-form-root'), Object.assign({}, base, { id: undefined }), {
    onCancel: () => { clearPresence(); state.briefEditing = false; state.briefFormOpen = false; renderBriefSection(); },
    onSubmit: async (v) => {
      const name = $('#my-name').value.trim();
      if (!name) { toast('先写上你的名字'); $('#my-name').focus(); throw new Error('先写上你的名字'); }
      state.myName = name;
      localStorage.setItem('tp_my_name', name);
      const res = await api('submitbrief', Object.assign({ tripId: state.trip.id, personName: name }, v));
      if (res && res.trip) state.trip = normTrip(res.trip); // 创建者提交直接改了行程记录，同步本地
      await clearPresence();
      toast('已保存你的需求');
      state.briefEditing = false; state.briefFormOpen = false;
      await refreshBriefsOnly();
    },
  });
  const submitBtn = $('#form-submit', host);
  if (submitBtn) submitBtn.textContent = '保存我的需求';
}

/* ---------- 规划详情 PlanView ---------- */
function renderPlanSection() {
  const slot = $('#plan-slot');
  if (!slot || !state.trip) return;
  const plan = state.trip.plan;
  if (!plan || !plan.days || !plan.days.length) { slot.innerHTML = ''; return; }
  slot.innerHTML = planHtml(plan);
  bindPlanSection(plan);
}
function planHtml(plan) {
  const t = state.trip;
  const bd = budgetDetailOf(t);
  const budget = plan.budget || {};
  const rows = [
    ['transport', '交通'], ['lodging', '住宿'], ['food', '餐饮'],
    ['tickets', '门票'], ['shopping', '购物'], ['other', '其他'],
  ];
  const total = Number(budget.total || 0) ||
    rows.reduce((s, [k]) => s + (Number(budget[k]) || 0), 0);
  const ledgerRows = rows.map(([k, name]) => {
    const amt = Number(budget[k]) || 0;
    const cap = Number(bd[k]) || 0;
    const undecided = !!bd.undecided[k];
    const over = !undecided && cap > 0 && amt > cap;
    const capCell = undecided ? '未定' : (cap > 0 ? '上限 ' + money(cap) : '未填上限');
    return `<tr><td>${name}</td><td class="${over ? 'over' : ''}">${money(amt)}</td><td class="cap">${capCell}${over ? ' · 超出' : ''}</td></tr>`;
  }).join('');
  const totalCap = Number(t.budgetCny) || 0;
  const totalOver = totalCap > 0 && total > totalCap;
  const sources = [];
  const seen = new Set();
  (plan.days || []).forEach((d) => (d.items || []).forEach((it) => {
    if (it.sourceUrl && !seen.has(it.sourceUrl)) { seen.add(it.sourceUrl); sources.push({ url: it.sourceUrl, platform: it.sourcePlatform || '', title: it.title }); }
  }));
  const analysis = plan.analysis || {};
  return `
  <div class="card">
    <div class="rail"><i></i><i></i><i></i></div>
    <h2>规划详情</h2>

    <details class="fold">
      <summary>行程概要</summary>
      <div class="body" style="color:var(--ink);">${esc(plan.summary || '暂无概要')}</div>
    </details>
    ${plan.weatherNote ? `
    <details class="fold">
      <summary>天气方面</summary>
      <div class="body" style="color:var(--ink);">${esc(plan.weatherNote)}</div>
    </details>` : ''}
    ${plan.weatherNote ? `<p class="small">天气提示：${esc(plan.weatherNote)}</p>` : ''}

    <h3 class="section-title">预算账本</h3>
    <table class="ledger">
      <tbody>
        ${ledgerRows}
        <tr class="total"><td>合计</td><td class="${totalOver ? 'over' : ''}">${money(total)}</td><td class="cap">${totalCap > 0 ? '预算 ' + money(totalCap) : '预算不限'}${totalOver ? ' · 超出' : ''}</td></tr>
      </tbody>
    </table>

    ${plan.transportLegs && plan.transportLegs.length ? `
    <h3 class="section-title">路线与交通</h3>
    ${plan.transportLegs.map((l) => `
      <div class="kv"><span>${esc(l.from || '')} → ${esc(l.to || '')} · ${esc(l.mode || '')}</span><span>${esc(l.distance || '')} ${esc(l.duration || '')} ${l.cost ? '· ' + money(l.cost) : ''}</span></div>
      ${l.basis ? `<div class="small">${esc(l.basis)}</div>` : ''}`).join('')}` : ''}

    <h3 class="section-title">逐日行程</h3>
    <div id="days-root"></div>

    ${analysis.overview || analysis.dayAllocation || analysis.budgetLogic || analysis.transportComparison ? `
    <details class="fold">
      <summary>规划思路</summary>
      <div class="body" style="color:var(--ink);">
        ${analysis.overview ? `<p><b>目的地判断：</b>${esc(analysis.overview)}</p>` : ''}
        ${analysis.dayAllocation ? `<p><b>天数分配：</b>${esc(analysis.dayAllocation)}</p>` : ''}
        ${analysis.budgetLogic ? `<p><b>预算拆分：</b>${esc(analysis.budgetLogic)}</p>` : ''}
        ${analysis.transportComparison ? `<p><b>交通比较：</b>${esc(analysis.transportComparison)}</p>` : ''}
      </div>
    </details>` : ''}

    ${plan.conflicts && plan.conflicts.length ? `
    <h3 class="section-title">想法冲突与折中</h3>
    ${plan.conflicts.map((c) => `<p style="margin:6px 0;"><b>冲突：</b>${esc(c.point || '')}<br><b>折中：</b>${esc(c.resolution || '')}</p>`).join('')}` : ''}

    ${plan.coverage && plan.coverage.length ? `
    <h3 class="section-title">每个人的想法落实了没</h3>
    ${plan.coverage.map((c) => `<p style="margin:6px 0;">${esc(c.person || '')}想${esc(c.wish || '')} → ${esc(c.how || '')}</p>`).join('')}` : ''}

    ${plan.tips && plan.tips.length ? `
    <h3 class="section-title">避坑与提醒</h3>
    <ul style="margin:6px 0; padding-left:20px;">${plan.tips.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}

    ${sources.length ? `
    <details class="fold">
      <summary>参考来源（${sources.length}）</summary>
      <div class="body"><ul style="margin:0; padding-left:18px;">${sources.map((s) => `<li><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.platform ? s.platform + ' · ' : '')}${esc(s.title)}</a></li>`).join('')}</ul></div>
    </details>` : ''}
  </div>`;
}

function bindPlanSection(plan) {
  const root = $('#days-root');
  if (!root) return;
  root.innerHTML = (plan.days || []).map((day, di) => dayHtml(day, di)).join('');
  // 地图：逐日渲染
  (plan.days || []).forEach((day, di) => initDayMap(day, di));
  // 打卡按钮
  $$('[data-checkin]', root).forEach((btn) => {
    btn.onclick = async () => {
      const day = Number(btn.dataset.day), time = btn.dataset.time, title = btn.dataset.title;
      const done = btn.dataset.done === '1';
      btn.disabled = true;
      try {
        if (done) await api('uncheckin', { tripId: state.trip.id, personName: state.myName, day, time, title });
        else await api('checkin', { tripId: state.trip.id, personName: state.myName, day, time, title });
        const d = await api('listcheckins', { tripId: state.trip.id, personName: state.myName });
        state.checkins = d.checkins || d.list || [];
        renderPlanSection();
        toast(done ? '已取消打卡' : '已打卡：到了');
      } catch (e) { toast(e.message || '打卡失败'); btn.disabled = false; }
    };
  });
}

function isCheckedIn(day, time, title) {
  return (state.checkins || []).some((c) =>
    Number(pick(c, 'day')) === Number(day) &&
    String(pick(c, 'time')) === String(time) &&
    String(pick(c, 'title')) === String(title));
}

function platformLinks(item) {
  const title = item.title || '';
  const p = item.sourcePlatform || '';
  const q = enc(title);
  const links = [];
  if (item.sourceUrl) links.push(`<a class="mini-link" href="${esc(item.sourceUrl)}" target="_blank" rel="noopener">来源页</a>`);
  const map = {
    '高德地图': `<a class="mini-link" href="https://www.amap.com/search?query=${q}" target="_blank" rel="noopener">高德搜索</a>`,
    '小红书': `<a class="mini-link" href="https://www.xiaohongshu.com/search_result?keyword=${q}" target="_blank" rel="noopener">小红书攻略</a>`,
    '美团': `<a class="mini-link" href="https://www.meituan.com/s/${q}" target="_blank" rel="noopener">美团搜索</a>`,
    '大众点评': `<a class="mini-link" href="https://www.dianping.com/search/keyword/1/0_${q}" target="_blank" rel="noopener">大众点评</a>`,
    '携程': `<a class="mini-link" href="https://hotels.ctrip.com/hotels/list?city=0&checkin=&checkout=&optionId=&optionType=City&directSearch=0&hotelIds=&hotelType=&priceRange=&hotelStar=&roomAmount=&hotelAddress=&hotelName=${q}" target="_blank" rel="noopener">携程看房价</a>`,
    '12306': `<a class="mini-link" href="https://www.12306.cn" target="_blank" rel="noopener">12306 查车次</a>`,
    '滴滴出行': `<a class="mini-link" href="https://common.diditaxi.com.cn/general/webEntry" target="_blank" rel="noopener">滴滴打车看预估价</a>`,
  };
  if (map[p]) links.push(map[p]);
  if (item.category === '交通') {
    if (!/12306/.test(p)) links.push(`<a class="mini-link" href="https://www.12306.cn" target="_blank" rel="noopener">12306 查车次</a>`);
    links.push(`<a class="mini-link" href="https://trains.ctrip.com" target="_blank" rel="noopener">携程火车票</a>`);
    links.push(`<a class="mini-link" href="https://common.diditaxi.com.cn/general/webEntry" target="_blank" rel="noopener">滴滴打车</a>`);
  }
  if (!map[p] && item.category !== '交通' && (item.category === '游览' || item.category === '餐饮' || item.category === '住宿')) {
    links.push(`<a class="mini-link" href="https://www.amap.com/search?query=${q}" target="_blank" rel="noopener">高德搜索</a>`);
  }
  return links.join('');
}

function dayHtml(day, di) {
  const items = day.items || [];
  const routeDay = state.route && state.route.days
    ? state.route.days.find((d) => Number(d.day) === Number(day.day)) : null;
  const legs = routeDay ? (routeDay.legs || []) : [];
  let html = `<div class="day-block" data-day="${day.day}">
    <div class="day-head"><h3>${esc(day.title || ('第 ' + day.day + ' 天'))}</h3>${day.weather ? `<div class="w">${esc(day.weather)}</div>` : ''}</div>
    <div class="day-map-slot" data-day-idx="${di}"></div>
    <div class="day-items">`;
  if (state.editPlan) {
    html += items.map((it, i) => `
      <div class="itinerary-item">
        <div class="i-head"><input data-edit-time="${di}-${i}" value="${esc(it.time || '')}" style="width:74px;">
        <input data-edit-title="${di}-${i}" value="${esc(it.title || '')}" style="flex:1; min-width:120px;"></div>
        <textarea data-edit-detail="${di}-${i}" style="margin-top:6px;">${esc(it.detail || '')}</textarea>
        <div style="display:flex; gap:8px; margin-top:6px;"><label style="flex:1;">费用（元）<input type="number" data-edit-cost="${di}-${i}" value="${it.cost || 0}"></label></div>
      </div>`).join('');
  } else {
    items.forEach((it, i) => {
      const done = isCheckedIn(day.day, it.time, it.title);
      const leg = legs[i];
      html += `
      <div class="itinerary-item">
        <div class="i-head">
          <span class="i-time">${esc(it.time || '')}</span>
          <span class="i-title">${esc(it.title || '')}</span>
          ${it.cost ? `<span class="i-cost">${money(it.cost)}</span>` : ''}
        </div>
        ${it.detail ? `<div class="i-detail">${esc(it.detail)}</div>` : ''}
        <div class="i-links">
          ${it.basis ? `<span class="stamp">${esc(it.basis)}</span>` : ''}
          ${platformLinks(it)}
          <button type="button" class="checkin-btn ${done ? 'done' : ''}" data-checkin="1" data-day="${day.day}" data-time="${esc(it.time || '')}" data-title="${esc(it.title || '')}" data-done="${done ? '1' : '0'}">${done ? '已打卡 · 取消' : '我到了'}</button>
        </div>
      </div>`;
      if (leg) {
        const dist = leg.straight ? '直线约 ' + (leg.distanceKm != null ? leg.distanceKm + ' 公里' : '') : '约 ' + (leg.distanceKm != null ? leg.distanceKm + ' 公里' : '');
        html += `
        <div class="leg-row">
          <div class="leg-line"><span class="leg-arrow">↓</span></div>
          <div class="leg-text">距下一站${esc(dist)} · 推荐${esc(leg.mode || '')} · 约 ${leg.minutes != null ? leg.minutes + ' 分钟' : '—'}
            <span class="leg-links">
              <a class="mini-link" href="https://www.amap.com/search?query=${enc(leg.to || '')}" target="_blank" rel="noopener">高德导航</a>
              ${/打车/.test(leg.mode || '') ? `<a class="mini-link" href="https://common.diditaxi.com.cn/general/webEntry" target="_blank" rel="noopener">滴滴打车</a>` : ''}
            </span>
          </div>
        </div>`;
      }
    });
  }
  html += '</div></div>';
  return html;
}

async function saveEditedPlan() {
  const plan = JSON.parse(JSON.stringify(state.trip.plan));
  $$('[data-edit-time]').forEach((inp) => {
    const [di, i] = inp.dataset.editTime.split('-').map(Number);
    if (plan.days[di] && plan.days[di].items[i]) plan.days[di].items[i].time = inp.value;
  });
  $$('[data-edit-title]').forEach((inp) => {
    const [di, i] = inp.dataset.editTitle.split('-').map(Number);
    if (plan.days[di] && plan.days[di].items[i]) plan.days[di].items[i].title = inp.value;
  });
  $$('[data-edit-detail]').forEach((inp) => {
    const [di, i] = inp.dataset.editDetail.split('-').map(Number);
    if (plan.days[di] && plan.days[di].items[i]) plan.days[di].items[i].detail = inp.value;
  });
  $$('[data-edit-cost]').forEach((inp) => {
    const [di, i] = inp.dataset.editCost.split('-').map(Number);
    if (plan.days[di] && plan.days[di].items[i]) plan.days[di].items[i].cost = Number(inp.value) || 0;
  });
  try {
    await api('saveplan', { id: state.trip.id, personName: state.myName, plan });
    state.trip.plan = plan;
    state.editPlan = false;
    toast('行程已保存');
    await reloadDetail();
  } catch (e) { toast(e.message || '保存失败'); }
}

/* ---------- 每日路线图（Leaflet + OSM） ---------- */
let leafletLoading = null;
function ensureLeaflet() {
  if (window.L) return Promise.resolve(true);
  if (leafletLoading) return leafletLoading;
  leafletLoading = new Promise((resolve) => {
    const s = document.createElement('script');
    s.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
    s.onload = () => resolve(!!window.L);
    s.onerror = () => resolve(false);
    document.head.appendChild(s);
    setTimeout(() => resolve(!!window.L), 8000);
  });
  return leafletLoading;
}
async function initDayMap(day, di) {
  const slot = $(`.day-map-slot[data-day-idx="${di}"]`);
  if (!slot) return;
  const routeDay = state.route && state.route.days
    ? state.route.days.find((d) => Number(d.day) === Number(day.day)) : null;
  const stops = routeDay ? (routeDay.stops || []).filter((s) => s.lat != null && s.lon != null) : [];
  const items = day.items || [];
  if (!stops.length) {
    // 无坐标：回退同序编号列表
    slot.innerHTML = items.length
      ? `<ol class="map-list">${items.map((it, i) => `<li><b>${i + 1}</b> ${esc(it.title || '')}</li>`).join('')}</ol>`
      : '';
    return;
  }
  const ok = await ensureLeaflet();
  if (!ok || !window.L) {
    slot.innerHTML = `<ol class="map-list">${stops.map((s, i) => `<li><b>${i + 1}</b> ${esc(s.shortName || s.title || '')}</li>`).join('')}</ol>`;
    return;
  }
  const mapId = 'day-map-' + day.day + '-' + di;
  slot.innerHTML = `<div class="day-map" id="${mapId}"></div>
    <ol class="map-list">${stops.map((s, i) => `<li><b>${i + 1}</b> ${esc(s.shortName || s.title || '')}</li>`).join('')}</ol>`;
  try {
    const map = L.map(mapId, { scrollWheelZoom: false, attributionControl: true });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap',
    }).addTo(map);
    const latlngs = [];
    stops.forEach((s, i) => {
      const icon = L.divIcon({
        className: '', html: `<span class="map-pin"><span class="n">${i + 1}</span>${esc(s.shortName || s.title || '')}</span>`,
        iconSize: null, iconAnchor: [20, 14],
      });
      L.marker([s.lat, s.lon], { icon }).addTo(map);
      latlngs.push([s.lat, s.lon]);
    });
    if (latlngs.length > 1) L.polyline(latlngs, { color: '#B93A32', weight: 2, dashArray: '5 5' }).addTo(map);
    if (latlngs.length === 1) map.setView(latlngs[0], 14);
    else map.fitBounds(L.latLngBounds(latlngs).pad(0.18));
    setTimeout(() => map.invalidateSize(), 120);
  } catch (e) {
    slot.innerHTML = `<ol class="map-list">${stops.map((s, i) => `<li><b>${i + 1}</b> ${esc(s.shortName || s.title || '')}</li>`).join('')}</ol>`;
  }
}

/* ---------- 地点清单三桶 ---------- */
function renderPlacesSection() {
  const slot = $('#places-slot');
  if (!slot || !state.trip) return;
  const bucketHtml = (key, label, hint) => `
      <div class="dropzone" data-bucket="${key}">
        <h4>${label} <span class="small" id="count-${key}"></span></h4>
        <div class="dz-hint-text">${hint}</div>
        <div id="bucket-${key}"></div>
      </div>`;
  const suggestLabel = state.picks.length ? '再推荐一批' : 'AI 按分类推荐地点';
  slot.innerHTML = `
  <div class="card">
    <div class="rail"><i></i><i></i><i></i></div>
    <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
      <h2>地点清单</h2>
      <button class="btn btn-primary btn-sm" id="btn-suggest">${suggestLabel}</button>
    </div>
    <details class="fold"><summary>怎么用</summary><div class="body"><p>AI 按景点、美食、住宿、购物、体验五类推荐地点，先都在候选里；铁定要去的点卡片上的「必须去」，有点心动的点「选去」，生成行程时会优先安排。</p></div></details>
    <div id="suggest-slot"></div>
    <div class="bucket-top">
      ${bucketHtml('must', '必须去', '生成行程时一定会排进去')}
      ${bucketHtml('consider', '选去', '优先安排，排不下会说明取舍')}
    </div>
    ${bucketHtml('pool', '候选地点', 'AI 按分类推荐的先都在这里，慢慢挑')}
    <div class="add-place-row">
      <input id="add-name" placeholder="比如：夫子庙" aria-label="自己加一个地点">
      <select id="add-cat" aria-label="分类">${PLACE_CATS.map((c) => `<option>${c}</option>`).join('')}</select>
      <select id="add-bucket" aria-label="放到"><option value="pool">候选地点</option><option value="must">必须去</option><option value="consider">选去</option></select>
      <button class="btn btn-primary btn-sm" id="btn-add-place">＋ 添加</button>
    </div>
    <div class="hint err hidden" id="add-place-error">先写下地点名字</div>
  </div>`;
  renderBuckets();
  $('#btn-suggest').onclick = onSuggestPlaces;
  $('#btn-add-place').onclick = async () => {
    const name = $('#add-name').value.trim();
    const errEl = $('#add-place-error');
    if (!name) { if (errEl) errEl.classList.remove('hidden'); $('#add-name').focus(); return; }
    if (errEl) errEl.classList.add('hidden');
    try {
      await api('addplacepick', {
        tripId: state.trip.id, personName: state.myName, name,
        category: $('#add-cat').value, highlight: '',
        bucket: $('#add-bucket').value,
      });
      toast('已添加');
      await refreshPicksOnly();
    } catch (e) { toast(e.message || '添加失败'); }
  };
}
const BUCKET_EMPTY = {
  must: '还没有，点候选地点卡片上的「必须去」加进来',
  consider: '有点心动、还没定的先放这里',
  pool: '还没有候选地点，点上面按钮让 AI 按分类推荐一批',
};
function renderBuckets() {
  ['pool', 'must', 'consider'].forEach((key) => {
    const list = state.picks.filter((p) => p.bucket === key);
    const box = $('#bucket-' + key);
    if (!box) return;
    const cnt = $('#count-' + key);
    if (cnt) cnt.textContent = list.length ? '（' + list.length + '）' : '';
    box.innerHTML = list.length ? list.map((p) => `
      <div class="place-card" data-pick-id="${p.id}">
        <div class="pname">${esc(p.name)} <span class="cat-tag">${esc(p.category)}</span></div>
        ${p.highlight ? `<div class="phl">${esc(p.highlight)}</div>` : ''}
        ${p.basis ? `<div class="pbasis">${esc(p.basis)}</div>` : ''}
        <div class="pfoot">
          ${p.sourcePlatform ? `<span class="stamp">${esc(p.sourcePlatform)}</span>` : ''}
          ${p.sourceUrl ? `<a class="mini-link" href="${esc(p.sourceUrl)}" target="_blank" rel="noopener">来源页</a>` : ''}
          ${['pool', 'must', 'consider'].filter((b) => b !== key).map((b) =>
            `<button type="button" class="btn btn-sm" data-to="${b}">${b === 'must' ? '必须去' : b === 'consider' ? '选去' : '候选地点'}</button>`).join('')}
          <button type="button" class="btn btn-sm btn-danger" data-del="1">删除</button>
        </div>
      </div>`).join('') : '<div class="dz-hint">' + BUCKET_EMPTY[key] + '</div>';
    $$('.place-card', box).forEach((el) => {
      const p = state.picks.find((x) => x.id === Number(el.dataset.pickId));
      if (!p) return;
      $$('[data-to]', el).forEach((b) => { b.onclick = () => movePick(p, b.dataset.to); });
      const del = $('[data-del]', el);
      if (del) del.onclick = async () => {
        try { await api('deleteplacepick', { id: p.id, personName: state.myName }); await refreshPicksOnly(); } catch (e) { toast(e.message); }
      };
    });
  });
}
async function movePick(p, bucket) {
  if (p.bucket === bucket) return;
  try {
    await api('setplacebucket', { id: p.id, bucket, personName: state.myName });
    p.bucket = bucket;
    renderBuckets();
  } catch (e) { toast(e.message || '移动失败'); }
}
async function refreshPicksOnly() {
  try {
    const d = await api('listplacepicks', { tripId: state.trip.id, personName: state.myName });
    state.picks = (d.picks || d.places || d.list || []).map(normPick);
    renderBuckets();
  } catch (e) { toast(e.message); }
}
async function onSuggestPlaces() {
  const slot = $('#suggest-slot');
  const btn = $('#btn-suggest');
  btn.disabled = true; btn.textContent = '搜索中…';
  if (slot) slot.innerHTML = '<div class="sub">正在按分类直接搜索目的地并行取证…</div>';
  try {
    const data = await api('suggestplaces', { tripId: state.trip.id, personName: state.myName });
    const added = data.added || data.count || 0;
    toast(added ? '已加入候选池 ' + added + ' 个' : '没有找到新地点');
    await refreshPicksOnly();
    if (slot) slot.innerHTML = '';
  } catch (e) {
    if (slot) slot.innerHTML = '<div class="hint err">' + esc(e.message || '推荐失败') + '</div>';
  } finally {
    btn.disabled = false; btn.textContent = state.picks.length ? '再推荐一批' : 'AI 按分类推荐地点';
  }
}

/* ---------- 同行者想法 ---------- */
function renderWishesSection() {
  const slot = $('#wishes-slot');
  if (!slot || !state.trip) return;
  const editing = state.wishEditingId != null
    ? state.wishes.find((w) => w.id === state.wishEditingId) : null;
  const showForm = state.wishFormOpen || !!editing;
  slot.innerHTML = `
  <div class="card">
    <div class="rail"><i></i><i></i><i></i></div>
    <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
      <h2>一起规划 · 同行者想法</h2>
      <span class="small">${state.wishes.length} 人已提交 · 实时同步</span>
      <button class="btn btn-sm" id="wish-toggle">${showForm ? '收起' : '＋ 提交我的想法'}</button>
    </div>
    <details class="fold"><summary>说明</summary><div class="body"><p>每个人想去哪、想怎么玩，都写在这里；规划时会把大家的想法都考虑进去。</p></div></details>
    <div id="wish-form-wrap" class="${showForm ? '' : 'hidden'}">
    <form id="wish-form">
      <div class="form-grid">
        <div class="field"><label>我是谁 <span class="req">*</span></label><input id="w-name" placeholder="名字或昵称" value="${esc(editing ? editing.personName : state.myName)}"></div>
        <div class="field"><label>预算上限（元）</label><input id="w-cap" type="number" min="0" value="${editing && editing.budgetCap != null ? esc(editing.budgetCap) : ''}"></div>
        <div class="field full"><label>想去的地方</label><input id="w-places" placeholder="如：西湖、灵隐寺" value="${esc(editing ? editing.wantPlaces : '')}"></div>
        <div class="field full"><label>必玩的点</label><input id="w-play" placeholder="如：一定要看日出" value="${esc(editing ? editing.mustPlay : '')}"></div>
        <div class="field"><label>节奏</label><select id="w-pace"><option value="">不限</option>${['轻松', '适中', '紧凑'].map((p) => `<option ${editing && editing.pace === p ? 'selected' : ''}>${p}</option>`).join('')}</select></div>
        <div class="field"><label>饮食</label><input id="w-diet" placeholder="如：不吃辣、素食" value="${esc(editing ? editing.diet : '')}"></div>
        <div class="field full"><label>交通接受度</label><input id="w-transport" placeholder="如：不坐夜班车、能接受 2 小时车程" value="${esc(editing ? editing.transportOk : '')}"></div>
        <div class="field full"><label>时间限制</label><input id="w-time" placeholder="如：每天 10 点后才出门" value="${esc(editing ? editing.timeLimits : '')}"></div>
        <div class="field full"><label>备注</label><textarea id="w-notes">${esc(editing ? editing.notes : '')}</textarea></div>
      </div>
      <div class="btn-row">
        <button type="submit" class="btn btn-primary">${editing ? '保存修改' : '提交想法'}</button>
        ${editing ? '<button type="button" class="btn" id="w-cancel">取消编辑</button>' : ''}
      </div>
      <div class="hint err hidden" id="wish-error"></div>
    </form>
    </div>
    <div id="wish-list" class="mt12">
      ${state.wishes.length ? state.wishes.map((w) => `
        <div class="wish-card">
          <h4>${esc(w.personName)}
            <span><button class="linkbtn" data-edit-wish="${w.id}">编辑</button>
            <button class="linkbtn muted" data-del-wish="${w.id}">删除</button></span>
          </h4>
          ${w.wantPlaces ? `<div class="wrow"><b>想去：</b>${esc(w.wantPlaces)}</div>` : ''}
          ${w.mustPlay ? `<div class="wrow"><b>必玩：</b>${esc(w.mustPlay)}</div>` : ''}
          ${w.budgetCap != null ? `<div class="wrow"><b>预算上限：</b>${money(w.budgetCap)}</div>` : ''}
          ${w.pace ? `<div class="wrow"><b>节奏：</b>${esc(w.pace)}</div>` : ''}
          ${w.diet ? `<div class="wrow"><b>饮食：</b>${esc(w.diet)}</div>` : ''}
          ${w.transportOk ? `<div class="wrow"><b>交通：</b>${esc(w.transportOk)}</div>` : ''}
          ${w.timeLimits ? `<div class="wrow"><b>时间：</b>${esc(w.timeLimits)}</div>` : ''}
          ${w.notes ? `<div class="wrow"><b>备注：</b>${esc(w.notes)}</div>` : ''}
        </div>`).join('') : '<div class="slot dashed">还没有人提交想法。把应用分享给同行的人，每人填一份，规划时就不会漏掉谁。</div>'}
    </div>
  </div>`;
  $('#wish-toggle').onclick = () => {
    state.wishFormOpen = !state.wishFormOpen;
    if (!state.wishFormOpen) state.wishEditingId = null;
    renderWishesSection();
  };
  $('#wish-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('#wish-error');
    errEl.classList.add('hidden');
    const personName = $('#w-name').value.trim();
    if (!personName) { errEl.textContent = '先写上是谁的想法（名字或昵称）'; errEl.classList.remove('hidden'); return; }
    const payload = {
      tripId: state.trip.id, personName,
      wantPlaces: $('#w-places').value.trim(), mustPlay: $('#w-play').value.trim(),
      budgetCap: $('#w-cap').value === '' ? null : Number($('#w-cap').value),
      pace: $('#w-pace').value, diet: $('#w-diet').value.trim(),
      transportOk: $('#w-transport').value.trim(), timeLimits: $('#w-time').value.trim(),
      notes: $('#w-notes').value.trim(),
    };
    try {
      if (editing) await api('updatewish', Object.assign({ id: editing.id }, payload));
      else await api('addwish', payload);
      state.myName = personName;
      localStorage.setItem('tp_my_name', personName);
      state.wishEditingId = null;
      state.wishFormOpen = false;
      const d = await api('listwishes', { tripId: state.trip.id, personName: state.myName });
      state.wishes = (d.wishes || d.list || []).map(normWish);
      renderWishesSection();
      toast(editing ? '想法已更新' : '想法已提交');
    } catch (err) { errEl.textContent = err.message || '提交失败'; errEl.classList.remove('hidden'); }
  });
  const cancelBtn = $('#w-cancel');
  if (cancelBtn) cancelBtn.onclick = () => { state.wishEditingId = null; state.wishFormOpen = false; renderWishesSection(); };
  $$('[data-edit-wish]', slot).forEach((b) => { b.onclick = () => { state.wishEditingId = Number(b.dataset.editWish); renderWishesSection(); $('#wishes-slot').scrollIntoView({ behavior: 'smooth' }); }; });
  $$('[data-del-wish]', slot).forEach((b) => {
    b.onclick = async () => {
      if (!confirm('删除这条想法？')) return;
      try {
        await api('deletewish', { id: Number(b.dataset.delWish), personName: state.myName });
        const d = await api('listwishes', { tripId: state.trip.id, personName: state.myName });
        state.wishes = (d.wishes || d.list || []).map(normWish);
        renderWishesSection();
      } catch (e) { toast(e.message); }
    };
  });
}

/* ---------- 规划师悬浮图标 ---------- */
const QUICK_SUGGESTIONS = [
  '第二天轻松一点',
  '预算再省一点',
  '下雨那天换成室内安排',
  '换个位置更方便的酒店',
];
function mountFab() {
  const root = $('#fab-root');
  if (!root || !state.trip) return;
  root.innerHTML = `
    <button id="fab" type="button"><span class="fab-ico">✦</span>规划师</button>
    <div id="fab-panel">
      <div class="fp-head"><h3>规划师</h3><button class="btn btn-sm btn-ghost" id="fab-close">收起</button></div>
      <div class="fp-body" id="fab-body"></div>
      <div class="fp-foot">
        <input id="fab-input" placeholder="说说想怎么改…" autocomplete="off">
        <button class="btn btn-primary btn-sm" id="fab-send">发送</button>
      </div>
    </div>`;
  const fab = $('#fab');
  const panel = $('#fab-panel');
  // 恢复拖动位置
  try {
    const pos = JSON.parse(localStorage.getItem('tp_fab_pos') || 'null');
    if (pos && typeof pos.right === 'number' && typeof pos.bottom === 'number') {
      fab.style.right = Math.max(8, pos.right) + 'px';
      fab.style.bottom = Math.max(8, pos.bottom) + 'px';
      panel.style.right = Math.max(8, pos.right) + 'px';
      panel.style.bottom = (Math.max(8, pos.bottom) + 58) + 'px';
    }
  } catch (e) {}
  // 拖动（点按与拖动区分）
  let startX = 0, startY = 0, startR = 0, startB = 0, moved = false;
  fab.addEventListener('pointerdown', (e) => {
    startX = e.clientX; startY = e.clientY; moved = false;
    const r = fab.getBoundingClientRect();
    startR = window.innerWidth - r.right; startB = window.innerHeight - r.bottom;
    const move = (ev) => {
      const dx = ev.clientX - startX, dy = ev.clientY - startY;
      if (Math.hypot(dx, dy) > 6) moved = true;
      if (!moved) return;
      const nr = Math.min(Math.max(8, startR - dx), window.innerWidth - r.width - 8);
      const nb = Math.min(Math.max(8, startB - dy), window.innerHeight - r.height - 8);
      fab.style.right = nr + 'px'; fab.style.bottom = nb + 'px';
      panel.style.right = nr + 'px'; panel.style.bottom = (nb + 58) + 'px';
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      if (moved) {
        const r2 = fab.getBoundingClientRect();
        localStorage.setItem('tp_fab_pos', JSON.stringify({
          right: Math.round(window.innerWidth - r2.right),
          bottom: Math.round(window.innerHeight - r2.bottom),
        }));
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
  fab.addEventListener('click', () => {
    if (moved) return;
    panel.classList.toggle('open');
    if (panel.classList.contains('open')) renderFabChat();
  });
  $('#fab-close').onclick = () => panel.classList.remove('open');
  $('#fab-send').onclick = sendFabInstruction;
  $('#fab-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendFabInstruction(); });
  renderFabChat();

  function renderFabChat() {
    const body = $('#fab-body');
    if (!body) return;
    const chat = state.trip.chat || [];
    body.innerHTML = `
      ${chat.length ? chat.map((m) => `
        <div class="chat-msg ${m.role === 'user' ? 'user' : 'assistant'}">
          <div class="who">${m.role === 'user' ? '我' : '规划师'}</div>
          <div>${esc(m.text || '')}</div>
        </div>`).join('') : '<div class="small">想改行程就直接说，规划师会按你的意思重新排。</div>'}
      <div class="quick-row">${QUICK_SUGGESTIONS.map((s) => `<button type="button" data-quick="${esc(s)}">${esc(s)}</button>`).join('')}</div>`;
    $$('[data-quick]', body).forEach((b) => { b.onclick = () => { $('#fab-input').value = b.dataset.quick; sendFabInstruction(); }; });
    body.scrollTop = body.scrollHeight;
  }
  async function sendFabInstruction() {
    const input = $('#fab-input');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    const btn = $('#fab-send');
    btn.disabled = true; btn.textContent = '调整中…';
    try {
      const data = await api('adjustplan', { id: state.trip.id, personName: state.myName, instruction: text });
      if (data.plan) state.trip.plan = parseJson(data.plan, data.plan);
      const d = await api('listtrips', { personName: state.myName });
      const raw = d.trips || d.list || [];
      const fresh = raw.map(normTrip).find((x) => x.id === state.trip.id);
      if (fresh) { state.trip.chat = fresh.chat; if (fresh.plan) state.trip.plan = fresh.plan; }
      renderFabChat();
      renderPlanSection();
      toast('行程已调整');
    } catch (e) {
      toast(e.message || '调整失败');
      renderFabChat();
    } finally {
      btn.disabled = false; btn.textContent = '发送';
    }
  }
}

/* ---------- 设置页 ---------- */
const MODEL_PRESETS = {
  deepseek: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', label: 'DeepSeek' },
  freecenter: { baseUrl: 'https://ttksdhz.fnos.net/app/mian-fei-api-zhong-xin/v1', model: 'zhipu-glm-4.7-flash', label: '免费 API 中心' },
};
const REMINDER_ITEMS = [
  ['departure', '出发提醒'], ['transport', '交通提醒'], ['hotel', '住宿提醒'],
  ['meals', '餐饮提醒'], ['meetup', '集合提醒'], ['arrival', '到达提醒'], ['deviation', '偏离提醒'],
];
let settingsDirty = false;
let settingsData = null;
let reminderData = null;

function markDirty() {
  if (settingsDirty) return;
  settingsDirty = true;
  const bar = $('#dirty-bar');
  if (bar) bar.classList.remove('hidden');
}
function normSettings(s) {
  if (!s) return s;
  const has = (v) => v === true || (typeof v === 'string' && v.length > 0);
  s.baseUrl = s.baseUrl || s.base_url || '';
  s.model = s.model || '';
  s.hasApiKey = has(s.hasApiKey ?? s.has_api_key) || !!s.apiKeyMask;
  s.apiKeyMask = s.apiKeyMask || s.api_key_mask || '';
  s.barkServer = s.barkServer || s.bark_server || '';
  s.hasBarkKey = has(s.hasBarkKey ?? s.has_bark_key) || !!s.barkKeyMask;
  s.barkKeyMask = s.barkKeyMask || s.bark_key_mask || '';
  s.ntfyServer = s.ntfyServer || s.ntfy_server || '';
  s.hasNtfyTopic = has(s.hasNtfyTopic ?? s.has_ntfy_topic) || !!s.ntfyTopicMask;
  s.ntfyTopicMask = s.ntfyTopicMask || s.ntfy_topic_mask || '';
  s.onebotUrl = s.onebotUrl || s.onebot_url || '';
  s.hasOnebotToken = has(s.hasOnebotToken ?? s.has_onebot_token) || !!s.onebotTokenMask;
  s.onebotTokenMask = s.onebotTokenMask || s.onebot_token_mask || '';
  s.qqGroupId = s.qqGroupId || s.qq_group_id || '';
  s.pushChannel = s.pushChannel || s.push_channel || 'bark';
  s.qweatherHost = s.qweatherHost || s.qweather_host || '';
  s.hasQweatherKey = has(s.hasQweatherKey ?? s.has_qweather_key) || !!s.qweatherKeyMask;
  s.qweatherKeyMask = s.qweatherKeyMask || s.qweather_key_mask || '';
  s.palette = s.palette || 'RL-01';
  return s;
}
async function renderSettings(app) {
  settingsDirty = false;
  app.innerHTML = '<div class="loading">正在读取设置…</div>';
  try {
    const [s, r] = await Promise.all([
      api('getsettings').then(normSettings),
      api('getremindersettings').catch(() => null),
    ]);
    settingsData = s;
    reminderData = r || { master: true, departure: true, transport: true, hotel: true, meals: true, meetup: true, arrival: true, deviation: true };
  } catch (e) {
    app.innerHTML = '<div class="error-box">读取失败，请下拉重试或稍后再打开</div><div class="center"><button class="btn" onclick="location.hash=\'\'">← 返回首页</button></div>';
    return;
  }
  const s = settingsData;
  const palette = s.palette || localStorage.getItem('tp_palette') || 'RL-01';
  applyPalette(palette);
  // 子路径支持：上报地址跟随应用所在的根路径（根路径 ''，/travel 下为 '/travel'）
  const basePath = location.pathname.replace(/\/[^/]*$/, '');
  const reportUrl = location.origin + basePath + '/api/reportlocation';
  const pushChannel = s.pushChannel || 'bark';

  app.innerHTML = `
  <header class="topbar">
    <button class="btn btn-ghost" id="btn-settings-back">← 返回</button>
    <h1 style="font-size:20px;">设置</h1>
  </header>
  <div class="sticky-bar hidden" id="dirty-bar">
    <span>有未保存的更改</span>
    <button class="btn btn-sm" id="btn-save-top">保存设置</button>
  </div>

  <section class="settings-sec">
    <h2>主题配色</h2>
    <div class="palette-row" id="palette-row">
      ${[['RL-01', '月牙白', ['#F3F1E8', '#B93A32', '#74B8AE']], ['RL-02', '深空', ['#111317', '#D6493F', '#7EC5BA']], ['RL-03', '莱茵', ['#EEEAE0', '#C4452B', '#5E9B8F']], ['RL-04', '静夜', ['#0E1217', '#74B8AE', '#EBB04C']], ['AUTO', '昼夜自动', ['#F3F1E8', '#111317', '#B93A32']]].map(([v, name, cols]) => `
        <button type="button" class="palette-opt ${palette === v ? 'on' : ''}" data-palette="${v}">
          <span class="sw">${cols.map((c) => `<i style="background:${c}"></i>`).join('')}</span>${name}
        </button>`).join('')}
    </div>
  </section>

  <section class="settings-sec">
    <h2>模型设置</h2>
    <p class="sec-note">推理、筛选和调整都由这个模型完成，OpenAI 兼容 POST /chat/completions；Key 只存应用存储、永不显示明文。不填则无法生成，请填入你的 Key。</p>
    <div class="radio-row" id="preset-row">
      ${Object.entries(MODEL_PRESETS).map(([k, p]) => {
        const active = (s.baseUrl || '').includes(k === 'deepseek' ? 'deepseek' : 'fnos.net');
        return `<div class="radio-card ${active ? 'on' : ''}" data-preset="${k}" role="button" tabindex="0">
          <b>${p.label}</b>
          <span class="mono">${esc(p.baseUrl)}<br>${esc(p.model)}</span>
        </div>`;
      }).join('')}
    </div>
    <div class="field mt12"><label>Base URL</label><input id="set-base" value="${esc(s.baseUrl || '')}"></div>
    <div class="field"><label>模型名</label><input id="set-model" value="${esc(s.model || '')}"></div>
    <div class="field"><label>API Key</label>
      <input id="set-key" type="password" placeholder="${s.hasApiKey ? '已保存 ' + esc(s.apiKeyMask || '••••') + '，留空不改' : '未保存，粘贴你的 Key'}">
      ${s.hasApiKey ? '<button type="button" class="linkbtn" id="btn-clear-key">清除已保存的 Key</button>' : ''}
    </div>
    <div class="btn-row">
      <button class="btn btn-primary" id="btn-save-settings">保存设置</button>
      <button class="btn" id="btn-test-model">测试连接</button>
    </div>
    <p class="small">测试的是已保存的配置，改完先保存再测试。</p>
    <div id="model-test-result"></div>
  </section>

  <section class="settings-sec">
    <h2>WEATHER // 天气数据源</h2>
    <p class="sec-note">和风天气控制台创建项目后，把该项目的专属 API Host 和 API Key 都填进来（两项缺一不可），没填时继续用 Open-Meteo，并在天气条上注明来源。</p>
    <div class="field"><label>和风天气 API Host</label><input id="set-qhost" placeholder="形如 xxxx.re.qweatherapi.com" value="${esc(s.qweatherHost || '')}"></div>
    <div class="field"><label>和风天气 API Key</label>
      <input id="set-qkey" type="password" placeholder="${s.hasQweatherKey ? '已保存 ' + esc(s.qweatherKeyMask || '••••') + '，留空不改' : '未保存'}">
      ${s.hasQweatherKey ? '<button type="button" class="linkbtn" id="btn-clear-qkey">清除已保存的和风 Key</button>' : ''}
    </div>
    <div class="btn-row"><button class="btn" id="btn-test-qweather">测试和风连接</button></div>
    <p class="small">测的是已保存的 Host 和 Key，改完先保存再测；会依次实测城市查询、7 天预报、30 天预报。</p>
    <div id="qweather-result"></div>
  </section>

  <section class="settings-sec">
    <h2>PUSH // 推送通道（三选一）</h2>
    <div class="radio-row" id="push-row">
      <div class="radio-card ${pushChannel === 'bark' ? 'on' : ''}" data-push="bark" role="button" tabindex="0"><b>Bark（iPhone）</b><span class="mono">api.day.app</span></div>
      <div class="radio-card ${pushChannel === 'ntfy' ? 'on' : ''}" data-push="ntfy" role="button" tabindex="0"><b>ntfy（安卓）</b><span class="mono">ntfy.sh</span></div>
      <div class="radio-card ${pushChannel === 'qq' ? 'on' : ''}" data-push="qq" role="button" tabindex="0"><b>QQ 群（机器人）</b><span class="mono">OneBot / NapCat</span></div>
    </div>
    <div id="push-fields" class="mt12"></div>
    <div class="btn-row"><button class="btn" id="btn-test-push">测试推送</button></div>
    <p class="small">QQ bot 只用于发送信息，建议用小号，有封号风险。</p>
    <div id="push-test-result"></div>
  </section>

  <section class="settings-sec">
    <h2>提醒开关</h2>
    <p class="sec-note">每 10 分钟跑一次提醒检查，也可手动触发。</p>
    <div class="switch-row">
      <div><div class="s-label">总开关</div><div class="s-note">关闭后所有提醒都不发</div></div>
      <label class="switch"><input type="checkbox" id="rem-master" ${reminderData.master ? 'checked' : ''}><span class="track"></span></label>
    </div>
    ${REMINDER_ITEMS.map(([k, name]) => `
      <div class="switch-row">
        <div><div class="s-label">${name}</div></div>
        <label class="switch"><input type="checkbox" id="rem-${k}" ${reminderData[k] ? 'checked' : ''}><span class="track"></span></label>
      </div>`).join('')}
    <div class="btn-row">
      <button class="btn" id="btn-save-reminders">保存提醒开关</button>
      <button class="btn" id="btn-run-reminders">手动触发一次提醒检查</button>
    </div>
    <div id="reminder-result" class="small"></div>
  </section>

  <section class="settings-sec">
    <h2>位置上报</h2>
    <p class="sec-note">上报地址：<span class="mono">${esc(reportUrl)}</span>。什么都不想装也行：只开时间提醒，配合行程里的「我到了」手动打卡即可。</p>
    <details class="fold"><summary>iOS 快捷指令</summary><div class="body">
      <p>在「快捷指令」里新建自动化：到达 / 离开某地，或定时运行，执行「获取当前位置」→「获取 URL 内容」（POST 到上报地址，JSON 含 lat、lon、deviceName）。</p>
      <pre class="code">{"lat": 32.39, "lon": 119.42, "deviceName": "iPhone", "accuracy": 10}</pre>
    </div></details>
    <details class="fold"><summary>OwnTracks / 通用 HTTP POST JSON 模板</summary><div class="body">
      <p>OwnTracks 的 HTTP 模式填上报地址；或任何能发 POST 的工具用下面这个模板。</p>
      <pre class="code">POST ${esc(reportUrl)}
Content-Type: application/json

{"lat": 32.39, "lon": 119.42, "deviceName": "手机", "accuracy": 10, "at": "2026-12-07T10:00:00+08:00"}</pre>
      <div class="copy-row"><button class="btn btn-sm" id="copy-http">复制模板</button></div>
    </div></details>
    <details class="fold"><summary>Home Assistant 伴侣应用 YAML 配置</summary><div class="body">
      <p>在 configuration.yaml 里加一个 REST 命令，出行时由自动化调用。</p>
      <pre class="code">rest_command:
  report_trip_location:
    url: "${esc(reportUrl)}"
    method: POST
    content_type: "application/json"
    payload: '{"lat": {{ states("sensor.phone_latitude") }}, "lon": {{ states("sensor.phone_longitude") }}, "deviceName": "HA 手机"}'</pre>
      <div class="copy-row"><button class="btn btn-sm" id="copy-yaml">复制配置</button></div>
    </div></details>
  </section>

  <section class="settings-sec">
    <h2>应用更新</h2>
    <p class="sec-note">新版本发布到云端后，应用会每 6 小时自动检查一次并更新；也可以点下面的按钮立即检查一次。更新前会自动备份，失败会回滚。</p>
    <div class="kv"><span>当前版本</span><span id="upd-current">…</span></div>
    <div class="kv"><span>云端版本</span><span id="upd-remote">…</span></div>
    <div class="kv"><span>上次检查</span><span id="upd-last">…</span></div>
    <div class="kv"><span>状态</span><span id="upd-state">…</span></div>
    <div class="btn-row"><button class="btn" id="btn-check-update">检查更新</button></div>
    <div id="update-result" class="small"></div>
  </section>`;

  // --- 绑定 ---
  let clearKey = false, clearQweatherKey = false;
  let selectedPush = pushChannel;

  function renderPushFields() {
    const host = $('#push-fields');
    if (!host) return;
    if (selectedPush === 'bark') {
      host.innerHTML = `
        <div class="field"><label>Bark 服务器地址</label><input id="set-bark-server" value="${esc(s.barkServer || 'https://api.day.app')}"></div>
        <div class="field"><label>Bark 设备 Key</label><input id="set-bark-key" type="password" placeholder="${s.hasBarkKey ? '已保存 ' + esc(s.barkKeyMask || '••••') + '，留空不改' : '粘贴 Bark 设备 Key'}">
        ${s.hasBarkKey ? '<button type="button" class="linkbtn" id="btn-clear-bark">清除已保存的 Bark Key</button>' : ''}</div>`;
    } else if (selectedPush === 'ntfy') {
      host.innerHTML = `
        <div class="field"><label>ntfy 服务器地址</label><input id="set-ntfy-server" value="${esc(s.ntfyServer || 'https://ntfy.sh')}"></div>
        <div class="field"><label>ntfy 主题</label><input id="set-ntfy-topic" type="password" placeholder="${s.hasNtfyTopic ? '已保存 ' + esc(s.ntfyTopicMask || '••••') + '，留空不改' : '填一个主题名'}">
        <div class="hint">主题名相当于密码，别用容易猜到的词。</div>
        ${s.hasNtfyTopic ? '<button type="button" class="linkbtn" id="btn-clear-ntfy">清除已保存的主题</button>' : ''}</div>`;
    } else {
      host.innerHTML = `
        <div class="field"><label>OneBot 地址（NapCat HTTP 接口）</label><input id="set-onebot-url" placeholder="如 http://192.168.0.108:3000" value="${esc(s.onebotUrl || '')}"></div>
        <div class="field"><label>OneBot Token</label><input id="set-onebot-token" type="password" placeholder="${s.hasOnebotToken ? '已保存 ' + esc(s.onebotTokenMask || '••••') + '，留空不改' : '未保存'}">
        ${s.hasOnebotToken ? '<button type="button" class="linkbtn" id="btn-clear-onebot">清除已保存的 Token</button>' : ''}</div>
        <div class="field"><label>监听群号</label><input id="set-qq-group" value="${esc(s.qqGroupId || '')}"></div>`;
    }
    $$('#push-fields input').forEach((inp) => inp.addEventListener('input', markDirty));
    const bindClear = (id, fn) => { const b = $(id); if (b) b.onclick = fn; };
    bindClear('#btn-clear-bark', () => { settingsData.clearBarkKey = true; markDirty(); toast('保存后生效：清除 Bark Key'); });
    bindClear('#btn-clear-ntfy', () => { settingsData.clearNtfyTopic = true; markDirty(); toast('保存后生效：清除 ntfy 主题'); });
    bindClear('#btn-clear-onebot', () => { settingsData.clearOnebotToken = true; markDirty(); toast('保存后生效：清除 OneBot Token'); });
  }
  renderPushFields();

  $$('#palette-row .palette-opt').forEach((b) => {
    b.onclick = () => {
      $$('#palette-row .palette-opt').forEach((x) => x.classList.remove('on'));
      b.classList.add('on');
      applyPalette(b.dataset.palette);
      localStorage.setItem('tp_palette', b.dataset.palette);
      markDirty();
    };
  });
  $$('#preset-row .radio-card').forEach((card) => {
    card.onclick = () => {
      $$('#preset-row .radio-card').forEach((x) => x.classList.remove('on'));
      card.classList.add('on');
      const p = MODEL_PRESETS[card.dataset.preset];
      const baseEl = $('#set-base'), modelEl = $('#set-model');
      // 只填仍是默认值的字段，不覆盖用户改过的自定义地址
      const curBase = baseEl.value.trim();
      const isDefaultBase = Object.values(MODEL_PRESETS).some((x) => x.baseUrl === curBase) || curBase === '';
      if (isDefaultBase) baseEl.value = p.baseUrl;
      const curModel = modelEl.value.trim();
      const isDefaultModel = Object.values(MODEL_PRESETS).some((x) => x.model === curModel) || curModel === '';
      if (isDefaultModel) modelEl.value = p.model;
      markDirty();
    };
  });
  $$('#push-row .radio-card').forEach((card) => {
    card.onclick = () => {
      $$('#push-row .radio-card').forEach((x) => x.classList.remove('on'));
      card.classList.add('on');
      selectedPush = card.dataset.push;
      renderPushFields();
      markDirty();
    };
  });
  $$('#set-base, #set-model, #set-key, #set-qhost, #set-qkey').forEach((inp) => inp.addEventListener('input', markDirty));
  const clearKeyBtn = $('#btn-clear-key');
  if (clearKeyBtn) clearKeyBtn.onclick = () => { clearKey = true; $('#set-key').value = ''; markDirty(); toast('保存后生效：清除 API Key'); };
  const clearQBtn = $('#btn-clear-qkey');
  if (clearQBtn) clearQBtn.onclick = () => { clearQweatherKey = true; $('#set-qkey').value = ''; markDirty(); toast('保存后生效：清除和风 Key'); };

  async function saveAllSettings() {
    const palette = ($('.palette-opt.on', $('#palette-row')) || {}).dataset?.palette || 'RL-01';
    const payload = {
      baseUrl: $('#set-base').value.trim(),
      model: $('#set-model').value.trim(),
      apiKey: $('#set-key').value,
      clearKey,
      barkServer: ($('#set-bark-server') || {}).value || '',
      barkKey: ($('#set-bark-key') || {}).value || '',
      clearBarkKey: !!settingsData.clearBarkKey,
      ntfyServer: ($('#set-ntfy-server') || {}).value || '',
      ntfyTopic: ($('#set-ntfy-topic') || {}).value || '',
      clearNtfyTopic: !!settingsData.clearNtfyTopic,
      onebotUrl: ($('#set-onebot-url') || {}).value || '',
      onebotToken: ($('#set-onebot-token') || {}).value || '',
      clearOnebotToken: !!settingsData.clearOnebotToken,
      qqGroupId: ($('#set-qq-group') || {}).value || '',
      pushChannel: selectedPush,
      qweatherHost: $('#set-qhost').value.trim(),
      qweatherKey: $('#set-qkey').value,
      clearQweatherKey,
      palette,
    };
    if (!payload.baseUrl || !payload.model) throw new Error('Base URL 和模型名必填');
    await api('savesettings', payload);
    clearKey = false; clearQweatherKey = false;
    settingsData.clearBarkKey = settingsData.clearNtfyTopic = settingsData.clearOnebotToken = false;
    settingsDirty = false;
    const bar = $('#dirty-bar'); if (bar) bar.classList.add('hidden');
    localStorage.setItem('tp_palette', palette);
    const fresh = await api('getsettings').then(normSettings);
    settingsData = fresh;
    state.settings = fresh;
    toast('设置已保存');
  }
  $('#btn-save-settings').onclick = async () => { try { await saveAllSettings(); } catch (e) { toast(e.message || '保存失败'); } };
  $('#btn-save-top').onclick = async () => { try { await saveAllSettings(); } catch (e) { toast(e.message || '保存失败'); } };

  $('#btn-test-model').onclick = async () => {
    const box = $('#model-test-result');
    box.innerHTML = '<div class="small">正在测试已保存的配置…</div>';
    try {
      const d = await api('testmodelconnection');
      box.innerHTML = '<div class="test-result"><div class="tr-row"><span class="ok">通过</span><span>模型连接正常' + (d.model ? '（' + esc(d.model) + '）' : '') + '</span></div></div>';
    } catch (e) {
      box.innerHTML = '<div class="test-result"><div class="tr-row"><span class="bad">失败</span><span>' + esc(e.message || '连接失败') + '</span></div></div>';
    }
  };
  $('#btn-test-qweather').onclick = async () => {
    const box = $('#qweather-result');
    box.innerHTML = '<div class="small">正在依次实测城市查询、7 天预报、30 天预报…</div>';
    try {
      const d = await api('testqweather');
      const steps = d.steps || d.results || [];
      box.innerHTML = steps.length
        ? '<div class="test-result">' + steps.map((st) => `
          <div class="tr-row"><span class="${st.ok ? 'ok' : 'bad'}">${st.ok ? '通过' : '失败'}</span>
          <span>${esc(st.name || '')}：${esc(st.verdict || st.message || '')}</span>
          <span class="mono">${st.status != null ? 'HTTP ' + st.status : ''}${st.code ? ' · ' + esc(st.code) : ''}${st.ms != null ? ' · ' + st.ms + 'ms' : ''}</span></div>`).join('') + '</div>'
        : '<div class="test-result"><div class="tr-row"><span class="bad">失败</span><span>' + esc(d.error || '未返回测试结果') + '</span></div></div>';
    } catch (e) {
      box.innerHTML = '<div class="test-result"><div class="tr-row"><span class="bad">失败</span><span>' + esc(e.message || '测试失败') + '</span></div></div>';
    }
  };
  $('#btn-test-push').onclick = async () => {
    const box = $('#push-test-result');
    box.innerHTML = '<div class="small">正在按当前通道发送测试推送…</div>';
    try {
      const d = await api('testpush');
      if (d.configured === false) box.innerHTML = '<div class="test-result"><div class="tr-row"><span class="bad">未配置</span><span>当前通道还没配好，先填好再测试。</span></div></div>';
      else box.innerHTML = '<div class="test-result"><div class="tr-row"><span class="ok">通过</span><span>测试推送已发送。</span></div></div>';
    } catch (e) {
      box.innerHTML = '<div class="test-result"><div class="tr-row"><span class="bad">失败</span><span>' + esc(e.message || '推送失败') + '</span></div></div>';
    }
  };
  $('#btn-save-reminders').onclick = async () => {
    const payload = { master: $('#rem-master').checked };
    for (const [k] of REMINDER_ITEMS) payload[k] = $('#rem-' + k).checked;
    try { await api('saveremindersettings', payload); toast('提醒开关已保存'); }
    catch (e) { toast(e.message || '保存失败'); }
  };
  $('#btn-run-reminders').onclick = async () => {
    const box = $('#reminder-result');
    box.textContent = '正在跑一轮提醒检查…';
    try {
      const d = await api('runreminderchecks');
      const sent = d.sent || [];
      box.textContent = sent.length ? '已发送 ' + sent.length + ' 条提醒：' + sent.map((x) => x.title || x).join('、') : '本轮没有需要发送的提醒。';
    } catch (e) { box.textContent = '提醒检查失败：' + (e.message || ''); }
  };
  const copyHttp = $('#copy-http');
  if (copyHttp) copyHttp.onclick = () => copyText('POST ' + reportUrl + '\nContent-Type: application/json\n\n{"lat": 32.39, "lon": 119.42, "deviceName": "手机", "accuracy": 10, "at": "2026-12-07T10:00:00+08:00"}', '模板已复制');
  const copyYaml = $('#copy-yaml');
  if (copyYaml) copyYaml.onclick = () => copyText('rest_command:\n  report_trip_location:\n    url: "' + reportUrl + '"\n    method: POST\n    content_type: "application/json"\n    payload: \'{"lat": {{ states("sensor.phone_latitude") }}, "lon": {{ states("sensor.phone_longitude") }}, "deviceName": "HA 手机"}\'', '配置已复制');

  // --- 应用更新 ---
  const updStateText = (st) => ({ idle: '待检查', checking: '检查中…', updating: '更新中…', updated: '已更新', failed: '检查/更新失败', 'rolled-back': '已回滚', disabled: '不可用' }[st] || st || '待检查');
  async function refreshUpdateInfo() {
    try {
      const d = await api('getupdateinfo');
      const set = (id, v) => { const el = $(id); if (el) el.textContent = v; };
      set('#upd-current', d.currentVersion || '未知');
      set('#upd-remote', d.remoteVersion || '—');
      set('#upd-last', d.lastCheck ? d.lastCheck.replace('T', ' ').slice(0, 19) : '—');
      set('#upd-state', updStateText(d.state) + (d.message ? ' · ' + d.message : ''));
      return d;
    } catch (e) { const el = $('#upd-state'); if (el) el.textContent = '读取失败'; return null; }
  }
  refreshUpdateInfo();
  $('#btn-check-update').onclick = async () => {
    const box = $('#update-result');
    const btn = $('#btn-check-update');
    btn.disabled = true; btn.textContent = '检查中…';
    box.textContent = '正在检查云端版本…';
    try {
      await api('checkupdate');
      let done = false;
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        let d = null;
        try { d = await refreshUpdateInfo(); } catch (e) { d = null; }
        if (!d) { box.textContent = '更新中，服务重启中…'; continue; }
        if (d.state === 'idle' || d.state === 'updated' || d.state === 'failed' || d.state === 'rolled-back' || d.state === 'disabled') {
          box.textContent = d.message || '';
          done = true; break;
        }
        box.textContent = '正在检查…（' + updStateText(d.state) + '）';
      }
      if (!done) { try { await refreshUpdateInfo(); } catch (e) {} }
    } catch (e) { box.textContent = '触发失败：' + (e.message || ''); }
    btn.disabled = false; btn.textContent = '检查更新';
  };

  $('#btn-settings-back').onclick = () => {
    if (!settingsDirty) { go(''); return; }
    showConfirm(
      '有未保存的更改',
      '设置还没保存，现在离开会丢失这些更改。',
      [
        { label: '保存并返回', primary: true, action: async () => { try { await saveAllSettings(); go(''); } catch (e) { toast(e.message || '保存失败'); } } },
        { label: '放弃更改', action: () => { settingsDirty = false; go(''); } },
        { label: '取消', action: () => {} },
      ],
    );
  };
}

function showConfirm(title, text, actions) {
  const root = $('#modal-root');
  root.innerHTML = `
    <div class="modal-backdrop" id="modal-bg">
      <div class="modal">
        <h3>${esc(title)}</h3>
        <p>${esc(text)}</p>
        <div class="btn-row">
          ${actions.map((a, i) => `<button class="btn ${a.primary ? 'btn-primary' : ''}" data-maction="${i}">${esc(a.label)}</button>`).join('')}
        </div>
      </div>
    </div>`;
  $$('[data-maction]', root).forEach((b) => {
    b.onclick = () => { const a = actions[Number(b.dataset.maction)]; root.innerHTML = ''; if (a && a.action) a.action(); };
  });
  $('#modal-bg').addEventListener('click', (e) => { if (e.target.id === 'modal-bg') root.innerHTML = ''; });
}

/* ---------- 启动 ---------- */
document.addEventListener('DOMContentLoaded', async () => {
  // 预读设置（用于详情页模型提示与主题）
  try {
    const s = await api('getsettings').then(normSettings);
    state.settings = s;
    const palette = s.palette || localStorage.getItem('tp_palette') || 'RL-01';
    localStorage.setItem('tp_palette', palette);
    applyPalette(palette);
  } catch (e) { /* 未登录/后端未起时先渲染，页面内会再提示 */ }
  // 1.1.8：每次打开应用都先问“你是谁”；勾过“记住我”才直接进首页（弹框预填上次名字）
  if (state.rememberMe && state.myName) {
    render();
    return;
  }
  showIdentityModal(() => render(), '进入');
});
