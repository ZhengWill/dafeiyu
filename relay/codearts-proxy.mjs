#!/usr/bin/env node
/**
 * CodeArts → OpenAI 兼容代理
 * Copyright (c) 2026 ZhengWill — MIT License
 *
 * 为什么需要这一层：
 *   CodeArts 的鉴权是华为云 SDK-HMAC-SHA256 签名（要对每个请求按头签名），
 *   relay 只支持 x-api-key / Bearer 两种简单方式，接不了。
 *   所以这里起一个本地代理，把「OpenAI 请求」翻译成「签名后的 CodeArts 请求」，
 *   relay 就把它当成一个普通的 openai 供应商即可。
 *
 * 关键行为：
 *   · 多账号轮换 —— CodeArts 每账号并发会话上限 3，撞满自动换下一个账号
 *   · 不续期     —— refresh_token 一次性，续期只由 codearts-refresh.timer 做；
 *                   本代理每轮重读账号文件，跳过 disabled 账号，过期只等待/报错，
 *                   绝不自己续期，避免与 timer 抢 token（2026-12-13 第二批修复）
 *   · 剥离思考   —— 默认丢掉 reasoning_content，避免正文被挤出（可用 ?reasoning=1 保留）
 *
 * 环境变量：
 *   CA_ACCOUNTS  账号文件，默认 /root/relay/codearts-accounts.json
 *   CA_PORT      监听端口，默认 8789
 *   CA_KEY       本代理的访问密钥（供 relay 使用），默认从同目录 codearts-proxy.key 读
 */

import fs from 'node:fs';
import http from 'node:http';
import { createHash, createHmac, randomBytes } from 'node:crypto';

const SNAP_HOST = 'https://snap-access.cn-north-4.myhuaweicloud.com';
const EP_CHAT = '/api/v2/chat/completions';

const ACCOUNTS = process.env.CA_ACCOUNTS || '/root/relay/codearts-accounts.json';
const PORT = Number(process.env.CA_PORT || 8789);
const KEY_FILE = '/root/relay/codearts-proxy.key';

const b64u = (b) => Buffer.from(b).toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256Hex = (b) => createHash('sha256').update(b).digest('hex');
const hmacHex = (k, m) => createHmac('sha256', k).update(m).digest('hex');
const hex32 = () => randomBytes(16).toString('hex');


