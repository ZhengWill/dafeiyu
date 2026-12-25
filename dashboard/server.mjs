#!/usr/bin/env node
/**
 * 大肥鱼控制台 - 后端
 * 纯 Node 标准库，零依赖。监听 127.0.0.1:8080
 */
import http from 'node:http';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
import fs from 'node:fs';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import zlib from 'node:zlib';
import net from 'node:net';
import crypto from 'node:crypto';

const execAsync = promisify(exec);
const PORT = 8080;
const HOST = process.env.DASH_HOST || '127.0.0.1'; // MIGRATION: cutover set DASH_HOST=0.0.0.0 in dashboard.service
const STATIC_DIR = '/root/dashboard';

// ============ SnowLuma（QQ 协议端）============
// QQ 端已从 NapCat 换成 SnowLuma。OneBot token 从持久卷里的 onebot.json 读，
// 不写死 —— 换号或重建容器后 token 会变，读文件才不用改代码。
const SL_CONFIG = '/var/lib/docker/volumes/qq-gateway-data/_data/config';
const SL_WEBUI  = 5099;   // SnowLuma WebUI
const SL_VNC    = 6081;   // noVNC 远程桌面（扫码登录用）
const AB_PORT   = 6185;   // AstrBot 面板
const PX_PORT   = 8788;   // WorkBuddy proxy
const RELAY_PORT = 8790;  // 大肥鱼中转站
// SnowLuma WebUI 密码，用于给「SnowLuma」按钮现签免密令牌
const SL_PASSWORD = process.env.SL_PASSWORD || '';   // 必须由环境变量提供，勿硬编码
const SL_PUBLIC_HOST = process.env.SL_PUBLIC_HOST || '127.0.0.1';  // 由环境变量注入你的域名/IP

let _tok = { v: '', at: 0 };
function oneBotToken() {
  const now = Date.now();
  if (_tok.v && now - _tok.at < 60000) return _tok.v;
  try {
    const j = JSON.parse(fs.readFileSync(`${SL_CONFIG}/onebot.json`, 'utf8'));
    const sv = j && j.networks && j.networks.httpServers && j.networks.httpServers[0];
    if (sv && sv.accessToken) { _tok = { v: sv.accessToken, at: now }; return _tok.v; }
  } catch {}
  return '';
}

// ============ 工具 ============
async function sh(cmd, timeout = 8000) {
  try {
    const { stdout } = await execAsync(cmd, { timeout, maxBuffer: 4 * 1024 * 1024 });
    return stdout.trim();
  } catch (e) {
    return '';
  }
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

// ============ 服务状态 ============
async function getServices() {
  const token = oneBotToken();
  const [ps, proxyActive, relayActive, qqInfo, slCode] = await Promise.all([
    sh('docker ps --format "{{.Names}}|{{.Status}}|{{.Image}}"'),
    sh('systemctl --user is-active workbuddy-proxy'),
    sh('systemctl --user is-active relay'),
    token
      ? fetch('http://127.0.0.1:3000/get_login_info', {
          headers: { Authorization: 'Bearer ' + token },
          signal: AbortSignal.timeout(3000),
        }).then((r) => r.text()).catch(() => '')
      : Promise.resolve(''),
    sh(`curl -sS -m 3 -o /dev/null -w "%{http_code}" http://127.0.0.1:${SL_WEBUI}/`),
  ]);

  const containers = {};
  for (const line of ps.split('\n')) {
    if (!line.trim()) continue;
    const [name, status] = line.split('|');
    containers[name] = status || '';
  }

  let qq = null;
  try {
    const j = JSON.parse(qqInfo);
    if (j.status === 'ok' && j.data && j.data.user_id) {
      qq = { uid: j.data.user_id, nick: j.data.nickname || '' };
    }
  } catch {}

  const isUp = (s) => /Up /i.test(s || '');

  return {
    snowluma: {
      name: 'SnowLuma',
      up: isUp(containers.snowluma),
      status: containers.snowluma || '未运行',
      port: `${SL_WEBUI} / ${SL_VNC} / 3000 / 3001`,
      desc: 'QQ 协议端',
      webui: slCode === '200',
      loggedIn: !!qq,
    },
    astrbot: {
      name: 'AstrBot',
      up: isUp(containers.astrbot),
      status: containers.astrbot || '未运行',
      port: `${AB_PORT}`,
      desc: 'Bot 框架',
    },
    relay: {
      name: '中转站',
      up: relayActive === 'active',
      status: relayActive === 'active' ? '运行中' : '已停止',
      port: `${RELAY_PORT}`,
      desc: '统一模型网关 · 自动降级',
    },
    qq,
  };
}

// ============ 系统指标 ============
// CPU 用 /proc/stat 采样差值（top -bn1 首帧是开机至今均值/瞬时尖峰，不可信）。
let _cpuPrev = null;
let _cpuPct = null;
function readCpuTimes() {
  try {
    const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0];
    const n = line.trim().split(/\s+/).slice(1).map(Number);
    if (n.length < 5 || n.some(isNaN)) return null;
    return { total: n.reduce((a, b) => a + b, 0), idle: n[3] + (n[4] || 0) };
  } catch { return null; }
}
// 后台每 2 秒采样一次，避免请求本身的重活（docker/node 子进程）
// 把瞬时 CPU 尖峰算进展示值，也避免并发请求互相污染采样间隔。
function sampleCpu() {
  const cur = readCpuTimes();
  if (!cur) return;
  if (_cpuPrev) {
    const dt = cur.total - _cpuPrev.total;
    const di = cur.idle - _cpuPrev.idle;
    if (dt > 0) _cpuPct = Math.max(0, Math.min(100, Math.round(100 * (1 - di / dt))));
  }
  _cpuPrev = cur;
}
sampleCpu();
setInterval(sampleCpu, 2000).unref();

