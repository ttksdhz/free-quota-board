// 旅行规划 fpk 网关代理 —— Unix Socket → TCP 反向代理
// （打包新增文件，不改 server.js）
//
// 飞牛统一网关把桌面图标的请求转发到 app.sock 时，会带上完整路径
// （如 /app/travel-planner/api/listtrips），而 server.js 只认根路径
// （/api/...、/app.js、/）。本代理在转发前剥掉 /app/travel-planner
// 前缀；如果网关已经剥过（路径不带前缀），则原样转发。
// 前端本身用相对路径调接口（fetch('api/...')、app.js、style.css），
// 所以在网关前缀下也能正常工作。
// 另外：请求路径恰好等于前缀本身（无斜杠，如桌面图标打开的
// /app/travel-planner）时返回 302 跳到带斜杠的 /app/travel-planner/，
// 否则浏览器地址栏停在无斜杠 URL，相对路径会被解析偏（app.js →
// /app/app.js），脚本加载不到、页面全白。
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const GATEWAY_PREFIX = process.env.GATEWAY_PREFIX || '/app/travel-planner';
const TARGET_PORT = Number(process.env.PORT || 18081);
const TARGET_HOST = '127.0.0.1';
const SOCKET_PATH = process.env.SOCKET_PATH || path.join(__dirname, 'app.sock');

function stripPrefix(rawPath) {
  const p = rawPath || '/';
  if (p === GATEWAY_PREFIX) return '/';
  if (p.startsWith(GATEWAY_PREFIX + '/')) return p.slice(GATEWAY_PREFIX.length);
  return p;
}

const server = http.createServer((req, res) => {
  let pathname = '/';
  let search = '';
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    pathname = url.pathname;
    search = url.search;
  } catch {
    const raw = req.url || '/';
    const q = raw.indexOf('?');
    pathname = q >= 0 ? raw.slice(0, q) : raw;
    search = q >= 0 ? raw.slice(q) : '';
  }

  // 末尾斜杠跳转：桌面图标打开的是无斜杠的 /app/travel-planner。
  // 若直接返回 index.html，浏览器地址栏停在无斜杠 URL，index.html 里的
  // 相对路径（app.js、style.css、api/...）会被解析成 /app/app.js 等
  // 错误路径，脚本加载不到、页面全白。跳到带斜杠的地址后，相对路径
  // 才能正确解析到 /app/travel-planner/ 下。只对 GET/HEAD 跳转，
  // 且前缀本身就是根路径时不跳（避免 //）。
  if (
    (req.method === 'GET' || req.method === 'HEAD') &&
    GATEWAY_PREFIX &&
    GATEWAY_PREFIX !== '/' &&
    pathname === GATEWAY_PREFIX
  ) {
    res.writeHead(302, { Location: GATEWAY_PREFIX + '/' + search });
    res.end();
    return;
  }

  let targetPath = '/';
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    targetPath = stripPrefix(url.pathname) + url.search;
  } catch {
    targetPath = stripPrefix(req.url || '/');
  }
  const proxyReq = http.request(
    {
      host: TARGET_HOST,
      port: TARGET_PORT,
      path: targetPath,
      method: req.method,
      headers: req.headers,
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    }
  );
  proxyReq.on('error', (e) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    }
    res.end(JSON.stringify({ ok: false, error: '网关代理失败: ' + (e.message || 'backend unreachable') }));
  });
  req.pipe(proxyReq);
});

server.on('error', (e) => {
  console.error('[proxy] listen error:', e.message);
  process.exit(1);
});

try {
  fs.unlinkSync(SOCKET_PATH);
} catch {}
server.listen(SOCKET_PATH, () => {
  try {
    fs.chmodSync(SOCKET_PATH, 0o666);
  } catch {}
  console.log(
    `travel-planner proxy listening on ${SOCKET_PATH} -> ${TARGET_HOST}:${TARGET_PORT} (prefix ${GATEWAY_PREFIX})`
  );
});