// 日志打码：上游错误文本可能含 token/长串凭据，打印前统一脱敏（2026-12-13 止血）
const redact = (s) => String(s)
  .replace(/("(?:access_token|refresh_token|security_token|token|secret[^"]*)"\s*:\s*")[^"]*/gi, "$1***")
  .replace(/[A-Za-z0-9_\-\.]{24,}/g, "***");

const log = (m) => process.stdout.write(
  `[${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}] ${m}\n`);

// ---------------- 配置 / 代理密钥 ----------------
let proxyKey = process.env.CA_KEY || '';
if (!proxyKey) {
  if (fs.existsSync(KEY_FILE)) {
    proxyKey = fs.readFileSync(KEY_FILE, 'utf8').trim();
  } else {
    proxyKey = 'ca-' + randomBytes(18).toString('hex');
    fs.writeFileSync(KEY_FILE, proxyKey, { mode: 0o600 });
    log(`已生成代理密钥并写入 ${KEY_FILE}`);
  }
}

// ---------------- 账号状态 ----------------
// 账号文件由 codearts-refresh.timer 每 20 分钟续期后改写，本代理不写它。
// 每轮（每次请求 / health / 定时检查）都重读，避免拿着启动时的旧 token。
let store = { accounts: [] };
function loadStore() {
  try {
    store = JSON.parse(fs.readFileSync(ACCOUNTS, 'utf8'));
  } catch (e) {
    log(`✗ 重读账号文件失败: ${e.message}（沿用上次读到的账号）`);
  }
  return store;
}
loadStore();
const accList = () => {
  const a = store.accounts;
  return Array.isArray(a) ? a : Object.values(a || {});
};
// disabled 账号（如 hw098，refresh_token 已失效待重登）一律跳过，绝不尝试续期
const isEnabled = (a) => a && a.enabled !== false && !a.disabled;
const expMs = (a) => (a.expiration ? Date.parse(a.expiration) : 0);
const isUsable = (a) => isEnabled(a) && !!a.token && expMs(a) > Date.now();

// 每个账号当前占用情况（简单轮询 + 失败切换）
let rr = 0;

// ---------------- 续期策略：只读等待，不自己续期 ----------------
// refresh_token 是一次性的：timer 续一次就换新，代理若拿旧文件里的 token 去续
// 必然 invalid 且刷屏。续期唯一归 codearts-refresh.timer（每 20 分钟）。
// 这里只做：重读账号文件 -> 有未过期启用账号就放行；快过期只打一条节流日志；
// 已全部过期则短暂等待重读（等 timer 刚好落盘），仍无可用账号就报错返回。
const lastWarnAt = new Map();
function warnThrottled(key, msg) {
  const now = Date.now();
  if (now - (lastWarnAt.get(key) || 0) < 10 * 60 * 1000) return;
  lastWarnAt.set(key, now);
  log(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureFresh() {
  loadStore();
  const enabled = accList().filter(isEnabled);
  const usable = enabled.filter(isUsable);
  if (usable.length) {
    for (const acc of usable) {
      const leftMin = Math.round((expMs(acc) - Date.now()) / 60000);
      if (leftMin <= 15) {
        warnThrottled(`expiring:${acc.userName}`,
          `⚠ ${acc.userName} token 仅剩 ${leftMin} 分钟，等 codearts-refresh.timer 续期（代理不自行续期）`);
      }
    }
    return usable;
  }
  // 无可用账号：等 timer 落盘，最多 30 秒，每 5 秒重读一次
  warnThrottled('no-usable',
    '⚠ 无未过期的启用账号，重读账号文件等待 timer 续期（代理不自行续期）');
  for (let i = 0; i < 6; i++) {
    await sleep(5000);
    loadStore();
    const retry = accList().filter(isUsable);
    if (retry.length) return retry;
  }
  return [];
}

// ---------------- 请求签名 ----------------
function canonicalURI(path) {
  let out = path.split('/').map(s => encodeURIComponent(s)).join('/');
  if (!out.endsWith('/')) out += '/';
  return out;
}
function canonicalQuery(raw) {
  if (!raw) return '';
  const p = new URLSearchParams(raw);
  const parts = [];
  for (const k of [...new Set(p.keys())].sort())
    for (const v of p.getAll(k).sort())
      parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  return parts.join('&');
}
function sdkDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}
function signRequest(req, bodyBuf, acc) {
  const xDate = sdkDate();
  req.headers.set('X-Sdk-Date', xDate);
  if (acc.token) req.headers.set('X-Security-Token', acc.token);
  const payloadHash = sha256Hex(bodyBuf);
  req.headers.set('X-Sdk-Content-Sha256', payloadHash);
  const url = new URL(req.url);
  const all = [];
  req.headers.forEach((v, k) => all.push([k.toLowerCase(), v.trim()]));
  all.push(['host', url.host]);
  all.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  let ch = '';
  const signed = [];
  for (const [k, v] of all) { ch += `${k}:${v}\n`; signed.push(k); }
  const sh = signed.join(';');
  const cr = [req.method, canonicalURI(url.pathname),
              canonicalQuery(url.search.slice(1)), ch, sh, payloadHash].join('\n');
  const sts = ['SDK-HMAC-SHA256', xDate, sha256Hex(cr)].join('\n');
  req.headers.set('Authorization',
    `SDK-HMAC-SHA256 Access=${acc.accessKeyId}, SignedHeaders=${sh}, Signature=${hmacHex(acc.secretAccessKey, sts)}`);
}

// ---------------- 会话锚点 ----------------
const sessionIdFor = (chatId) => sha256Hex(`codearts-session:${chatId}`).slice(0, 32);

function chatIdFor(messages) {
  const first = (messages || []).find(m => m?.role === 'user');
  const anchor = first ? `user\u0000${JSON.stringify(first.content)}` : hex32();
  return sha256Hex(anchor).slice(0, 32);
}

// ---------------- 调上游 ----------------
async function callCodeArts(acc, openaiBody) {
  const chatId = chatIdFor(openaiBody.messages);
  const body = {
    messages: openaiBody.messages,
    max_tokens: openaiBody.max_tokens ?? 4096,
    model: openaiBody.model,
    stream: true,
    chat_id: chatId,
    prompt_cache_key: chatId,
    tool_stream: true,
    stream_options: { include_usage: true },
  };
  for (const k of ['temperature', 'top_p', 'stop', 'tools', 'tool_choice', 'user',
                   'presence_penalty', 'frequency_penalty', 'reasoning_effort']) {
    if (openaiBody[k] !== undefined) body[k] = openaiBody[k];
  }
  const bodyStr = JSON.stringify(body);
  const req = new Request(`${SNAP_HOST}${EP_CHAT}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'text/event-stream',
      'X-Language': 'zh-cn',
      'x-snap-traceid': hex32(),
      'x-auth-token': acc.token,
      'Agent-Type': 'PromptCenter',
      'Session-Id': sessionIdFor(chatId),
    },
    body: bodyStr,
  });
  signRequest(req, Buffer.from(bodyStr), acc);
  const res = await fetch(req, { signal: AbortSignal.timeout(180000) });
  return { res, chatId };
}

/** 把 CodeArts 的 SSE 读成 { content, reasoning, usage, error } */
async function readStream(res) {
  const text = await res.text();
  let content = '', reasoning = '', usage = null, error = null;
  // 纯 JSON 错误（400 时）
  if (text.trim().startsWith('{')) {
    try {
      const j = JSON.parse(text);
      if (j.error_code) return { content, reasoning, usage, error: { code: j.error_code, msg: j.error_msg } };
    } catch {}
  }
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('data:')) continue;
    const p = t.slice(5).trim();
    if (p === '[DONE]' || !p) continue;
    let j;
    try { j = JSON.parse(p); } catch { continue; }
    if (j.error_code) { error = { code: j.error_code, msg: j.error_msg }; break; }
    const d = j.choices?.[0]?.delta;
    if (d?.content) content += d.content;
    if (d?.reasoning_content) reasoning += d.reasoning_content;
    if (j.usage) usage = j.usage;
    if (typeof j.text === 'string' && j.text !== '[DONE]') content += j.text;
  }
  return { content, reasoning, usage, error };
}

// ---------------- HTTP ----------------
const sendJson = (res, code, obj) => {
  const buf = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length });
  res.end(buf);
};

function authOk(req) {
  if (!proxyKey) return true;
  const h = req.headers['authorization'] || '';
  return h.replace(/^Bearer\s+/i, '').trim() === proxyKey;
}

async function handleChat(req, res, openaiBody) {
  const accounts = await ensureFresh();
  if (!accounts.length) {
    return sendJson(res, 503, { error: { message: 'CodeArts 没有未过期的启用账号（等 refresh timer 续期或账号需重新登录）', type: 'no_account' } });
  }

  const wantReasoning = /[?&]reasoning=1/.test(req.url || '');
  const errors = [];
  const order = accounts.map((_, i) => accounts[(rr + i) % accounts.length]);
  rr = (rr + 1) % accounts.length;

  for (const acc of order) {
    let out;
    try {
      out = await callCodeArts(acc, openaiBody);
    } catch (e) {
      errors.push(`${acc.userName}: ${e.message.slice(0, 80)}`);
      continue;
    }
    const r = await readStream(out.res);

    if (r.error) {
      const full = `CodeArts ${r.error.code} ${r.error.msg || ''}`;
      errors.push(`${acc.userName}: ${full.slice(0, 100)}`);
      // 会话满 → 换账号重试；其它错误也换（可能别号没这限制）
      continue;
    }
    // 正文为空就当失败往下试。
    // 注意：CodeArts 会先吐 reasoning_content，小 max_tokens 时正文可能被挤空，
    // 这时如果返回 200 + 空 content，机器人会发一条空消息出去 —— 比失败更糟。
    const usable = wantReasoning ? (r.content || r.reasoning) : r.content;
    if (!usable) {
      errors.push(`${acc.userName}: 空响应（reasoning ${r.reasoning.length} 字但无正文）`);
      continue;
    }

    const msg = { role: 'assistant', content: r.content };
    if (wantReasoning && r.reasoning) msg.reasoning_content = r.reasoning;

    const usage = {
      prompt_tokens: r.usage?.prompt_tokens ?? r.usage?.input_tokens ?? 0,
      completion_tokens: r.usage?.completion_tokens ?? r.usage?.output_tokens ?? 0,
      total_tokens: (r.usage?.total_tokens)
        ?? ((r.usage?.prompt_tokens ?? 0) + (r.usage?.completion_tokens ?? 0)),
    };

    return sendJson(res, 200, {
      id: 'chatcmpl-' + randomBytes(12).toString('hex'),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: openaiBody.model,
      choices: [{ index: 0, message: msg, finish_reason: 'stop' }],
      usage,
    });
  }

  return sendJson(res, 503, {
    error: { message: 'CodeArts 所有账号都失败', type: 'all_accounts_failed', detail: errors },
  });
}

const server = http.createServer(async (req, res) => {
  const url = req.url || '/';

  if (req.method === 'GET' && url.startsWith('/health')) {
    loadStore();
    return sendJson(res, 200, {
      ok: true,
      accounts: accList().map(a => ({
        userName: a.userName,
        enabled: isEnabled(a),
        expiresAt: a.expiration,
        tokenLeftMin: a.expiration ? Math.round((Date.parse(a.expiration) - Date.now()) / 60000) : null,
      })),
    });
  }

  if (!authOk(req)) {
    return sendJson(res, 401, { error: { message: 'unauthorized', type: 'auth' } });
  }

  if (req.method === 'GET' && url.startsWith('/v1/models')) {
    const ids = ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017', 'kimi-k3.1-pro',
                 'glm-5.3', 'glm-5.3-flash', 'openpangu-2.1-pro', 'openpangu-2.0-pro'];
    return sendJson(res, 200, {
      object: 'list',
      data: ids.map(id => ({ id, object: 'model', created: 1700000000, owned_by: 'codearts' })),
    });
  }

  if (req.method === 'POST' && url.startsWith('/v1/chat/completions')) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
    catch { return sendJson(res, 400, { error: { message: 'invalid json' } }); }
    try {
      return await handleChat(req, res, body);
    } catch (e) {
      return sendJson(res, 500, { error: { message: String(e.message || e) } });
    }
  }

  return sendJson(res, 404, { error: { message: 'not found' } });
});

server.listen(PORT, '127.0.0.1', () => log(`listening on 127.0.0.1:${PORT}`));

// 每 20 分钟重读账号文件检查有效期（不续期，续期归 codearts-refresh.timer）
setInterval(() => ensureFresh().catch(() => {}), 20 * 60 * 1000);