async function getSystem() {
  const [memRaw, cpu, diskRaw] = await Promise.all([
    sh('free -b'),
    Promise.resolve(_cpuPct),
    sh('df -B1 / | tail -1'),
  ]);

  // 内存 + swap（同一次 free 输出）
  let mem = { total: 0, used: 0, free: 0, avail: 0 };
  let swap = { total: 0, used: 0, free: 0 };
  for (const line of memRaw.split('\n')) {
    const p = line.split(/\s+/).filter(Boolean);
    if (line.startsWith('Mem:')) {
      mem = { total: +p[1], used: +p[2], free: +p[3], avail: +p[6] };
    } else if (line.startsWith('Swap:')) {
      swap = { total: +p[1], used: +p[2], free: +p[3] };
    }
  }

  // 磁盘
  let disk = { total: 0, used: 0, avail: 0, pct: 0 };
  const dp = diskRaw.split(/\s+/);
  if (dp.length >= 4) {
    disk = { total: +dp[1], used: +dp[2], avail: +dp[3], pct: parseInt(dp[4]) || 0 };
  }

  // 主机运行时长 / 上次重启（bootAt）/ loadavg / 内核 / 核数：直读 /proc
  let uptime = 0, loadavg = [null, null, null], kernel = '', cores = 0;
  try { uptime = parseFloat(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]) || 0; } catch {}
  try {
    const la = fs.readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/);
    loadavg = [parseFloat(la[0]), parseFloat(la[1]), parseFloat(la[2])];
  } catch {}
  try { kernel = fs.readFileSync('/proc/sys/kernel/osrelease', 'utf8').trim(); } catch {}
  try {
    cores = (fs.readFileSync('/proc/cpuinfo', 'utf8').match(/^processor\s*:/gm) || []).length;
  } catch {}
  const bootAt = uptime > 0 ? Date.now() - uptime * 1000 : null;

  return { mem, cpu, disk, uptime, bootAt, swap, loadavg, kernel, cores };
}

// ============ Bot 信息 ============
// 追加到 server.mjs 的额外 bot 信息函数
// 追加到 server.mjs 的额外 bot 信息函数
// 追加：补齐 relay 的运行时长
// 中转站运行时长 + 今日调用聚合。密钥只在后端进程内使用（fetch 头），
// 不进命令行参数、不下发前端；返回的只有聚合数字。
async function relayExtra() {
  try {
    let key = '';
    try { key = JSON.parse(fs.readFileSync('/root/relay/relay.json', 'utf8').replace(/^\uFEFF/, '')).apiKey || ''; } catch {}
    if (!key) return {};
    const r = await fetch(`http://127.0.0.1:${RELAY_PORT}/api/state`, {
      headers: { 'X-Relay-Admin': key },
      signal: AbortSignal.timeout(5000),
    });
    if (!r.ok) return {};
    const j = await r.json();
    const rt = j.runtime || {};
    const out = {
      relayUptime: Number(rt.uptimeSec || 0),
      relayMem: Number(rt.memMB || 0),
    };
    // 今日（服务器本地日期）调用数 + 平均响应：usage.days[date]，
    // ms 为各模型总耗时之和（含失败尝试，与 calls 口径一致）。
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const dayKey = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
    const days = (j.usage && j.usage.days) || null;
    if (days) {
      const day = days[dayKey] || { calls: 0, errors: 0, models: {} };
      let ms = 0;
      for (const m of Object.values(day.models || {})) ms += Number(m && m.ms || 0);
      const calls = Number(day.calls || 0);
      out.usageDate = dayKey;
      out.todayCalls = calls;
      out.todayErrors = Number(day.errors || 0);
      out.todayMs = ms;
      out.todayAvgMs = calls > 0 ? Math.round(ms / calls) : null;
    }
    return out;
  } catch (e) {
    return {};
  }
}

// Bot 附加信息。重活（docker logs/cp/exec）缓存 120 秒，避免 5 秒轮询把小机器打满；
// Bot 运行时长每次按 StartedAt 现算。今日消息数单独缓存 20 秒。
let _extraCache = { at: 0, val: null };
let _msgCache = { at: 0, val: null };

