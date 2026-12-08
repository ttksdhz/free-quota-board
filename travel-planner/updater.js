// 旅行规划云端自更新 —— 后台检查 + 下载 + 替换 + 重启 + 回滚
// 由 fpk 的 cmd/main 以独立进程启动；server.js 只通过触发文件 / 状态文件与它交互。
// 远端代码源：公开仓库 ttksdhz/free-quota-board 的 travel-planner/ 目录。
//   优先 raw.githubusercontent.com，失败时改用 jsDelivr（先调 purge 刷新缓存）。
// 更新时先备份当前应用文件（不含数据目录 app.db），替换后重启 server + proxy，
// 调 /api/health 验证；不通则恢复备份再重启一次（回滚）。全程记到 info.log。
// 环境变量（仅测试用）：TP_UPDATE_BASE_URL 可覆盖远端基地址；TP_UPDATE_CHECK_MS
// 可覆盖检查间隔；TP_UPDATE_START_DELAY_MS 可覆盖启动后首次检查延迟。
// 注意：本进程不更新自己——更新后继续跑旧版 updater 逻辑（由 version.json 的
// files 清单驱动，与版本无关）；下次应用重启时 cmd/main 会启动新版 updater。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { spawn, spawnSync } = require('node:child_process');

const APP_DIR = process.env.TRIM_APPDEST || __dirname;
const PKG_VAR = process.env.TRIM_PKGVAR || process.env.DATA_DIR || APP_DIR;
const DATA_DIR = process.env.DATA_DIR || '/data';
const PORT = Number(process.env.PORT || 18081);
const REPO = 'ttksdhz/free-quota-board';
const REMOTE_DIR = 'travel-planner';
const CHECK_INTERVAL_MS = Number(process.env.TP_UPDATE_CHECK_MS || 6 * 3600 * 1000);
const START_DELAY_MS = Number(process.env.TP_UPDATE_START_DELAY_MS || 60 * 1000);
const TRIGGER_POLL_MS = 30 * 1000;
const STATUS_FILE = path.join(PKG_VAR, 'update-status.json');
const TRIGGER_FILE = path.join(PKG_VAR, 'check-update-now');
const PID_FILE = path.join(PKG_VAR, 'app.pid');
const LOG_FILE = path.join(PKG_VAR, 'info.log');
const DEFAULT_FILES = ['server.js', 'proxy.js', 'updater.js', 'version.json', 'public/index.html', 'public/app.js', 'public/style.css', 'public/vendor/leaflet.js', 'public/vendor/leaflet.css'];

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function log(msg) {
  const line = new Date().toISOString() + ' [updater] ' + msg + '\n';
  try { fs.appendFileSync(LOG_FILE, line); } catch {}
  try { process.stdout.write(line); } catch {}
}
function cmpVersion(a, b) {
  const pa = String(a || '0').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}