async function todayMessages(botStartedAt) {
  if (_msgCache.val && Date.now() - _msgCache.at < 20000) return _msgCache.val;
  // 口径：AstrBot 日志 core.event_bus 行 = 收到的一条消息。
  // 容器若今日重启过，重启前日志已随旧容器消失，只能计重启后并标注口径。
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const sinceMs = Math.max(midnight.getTime(), botStartedAt || 0);
  const sinceIso = new Date(sinceMs).toISOString();
  const raw = await sh(
    `docker logs astrbot --since ${sinceIso} 2>&1 | grep -cE '\\[core\\.event_bus:[0-9]+\\]:' || true`,
    15000);
  const n = parseInt(String(raw).trim(), 10);
  const val = {
    todayMessages: isNaN(n) ? null : n,
    msgScope: (botStartedAt && botStartedAt > midnight.getTime()) ? 'restart' : 'today',
    msgSince: sinceMs,
  };
  _msgCache = { at: Date.now(), val };
  return val;
}

async function extraBotInfo() {
  if (_extraCache.val && Date.now() - _extraCache.at < 120000) {
    const v = { ..._extraCache.val };
    if (v.botStartedAt) v.botUptimeSec = Math.max(0, Math.floor((Date.now() - v.botStartedAt) / 1000));
    return { ...v, ...(await todayMessages(v.botStartedAt)) };
  }
  const out = { version: '', groups: null, plugins: '', lastRestart: '', botStartedAt: null, botUptimeSec: null };

  try {
    const raw = await sh("docker logs astrbot 2>&1 | grep -oE 'AstrBot v[0-9.]+' | tail -1", 8000);
    const m = String(raw).match(/AstrBot v([0-9.]+)/);
    if (m) out.version = 'AstrBot v' + m[1];
  } catch (e) {}

  try {
    const names = fs.readdirSync('/root/bot/astrbot/data/plugins')
      .filter((n) => !n.startsWith('.'));
    out.plugins = names.length + ' 启用';
  } catch (e) {}

  /* 群数：执行 scripts/count-groups.py（随仓库分发，无隐藏依赖） */
  try {
    const raw = await sh(
      "docker cp " + __dirname + "/scripts_count_groups.py astrbot:/tmp/_cnt.py 2>/dev/null && "
      + "docker exec astrbot python3 /tmp/_cnt.py 2>/dev/null", 25000);
    const j = JSON.parse(String(raw).trim().split('\n').pop());
    if (j.groups != null) out.groups = j.groups;
    if (j.groupsTotal != null) out.groupsTotal = j.groupsTotal;
  } catch (e) {}

  try {
    const raw = await sh("docker inspect -f '{{.State.StartedAt}}' astrbot", 8000);
    const d = new Date(String(raw).trim());
    if (!isNaN(d.getTime())) {
      out.botStartedAt = d.getTime();
      out.botUptimeSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
      out.lastRestart = (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日 '
        + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }
  } catch (e) {}

  _extraCache = { at: Date.now(), val: out };
  return { ...out, ...(await todayMessages(out.botStartedAt)) };
}

async function getBotInfo() {
  // 直读宿主机挂载的 cmd_config.json（只取人设/模型字段，不回传任何密钥或管理员名单）。
  // 新版结构 agent.config.*，兼容旧 agent_runner.config.*。
  try {
    const d = JSON.parse(fs.readFileSync('/root/bot/astrbot/data/cmd_config.json', 'utf8').replace(/^\uFEFF/, ''));
    const ar = (d.agent && d.agent.config) || (d.agent_runner && d.agent_runner.config) || {};
    const providerId = (ar.model && ar.model.provider_id) || null;
    let model = null;
    if (providerId && Array.isArray(d.provider)) {
      const hit = d.provider.find((x) => x && x.id === providerId);
      if (hit) model = hit.model || null;
    }
    return {
      persona: (ar.persona && ar.persona.persona_id) || null,
      provider: providerId,
      model,
      fallback: (ar.model && ar.model.fallback_provider_ids) || [],
      wake: d.wake_prefix || [],
    };
  } catch { return {}; }
}

// ============ 日志 ============
async function getLogs(container = 'astrbot', lines = 120) {
  const n = Math.max(1, Math.min(500, parseInt(lines) || 120));
  let raw = '';
  if (container === 'astrbot' || container === 'snowluma') {
    raw = await sh(`docker logs --tail ${n} ${container} 2>&1`, 12000);
  } else if (container === 'relay') {
    // 中转站是 systemd 服务不是容器，只读 tail 其日志文件
    raw = await sh(`tail -n ${n} /root/relay/relay.log 2>/dev/null`, 8000);
  } else {
    return [];
  }
  return raw
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => {
      // 去掉 ANSI 颜色
      const clean = l.replace(/\x1b\[[0-9;]*m/g, '');
      // 提取时间
      const tm = clean.match(/(\d{2}:\d{2}:\d{2})/);
      let level = 'info';
      if (/error|exception|traceback|failed/i.test(clean)) level = 'err';
      else if (/warn/i.test(clean)) level = 'warn';
      else if (/success|✅|已连接|启动/i.test(clean)) level = 'ok';
      return { time: tm ? tm[1] : '', text: clean.slice(0, 300), level };
    })
    .slice(-80);
}

// ============ 账号池 ============
// 真实 WorkBuddy 账号池（login.mjs --list）。缓存 60 秒；
// 状态只保留结论词（如 可用/已禁用），箭头后的上游报错细节不下发。
// 接口不提供额度/到期，前端据此标注无数据，不编造。
let _poolCache = { at: 0, val: null };
async function getPool() {
  if (_poolCache.val && Date.now() - _poolCache.at < 60000) return _poolCache.val;
  const raw = await sh('cd /root/bot/workbuddy-openai-proxy && node login.mjs --list 2>&1', 20000);
  const sites = [];
  let cur = null;
  for (const line of raw.split('\n')) {
    const sm = line.match(/^\[([\w-]+)\]\s+(.+?)\s+——\s+(\d+)\s+个账号/);
    if (sm) {
      cur = { site: sm[1], label: sm[2], count: +sm[3], accounts: [] };
      sites.push(cur);
      continue;
    }
    const am = line.match(/^\s+·\s+(\S+)\s+uid=(\S+)\s+(.+)$/);
    if (am && cur) {
      const status = am[3].split('←')[0].trim();
      cur.accounts.push({ name: am[1], uid: am[2], status });
    }
  }
  if (sites.length) _poolCache = { at: Date.now(), val: sites };
  return sites;
}

// ============ 鉴权 ============
const AUTH_USER = process.env.DASH_USER || 'admin';
const AUTH_PASS = process.env.DASH_PASS || '';  // 必须由环境变量提供
const SESSIONS = new Map(); // 旧版内存会话（兼容已登录浏览器，重启后失效）
// 自动登录：签名持久会话，30 天有效、剩余不足 15 天自动续期，
// 服务重启不掉登录。密钥只存服务器文件（600），不进页面/日志。
const SESSION_SECRET_FILE = '/root/.config/dafeiyu/session-secret';
let SESSION_SECRET = '';
try { SESSION_SECRET = fs.readFileSync(SESSION_SECRET_FILE, 'utf8').trim(); } catch (e) {}
if (!SESSION_SECRET) {
  SESSION_SECRET = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync('/root/.config/dafeiyu', { recursive: true, mode: 0o700 });
    fs.writeFileSync(SESSION_SECRET_FILE, SESSION_SECRET, { mode: 0o600 });
  } catch (e) { /* 写不进则退化为进程内密钥，重启需重登 */ }
}
const SESSION_TTL = 30 * 24 * 3600;      // 记住登录：30 天
const SESSION_SHORT_TTL = 12 * 3600;     // 不记住：12 小时（与原下载站一致）
function signSession(exp) {
  const nonce = crypto.randomBytes(12).toString('base64url');
  const payload = exp + '.' + nonce;
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function makeToken(ttlSec) {
  return signSession(Math.floor(Date.now() / 1000) + (ttlSec || SESSION_TTL));
}
function sessionInfo(req) {
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/dfy_session=([A-Za-z0-9._-]+)/);
  if (!m) return null;
  const t = m[1];
  const parts = t.split('.');
  if (parts.length === 3) {
    const exp = parseInt(parts[0], 10);
    if (!exp || Date.now() / 1000 > exp) return null;
    const expect = crypto.createHmac('sha256', SESSION_SECRET)
      .update(parts[0] + '.' + parts[1]).digest('base64url');
    const a = Buffer.from(parts[2]), b = Buffer.from(expect);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return { exp };
  }
  const expMs = SESSIONS.get(t); // 旧内存会话
  if (!expMs || Date.now() > expMs) { SESSIONS.delete(t); return null; }
  return { exp: Math.floor(expMs / 1000), legacy: true };
}
function checkSession(req) { return !!sessionInfo(req); }
function sessionCookie(req, ttlSec) {
  const secure = (req.headers['x-forwarded-proto'] === 'https') ? '; Secure' : '';
  return `dfy_session=${makeToken(ttlSec)}; Path=/; Max-Age=${ttlSec}; HttpOnly; SameSite=Lax${secure}`;
}
function safeRedirect(v) {
  v = String(v || '/').replace(/\\/g, '/');
  if (!v.startsWith('/') || v.startsWith('//')) return '/';
  return v;
}

let _loginTpl = null;
function loginPage(err, host, redirect) {
  if (_loginTpl === null) {
    try {
      _loginTpl = fs.readFileSync('/root/dashboard/tpl/login.html', 'utf8');
    } catch (e) {
      _loginTpl = '<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:40px">'
        + '<h3>登录页缺失</h3><p>' + String(e) + '</p>';
    }
  }
  let html = _loginTpl.replace('__REDIRECT__', safeRedirect(redirect).replace(/"/g, '&quot;'));
  if (String(host || '').toLowerCase().startsWith('2fa.')) {
    html = html.replace('<title>登录 · 大肥鱼控制台</title>', '<title>登录 · 2FA 验证器</title>');
  }
  if (err) {
    html = html.replace(
      '<div class="error" id="errorBox" role="alert" aria-live="polite">',
      '<div class="error show" id="errorBox" role="alert" aria-live="polite">'
    );
    html = html.replace(
      /(<div class="error show"[^>]*>[\s\S]*?)(<\/div>)/,
      '$1<span>' + String(err).replace(/[<>&]/g, '') + '</span>$2'
    );
  }
  return html;
}

// ============ 路由 ============
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  // 登录
  if (p === '/login' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const params = new URLSearchParams(body);
    const user = params.get('username') || params.get('u') || '';
    const pass = params.get('password') || params.get('p') || '';
    if (user === AUTH_USER && AUTH_PASS && pass === AUTH_PASS) {
      const ttl = params.get('remember') ? SESSION_TTL : SESSION_SHORT_TTL;
      res.writeHead(302, {
        'Set-Cookie': sessionCookie(req, ttl),
        'Location': safeRedirect(params.get('redirect')),
      });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(loginPage('用户名或密码错误', req.headers.host, params.get('redirect')));
  }

  // 鉴权前置（2026-12-13 batch2）：除 POST /login 外全部需 dfy_session，
  // 含 /go/vnc、/proxy、/ab 反代，避免未登录拿到 VNC 密码或直达 AstrBot 面板。
  const _sess = sessionInfo(req);
  if (!_sess) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(loginPage('', req.headers.host, p + (url.search || '')));
  }
  // 自动续期：剩余不足 15 天（或旧内存会话）时换发 30 天新 cookie
  if (_sess.legacy || _sess.exp - Date.now() / 1000 < 15 * 24 * 3600) {
    const _wh = res.writeHead.bind(res);
    res.writeHead = (code, headers) => {
      headers = headers || {};
      if (!headers['Set-Cookie'] && !headers['set-cookie']) {
        headers['Set-Cookie'] = sessionCookie(req, SESSION_TTL);
      }
      return _wh(code, headers);
    };
  }

  // ===== 登录后跳转（便捷入口，鉴权已前置）=====
  // noVNC 的 webutil.getConfigVar 会读 URL 参数，password= 能免手输。
  if (p === '/go/vnc') {
    const q = `path=vnc/websockify`  // batch2: 6081 loopback-only, via /vnc/ proxy
            + `&password=${encodeURIComponent(process.env.VNC_PASS || '')}&autoconnect=1&resize=scale&reconnect=1`;
    res.writeHead(302, {
      'Location': `/vnc/vnc.html?${q}`,
      'Cache-Control': 'no-store',
    });
    return res.end();
  }
  if (p === '/proxy' || p.startsWith('/proxy/')) {
    res.writeHead(302, { 'Location': '/relay/' });
    return res.end();
  }

  // ===== AstrBot 面板反代（统一 /ab 前缀，避免与面板 API 冲突）=====
  if (p === '/ab' || p.startsWith('/ab/')) {
    let rest = p === '/ab' ? '/' : p.slice(3);

    try {
      const up = await fetch('http://127.0.0.1:6185' + rest, {
        method: req.method,
        headers: {
          'Host': '127.0.0.1:6185',
          'Accept': req.headers.accept || '*/*',
          'Content-Type': req.headers['content-type'] || 'application/json',
          'Cookie': req.headers.cookie || '',
          'Authorization': req.headers.authorization || '',
        },
        body: ['POST','PUT','PATCH','DELETE'].includes(req.method) ? await (async () => {
          let b = ''; for await (const c of req) b += c; return b;
        })() : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(30000),
      });

      const loc = up.headers.get('location');
      if (loc) {
        res.writeHead(up.status, { 'Location': loc.startsWith('/') ? '/ab' + loc : loc });
        return res.end();
      }

      const headers = { 'Content-Type': up.headers.get('content-type') || 'text/html; charset=utf-8' };
      // Set-Cookie 是 forbidden header，fetch 的 .get() 拿不到，必须用 getSetCookie()
      const setCookies = typeof up.headers.getSetCookie === 'function'
        ? up.headers.getSetCookie()
        : [];
      if (setCookies.length) headers['Set-Cookie'] = setCookies;
      res.writeHead(up.status, headers);
      let body = Buffer.from(await up.arrayBuffer());

      const ct = headers['Content-Type'] || '';
      if (ct.includes('text/html')) {
        let html = body.toString('utf8');
        // 所有绝对路径加上 /ab 前缀
        html = html.replace(/(src|href)="\/(assets|favicon)/g, '$1="/ab/$2');
        body = Buffer.from(html, 'utf8');
      }
      return res.end(body);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('AstrBot 反代失败: ' + String(e).slice(0, 100));
    }
  }

  // ---- API ----
  // ===== proxy 控制台反代（绕过本机限制）=====
  // 已废弃：仅保留 /console/api 透传，供中转站查额度
  if (p.startsWith('/console/api/')) {
    let target;
    if (p.startsWith('/console/api/')) {
      target = 'http://127.0.0.1:8788' + p;          // API 直通
    } else if (p === '/proxy') {
      target = 'http://127.0.0.1:8788/console';
    } else {
      target = 'http://127.0.0.1:8788' + p.slice(6);
    }

    try {
      const up = await fetch(target, {
        method: req.method,
        headers: {
          'Host': '127.0.0.1:8788',
          'Origin': 'http://127.0.0.1:8788',
          'Referer': 'http://127.0.0.1:8788/console',
          'Authorization': req.headers.authorization || ('Bearer ' + (process.env.WBPROXY_TOKEN || '')),
          'X-Console-Token': req.headers['x-console-token'] || '',
          'Content-Type': req.headers['content-type'] || 'application/json',
        },
        body: ['POST','PUT','PATCH'].includes(req.method) ? await (async () => {
          let b = ''; for await (const c of req) b += c; return b;
        })() : undefined,
        signal: AbortSignal.timeout(25000),
      });
      const headers = { 'Content-Type': up.headers.get('content-type') || 'text/html; charset=utf-8' };
      const sc = up.headers.get('set-cookie');
      if (sc) headers['Set-Cookie'] = sc;
      res.writeHead(up.status, headers);
      return res.end(Buffer.from(await up.arrayBuffer()));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('proxy 反代失败: ' + String(e).slice(0, 100));
    }
  }


  // ===== 下载服务反代（/download/* -> 127.0.0.1:8100，登录鉴权已前置）=====
  // 流式转发（大文件不进内存）；剥客户端 X-DFY-*/Cookie/Authorization，
  // 注入自己的 X-DFY-User + X-DFY-Proxy-Secret（secret 在 dashboard.env）。
  if (p === '/download') {
    res.writeHead(302, { 'Location': '/download/' });
    return res.end();
  }
  if (p.startsWith('/download/')) {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (lk.startsWith('x-dfy-') || lk === 'host' || lk === 'connection'
          || lk === 'cookie' || lk === 'authorization') continue;
      headers[k] = v;
    }
    headers['Host'] = '127.0.0.1:8100';
    headers['X-DFY-User'] = AUTH_USER;
    headers['X-DFY-Proxy-Secret'] = process.env.DL_PROXY_SECRET || '';
    headers['X-Forwarded-For'] = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '';
    headers['X-Forwarded-Proto'] = req.headers['x-forwarded-proto'] || 'https';
    const upReq = http.request(
      { host: '127.0.0.1', port: 8100, path: p + (url.search || ''), method: req.method, headers },
      (upRes) => {
        const rh = { ...upRes.headers };
        delete rh.connection;
        delete rh['transfer-encoding'];
        res.writeHead(upRes.statusCode, rh);
        upRes.pipe(res);
      });
    upReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('下载服务反代失败');
      } else { res.destroy(); }
    });
    req.on('aborted', () => upReq.destroy());
    req.pipe(upReq);
    return;
  }

  // ===== 2FA 验证器反代（/2fa/* -> :8099，登录鉴权已前置）=====
  // 2fa 子域名（Cloudflare 隧道）根路径与 /api/2fa/* 也映射到这里
  const is2faHost = String(req.headers.host || "").toLowerCase().startsWith("2fa.");
  if (p === "/2fa" || p.startsWith("/2fa/") || (is2faHost && (p === "/" || p.startsWith("/api/2fa/")))) {
    let rest = p.startsWith("/2fa") ? (p.slice(4) || "/") : p;
    rest += url.search || "";
    try {
      const up = await fetch("http://127.0.0.1:8099" + rest, {
        method: req.method,
        headers: {
          "Host": "127.0.0.1:8099",
          "Accept": req.headers.accept || "*/*",
          "Content-Type": req.headers["content-type"] || "application/json",
          "X-2FA-Auth": "ok",
        },
        body: ["POST","PUT","PATCH","DELETE"].includes(req.method) ? await (async () => {
          let b = ""; for await (const c of req) b += c; return b;
        })() : undefined,
        signal: AbortSignal.timeout(30000),
      });
      res.writeHead(up.status, {
        "Content-Type": up.headers.get("content-type") || "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "X-Frame-Options": "DENY",
      });
      return res.end(Buffer.from(await up.arrayBuffer()));
    } catch (e) {
      res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      return res.end("2FA 反代失败: " + String(e).slice(0, 200));
    }
  }

  // ===== 中转站反代（/relay* -> :{RELAY_PORT}）=====

  if (p === '/relay') {

    res.writeHead(302, { 'Location': '/relay/' });

    return res.end();

  }

  if (p.startsWith('/relay/')) {

    // 必须带上 query，否则 /relay/api/accounts?credit=1 的 credit 会被吃掉
    let rest = p.slice('/relay'.length) + (url.search || '');

    try {

      const up = await fetch(`http://127.0.0.1:${RELAY_PORT}${rest}`, {

        method: req.method,

        headers: {

          'Host': `127.0.0.1:${RELAY_PORT}`,

          'Accept': req.headers.accept || '*/*',

          'Content-Type': req.headers['content-type'] || 'application/json',
          'X-Relay-Admin': process.env.RELAY_API_KEY || '',

        },

        body: ['POST','PUT','PATCH','DELETE'].includes(req.method) ? await (async () => {

          let b = ''; for await (const c of req) b += c; return b;

        })() : undefined,

        signal: AbortSignal.timeout(180000),

      });

      const headers = { 'Content-Type': up.headers.get('content-type') || 'text/html; charset=utf-8' };

      res.writeHead(up.status, headers);

      return res.end(Buffer.from(await up.arrayBuffer()));

    } catch (e) {

      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });

      return res.end('中转站反代失败: ' + String(e).slice(0, 200));

    }

  }



  // ===== SnowLuma WebUI 反代（/snowluma/* -> :5099）=====
  if (p === '/snowluma' || p.startsWith('/snowluma/')) {
    let rest = (p === '/snowluma' ? '/' : p.slice('/snowluma'.length)) + (url.search || '');
    try {
      const up = await fetch(`http://127.0.0.1:${SL_WEBUI}` + rest, {
        method: req.method,
        headers: {
          'Host': `127.0.0.1:${SL_WEBUI}`,
          'Accept': req.headers.accept || '*/*',
          'Content-Type': req.headers['content-type'] || 'application/json',
          'Cookie': req.headers.cookie || '',
          'Authorization': req.headers.authorization || '',
          // SnowLuma 前端把会话令牌放在 X-SnowLuma-Token 里（不是 Authorization），
          // 不转发的话登录成功后的所有 API 都会 401，自动免密跳转看起来像失效（2026-12-25）
          'X-SnowLuma-Token': req.headers['x-snowluma-token'] || '',
        },
        body: ['POST','PUT','PATCH','DELETE'].includes(req.method) ? await (async () => {
          let b = ''; for await (const c of req) b += c; return b;
        })() : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(30000),
      });

      const loc = up.headers.get('location');
      if (loc) {
        res.writeHead(up.status, { 'Location': loc.startsWith('/') ? '/snowluma' + loc : loc });
        return res.end();
      }

      const headers = { 'Content-Type': up.headers.get('content-type') || 'text/html; charset=utf-8' };
      const sc = up.headers.get('set-cookie');
      if (sc) headers['Set-Cookie'] = sc;
      // SnowLuma JS 被反代改写过且文件名不变，必须禁缓存，
      // 否则浏览器/Cloudflare 会拿修复前的旧 JS，自动登录失效（2026-12-20）
      if (/text\/html|javascript|text\/css/.test(headers['Content-Type'])) {
        headers['Cache-Control'] = 'no-store';
      }
      res.writeHead(up.status, headers);
      let body = Buffer.from(await up.arrayBuffer());

      const ct = headers['Content-Type'] || '';
      if (ct.includes('text/html') || ct.includes('javascript')) {
        let html = body.toString('utf8');
        html = html.replace(/(src|href)="\/(assets|favicon|logo\.png)/g, '$1="/snowluma/$2');
        // 资源 URL 加版本号，破掉已缓存的旧 JS/CSS
        html = html.replace(/(src|href)="\/snowluma\/assets\/([^"]+\.(?:js|css))"/g, '$1="/snowluma/assets/$2?v=20261220b"');
        // SnowLuma 前端用绝对路径调 /api/*，挂在 /snowluma/ 子路径下必须改写，
        // 否则 ?token= 自动登录请求会打到 dashboard 根路径而失败（2026-12-20 迁移后发现）
        html = html.replace(/(["'`])\/(api|ui-asset)\//g, '$1/snowluma/$2/');
        body = Buffer.from(html, 'utf8');
      }
      return res.end(body);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('SnowLuma 反代失败: ' + String(e).slice(0, 160));
    }
  }

  // ===== noVNC 反代（/vnc/* -> :6081，扫码登录用）=====
  if (p === '/vnc' || p.startsWith('/vnc/')) {
    let rest = (p === '/vnc' ? '/' : p.slice('/vnc'.length)) + (url.search || '');
    try {
      const up = await fetch(`http://127.0.0.1:${SL_VNC}` + rest, {
        method: req.method,
        headers: {
          'Host': `127.0.0.1:${SL_VNC}`,
          'Accept': req.headers.accept || '*/*',
          'Content-Type': req.headers['content-type'] || 'application/json',
          'Cookie': req.headers.cookie || '',
        },
        body: ['POST','PUT','PATCH','DELETE'].includes(req.method) ? await (async () => {
          let b = ''; for await (const c of req) b += c; return b;
        })() : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(30000),
      });

      const loc = up.headers.get('location');
      if (loc) {
        res.writeHead(up.status, { 'Location': loc.startsWith('/') ? '/vnc' + loc : loc });
        return res.end();
      }

      const headers = { 'Content-Type': up.headers.get('content-type') || 'text/html; charset=utf-8' };
      res.writeHead(up.status, headers);
      return res.end(Buffer.from(await up.arrayBuffer()));
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('noVNC 反代失败: ' + String(e).slice(0, 160));
    }
  }

  // ===== 旧 /napcat 路径兼容：跳到 /snowluma =====
  if (p === '/napcat' || p.startsWith('/napcat/')) {
    res.writeHead(302, { 'Location': '/snowluma' });
    return res.end();
  }

  // ===== 点「SnowLuma」按钮：现签令牌并跳转（免手输密码）=====
  if (p === '/go/snowluma') {
    try {
      const r = await fetch(`http://127.0.0.1:${SL_WEBUI}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: SL_PASSWORD }),
        signal: AbortSignal.timeout(15000),
      });
      const d = await r.json();
      if (!d.success || !d.token) {
        res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(
          '<meta charset="utf-8"><body style="font-family:system-ui;padding:40px">' +
          '<h3>SnowLuma 登录失败</h3><p>' +
          String(d.message || '未知错误').replace(/[<>&]/g, '') +
          '</p><p><a href="http://' + SL_PUBLIC_HOST + ':' + SL_WEBUI + '/">手动登录</a></p>'
        );
      }
      // 注意：SnowLuma 前端读 ?token= 后是当作 password 调 /api/login 的，
      // 所以这里必须放密码，不能放会话令牌。
      res.writeHead(302, {
        'Location': `/snowluma/?token=${encodeURIComponent(SL_PASSWORD)}`,
        'Cache-Control': 'no-store',
      });
      return res.end();
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<meta charset="utf-8"><body style="font-family:system-ui;padding:40px">'
        + '<h3>SnowLuma 不可达</h3><p>' + String(e).slice(0, 200).replace(/[<>&]/g, '') + '</p>');
    }
  }

  if (p === '/api/all') {
    try {
      const [svc, sys, botRaw, pool, extra, rExtra] = await Promise.all([
        getServices(), getSystem(), getBotInfo(), getPool(), extraBotInfo(), relayExtra(),
      ]);
      const { relayUptime, relayMem, ...usage } = rExtra || {};
      const bot = { ...botRaw, ...extra, ...usage };
      Object.assign(svc.relay || {}, { relayUptime, relayMem });
      return json(res, 200, { ok: true, services: svc, system: sys, bot, pool, ts: Date.now() });
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e) });
    }
  }

  if (p === '/api/services') return json(res, 200, await getServices());
  if (p === '/api/system') return json(res, 200, await getSystem());
  if (p === '/api/bot') return json(res, 200, await getBotInfo());
  if (p === '/api/pool') return json(res, 200, await getPool());

  if (p === '/api/logs') {
    const c = url.searchParams.get('container') || 'astrbot';
    const n = parseInt(url.searchParams.get('lines') || '120');
    return json(res, 200, { container: c, lines: await getLogs(c, Math.min(n, 500)) });
  }

  // ---- 静态 ----
  let file = p === '/' ? '/index.html' : p;
  const full = path.join(STATIC_DIR, path.normalize(file).replace(/^(\.\.[\/\\])+/, ''));
  if (fs.existsSync(full) && fs.statSync(full).isFile()) {
    const ext = path.extname(full);
    const ct = MIME[ext] || 'application/octet-stream';

    // HTML 不缓存（每次拿最新），静态资源长缓存
    const isHtml = ct.includes('text/html');
    const cacheControl = isHtml
      ? 'no-cache, must-revalidate'
      : 'public, max-age=86400';

    // gzip 压缩文本类资源
    const textTypes = ['.html', '.css', '.js', '.json', '.svg'];
    const shouldGzip = textTypes.includes(ext) &&
      (req.headers['accept-encoding'] || '').includes('gzip');

    if (shouldGzip) {
      const raw = fs.readFileSync(full);
      const gz = zlib.gzipSync(raw, { level: 6 });
      res.writeHead(200, {
        'Content-Type': ct,
        'Content-Encoding': 'gzip',
        'Content-Length': gz.length,
        'Cache-Control': cacheControl,
        'Vary': 'Accept-Encoding',
      });
      return res.end(gz);
    }

    res.writeHead(200, {
      'Content-Type': ct,
      'Cache-Control': cacheControl,
    });
    return fs.createReadStream(full).pipe(res);
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404 Not Found');
});


// WebSocket upgrade proxy (2026-12-13 batch2): noVNC/SnowLuma/AstrBot WS via
// dashboard same-origin; container ports become loopback-only. Unauth: drop.
server.on('upgrade', (req, socket, head) => {
  const routes = [['/vnc/', SL_VNC], ['/snowluma/', SL_WEBUI], ['/ab/', AB_PORT]];
  const hit = routes.find(([pre]) => req.url.startsWith(pre));
  if (!hit || !checkSession(req)) { socket.destroy(); return; }
  const [pre, port] = hit;
  const upstreamPath = '/' + req.url.slice(pre.length);
  const up = net.connect(port, '127.0.0.1', () => {
    const headers = { ...req.headers, host: '127.0.0.1:' + port };
    let raw = req.method + ' ' + upstreamPath + ' HTTP/' + req.httpVersion + '\r\n';
    for (const [k, v] of Object.entries(headers)) raw += k + ': ' + v + '\r\n';
    raw += '\r\n';
    up.write(raw);
    if (head && head.length) up.write(head);
    up.pipe(socket); socket.pipe(up);
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
});

server.listen(PORT, HOST, () => {
  console.log(`[dashboard] listening on http://${HOST}:${PORT}`);
});