function readLocalManifest() {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'version.json'), 'utf8'));
    if (m && typeof m.version === 'string') return m;
  } catch {}
  return { version: '0.0.0', files: DEFAULT_FILES };
}
function readStatus() {
  try {
    const s = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch { return {}; }
}
function writeStatus(patch) {
  const next = Object.assign({}, readStatus(), patch, {
    currentVersion: readLocalManifest().version,
    updatedAt: new Date().toISOString(),
  });
  try { fs.writeFileSync(STATUS_FILE, JSON.stringify(next, null, 2)); } catch (e) { log('write status failed: ' + e.message); }
}
function remoteBases() {
  if (process.env.TP_UPDATE_BASE_URL) return [String(process.env.TP_UPDATE_BASE_URL).replace(/\/$/, '')];
  return [
    `https://raw.githubusercontent.com/${REPO}/main/${REMOTE_DIR}`,
    `https://cdn.jsdelivr.net/gh/${REPO}@main/${REMOTE_DIR}`,
  ];
}
function fetchBuffer(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'travel-planner-updater/1.1' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        fetchBuffer(res.headers.location, timeoutMs).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error('HTTP ' + res.statusCode + ' ' + url)); return; }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs || 15000, () => { req.destroy(new Error('timeout ' + url)); });
    req.on('error', reject);
  });
}
async function purgeJsDelivr(relPath) {
  const url = `https://purge.jsdelivr.net/gh/${REPO}@main/${REMOTE_DIR}/${relPath}`;
  try { await fetchBuffer(url, 8000); } catch { /* 刷新失败也不阻塞，继续用缓存 */ }
}
async function fetchRemoteFile(relPath) {
  const bases = remoteBases();
  let lastErr = null;
  for (const base of bases) {
    try {
      if (base.includes('jsdelivr')) await purgeJsDelivr(relPath);
      return await fetchBuffer(base + '/' + relPath);
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('remote unreachable: ' + relPath);
}

// ---- 进程管理（server + proxy，PID 见 app.pid：行 1 server，行 2 proxy）----
function readPids() {
  try {
    const lines = fs.readFileSync(PID_FILE, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
    return { server: Number(lines[0]) || null, proxy: Number(lines[1]) || null };
  } catch { return { server: null, proxy: null }; }
}
function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function killPid(pid, name) {
  if (!pid || !isAlive(pid)) return;
  try { process.kill(pid, 'SIGTERM'); } catch {}
  for (let i = 0; i < 10; i++) {
    await sleep(500);
    if (!isAlive(pid)) { log('stopped ' + name + ' pid=' + pid); return; }
  }
  try { process.kill(pid, 'SIGKILL'); } catch {}
  await sleep(500);
  log('killed ' + name + ' pid=' + pid);
}
function startServer() {
  const env = Object.assign({}, process.env, { PORT: String(PORT), DATA_DIR });
  const ca = path.join(APP_DIR, 'ca-certificates.crt');
  if (fs.existsSync(ca)) { env.SSL_CERT_FILE = ca; env.NODE_EXTRA_CA_CERTS = ca; }
  const logFd = fs.openSync(LOG_FILE, 'a');
  const child = spawn(process.execPath, ['--experimental-sqlite', 'server.js'], {
    cwd: APP_DIR, env, detached: true, stdio: ['ignore', logFd, logFd],
  });
  child.unref();
  fs.closeSync(logFd);
  return child.pid;
}
function startProxy() {
  const env = Object.assign({}, process.env, {
    GATEWAY_PREFIX: '/app/travel-planner', PORT: String(PORT),
    SOCKET_PATH: path.join(APP_DIR, 'app.sock'),
  });
  const logFd = fs.openSync(LOG_FILE, 'a');
  const child = spawn(process.execPath, ['proxy.js'], {
    cwd: APP_DIR, env, detached: true, stdio: ['ignore', logFd, logFd],
  });
  child.unref();
  fs.closeSync(logFd);
  return child.pid;
}
function healthDirect() {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/health', method: 'GET', timeout: 5000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body).ok === true); } catch { resolve(false); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}
function healthViaProxy() {
  return new Promise((resolve) => {
    const req = http.request({ socketPath: path.join(APP_DIR, 'app.sock'), path: '/api/health', method: 'GET', timeout: 5000 }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => { try { resolve(JSON.parse(body).ok === true); } catch { resolve(false); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}
async function waitHealthDirect(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await healthDirect()) return true;
    await sleep(1000);
  }
  return false;
}
async function restartApp() {
  const pids = readPids();
  await killPid(pids.server, 'server');
  await killPid(pids.proxy, 'proxy');
  try { fs.unlinkSync(path.join(APP_DIR, 'app.sock')); } catch {}
  const serverPid = startServer();
  const serverOk = await waitHealthDirect(20000);
  const proxyPid = startProxy();
  try { fs.writeFileSync(PID_FILE, serverPid + '\n' + proxyPid + '\n'); } catch (e) { log('write pid file failed: ' + e.message); }
  return serverOk && isAlive(proxyPid);
}

// ---- 一次检查 + 更新 ----
async function checkAndUpdate() {
  const local = readLocalManifest();
  const localFiles = Array.isArray(local.files) && local.files.length ? local.files : DEFAULT_FILES;
  writeStatus({ state: 'checking', currentVersion: local.version, remoteVersion: null, lastCheck: new Date().toISOString(), message: '正在检查云端版本…' });
  let remoteRaw;
  try {
    remoteRaw = await fetchRemoteFile('version.json');
  } catch (e) {
    log('check failed: cannot fetch remote version.json: ' + e.message);
    writeStatus({ state: 'failed', message: '检查失败：云端不可达' });
    return;
  }
  let remote;
  try { remote = JSON.parse(remoteRaw.toString('utf8')); } catch {
    writeStatus({ state: 'failed', message: '检查失败：云端 version.json 解析失败' });
    return;
  }
  const remoteVersion = remote.version || '0.0.0';
  const files = Array.isArray(remote.files) && remote.files.length ? remote.files : DEFAULT_FILES;
  writeStatus({ remoteVersion, lastCheck: new Date().toISOString() });
  if (cmpVersion(remoteVersion, local.version) <= 0) {
    log('check: already latest (local ' + local.version + ', remote ' + remoteVersion + ')');
    writeStatus({ state: 'idle', message: '已是最新版本 ' + local.version });
    return;
  }
  log('update available: local ' + local.version + ' -> remote ' + remoteVersion);
  writeStatus({ state: 'updating', message: '发现新版本 ' + remoteVersion + '，正在下载…' });

  // 1. 备份当前应用文件（不含数据目录 app.db）
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const backupDir = path.join(PKG_VAR, 'backup-' + local.version + '-' + stamp);
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    for (const f of localFiles) {
      const src = path.join(APP_DIR, f);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(backupDir, f);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
    log('backup done: ' + backupDir);
  } catch (e) {
    log('backup failed: ' + e.message);
    writeStatus({ state: 'failed', message: '更新失败：备份失败' });
    return;
  }

  // 2. 下载新文件到 staging 并校验
  const stagingDir = path.join(PKG_VAR, 'update-staging');
  try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(stagingDir, { recursive: true });
  try {
    for (const f of files) {
      const buf = await fetchRemoteFile(f);
      if (!buf || buf.length === 0) throw new Error('empty file: ' + f);
      const dst = path.join(stagingDir, f);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, buf);
    }
    for (const f of files.filter((x) => x.endsWith('.js'))) {
      const r = spawnSync(process.execPath, ['--check', path.join(stagingDir, f)], { encoding: 'utf8' });
      if (r.status !== 0) throw new Error('syntax check failed: ' + f);
    }
    const stagedManifest = JSON.parse(fs.readFileSync(path.join(stagingDir, 'version.json'), 'utf8'));
    if (stagedManifest.version !== remoteVersion) throw new Error('staged version mismatch');
    log('download + verify ok (' + files.length + ' files)');
  } catch (e) {
    log('download/verify failed: ' + e.message);
    writeStatus({ state: 'failed', message: '更新失败：下载或校验失败' });
    return;
  }

  // 3. 替换文件
  try {
    for (const f of files) {
      const dst = path.join(APP_DIR, f);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(stagingDir, f), dst);
    }
    log('files replaced, restarting app...');
  } catch (e) {
    log('replace failed: ' + e.message);
    writeStatus({ state: 'failed', message: '更新失败：替换文件失败（应用未重启，仍在旧版本）' });
    return;
  }

  // 4. 重启并验证（先直连后端，再走 proxy socket 验完整链路）
  const ok = await restartApp();
  let viaProxy = false;
  if (ok) {
    for (let i = 0; i < 10; i++) {
      if (await healthViaProxy()) { viaProxy = true; break; }
      await sleep(1000);
    }
  }
  if (ok && viaProxy) {
    log('update ok: ' + local.version + ' -> ' + remoteVersion);
    writeStatus({ state: 'updated', currentVersion: remoteVersion, message: '已更新到 ' + remoteVersion });
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    return;
  }
  log('update: health check failed after restart, rolling back');

  // 5. 回滚：恢复备份再重启一次
  try {
    for (const f of localFiles) {
      const src = path.join(backupDir, f);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(APP_DIR, f);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
    const ok2 = await restartApp();
    if (ok2) {
      log('rollback ok, back to ' + local.version);
      writeStatus({ state: 'rolled-back', currentVersion: local.version, message: '新版本启动失败，已回滚到 ' + local.version });
    } else {
      log('rollback health check failed');
      writeStatus({ state: 'failed', message: '更新失败且回滚后仍不健康，请手动检查' });
    }
  } catch (e) {
    log('rollback failed: ' + e.message);
    writeStatus({ state: 'failed', message: '回滚失败：' + e.message });
  }
}

async function main() {
  log('updater started (app=' + APP_DIR + ', data=' + DATA_DIR + ')');
  // 应用目录可写性检查：写不进去就记日志并退出，不让应用崩掉
  try {
    const probe = path.join(APP_DIR, '.updater-write-test');
    fs.writeFileSync(probe, 'x');
    fs.unlinkSync(probe);
  } catch (e) {
    log('app dir not writable, self-update disabled: ' + e.message);
    writeStatus({ state: 'disabled', message: '应用目录不可写，自更新不可用' });
    return;
  }
  writeStatus({ state: 'idle', currentVersion: readLocalManifest().version, message: '自更新已启用' });
  await sleep(START_DELAY_MS);
  let lastCheck = 0;
  for (;;) {
    try {
      const triggered = fs.existsSync(TRIGGER_FILE);
      const due = Date.now() - lastCheck >= CHECK_INTERVAL_MS;
      if (triggered || due) {
        if (triggered) { try { fs.unlinkSync(TRIGGER_FILE); } catch {} }
        lastCheck = Date.now();
        await checkAndUpdate();
      }
    } catch (e) {
      log('loop error: ' + (e && e.message));
    }
    await sleep(TRIGGER_POLL_MS);
  }
}
main().catch((e) => { log('fatal: ' + (e && e.stack || e.message)); process.exit(1); });
