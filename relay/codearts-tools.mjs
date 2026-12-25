
// CodeArts 账号维护：DPoP 续期 + 每日签到
// 协议实现参考 dsh-codearts (MIT, elegant01) 的 auth/upstream 模块
import fs from 'node:fs';
import {
  createHash, createHmac, createPrivateKey, createSign, randomBytes,
} from 'node:crypto';

const STS_HOST = 'https://sts.cn-north-4.myhuaweicloud.com';
const SNAP_HOST = 'https://snap-access.cn-north-4.myhuaweicloud.com';
const BENEFIT_HOST = 'https://opengw.developer.huaweicloud.com';
const PLUGIN_NAME = 'snap_AIIDE';
const PLUGIN_VERSION = '5.2.0';
const CLIENT_ID = 'codearts-agent';

const P256_ORDER = BigInt('0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551');
const P256_HALF = P256_ORDER >> 1n;

const b64u = (buf) => Buffer.from(buf).toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256Hex = (b) => createHash('sha256').update(b).digest('hex');
const hmacHex = (k, m) => createHmac('sha256', k).update(m).digest('hex');
const hex32 = () => randomBytes(16).toString('hex');

// 日志打码：上游错误文本可能含 token/长串凭据，打印前统一脱敏（2026-12-13 止血）
const redact = (s) => String(s)
  .replace(/("(?:access_token|refresh_token|security_token|token|secret[^"]*)"\s*:\s*")[^"]*/gi, "$1***")
  .replace(/[A-Za-z0-9_\-\.]{24,}/g, "***");

function sdkDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth()+1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

// ---------- DPoP ----------
function signDpopProof(jwk, htu) {
  const key = createPrivateKey({ key: jwk, format: 'jwk' });
  const header = { alg: 'ES256', typ: 'dpop+jwt',
    jwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y } };
  const payload = { htm: 'POST', htu, iat: Math.floor(Date.now()/1000),
    jti: randomBytes(16).toString('hex') };
  const input = `${b64u(Buffer.from(JSON.stringify(header)))}.${b64u(Buffer.from(JSON.stringify(payload)))}`;
  const sig = createSign('SHA256').update(input).sign({ key, dsaEncoding: 'ieee-p1363' });
  let sBig = BigInt('0x' + sig.subarray(32, 64).toString('hex'));
  if (sBig > P256_HALF) {
    sBig = P256_ORDER - sBig;
  }
  const s = Buffer.from(sBig.toString(16).padStart(64, '0'), 'hex');
  return `${input}.${b64u(Buffer.concat([sig.subarray(0, 32), s]))}`;
}

// ---------- 刷新 ----------
async function refreshAccount(acc) {
  const htu = `${STS_HOST}/v1/oauth2/tokens`;
  const dpop = signDpopProof(acc.dpopPrivateKey, htu);
  const body = new URLSearchParams({
    client_id: acc.clientId || CLIENT_ID,
    grant_type: 'refresh_token',
    refresh_token: acc.refreshToken,
  }).toString();

  const res = await fetch(htu, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'DPoP': dpop,
      'plugin-name': PLUGIN_NAME,
      'plugin-version': PLUGIN_VERSION,
    },
    body,
    signal: AbortSignal.timeout(30000),
  });

  const text = await res.text();
  if (!res.ok) {
    let hint = '';
    if (text.includes('STS5.1806') || /has been used/i.test(text)) {
      hint = ' [refresh_token 已被别处用掉：桌面端与服务器只能有一方刷新]';
    }
    if (/InvalidDPoPHeader/i.test(text)) {
      hint = ' [DPoP 私钥与 refresh_token 不匹配]';
    }
    throw new Error(`刷新失败 HTTP ${res.status}: ${redact(text).slice(0,200)}${hint}`);
  }

  const j = JSON.parse(text);
  const cred = j.credentials || {};
  return {
    ...acc,
    token: cred.security_token ?? cred.SecurityToken ?? acc.token,
    accessKeyId: cred.access_key_id ?? cred.AccessKeyID ?? acc.accessKeyId,
    secretAccessKey: cred.secret_access_key ?? cred.SecretAccessKey ?? acc.secretAccessKey,
    refreshToken: j.refresh_token ?? j.RefreshToken ?? acc.refreshToken,
    expiration: cred.expiration ?? cred.Expiration ?? acc.expiration,
    userId: j.user_id ?? acc.userId,
    userName: j.user_name ?? acc.userName,
    domainId: j.domain_id ?? acc.domainId,
  };
}

// ---------- 签名请求 ----------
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
function signRequest(req, bodyBuf, cred) {
  const xDate = sdkDate();
  req.headers.set('X-Sdk-Date', xDate);
  if (cred.securityToken) req.headers.set('X-Security-Token', cred.securityToken);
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
    `SDK-HMAC-SHA256 Access=${cred.accessKeyId}, SignedHeaders=${sh}, Signature=${hmacHex(cred.secretAccessKey, sts)}`);
}

async function signedReq(url, method, acc, body) {
  const cred = { accessKeyId: acc.accessKeyId, secretAccessKey: acc.secretAccessKey,
                 securityToken: acc.token };
  const req = new Request(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Language': 'zh-cn',
      'x-snap-traceid': hex32(),
      'x-auth-token': acc.token,
      'Agent-Type': 'PromptCenter',
    },
    ...(body === undefined ? {} : { body }),
  });
  signRequest(req, Buffer.from(body ?? ''), cred);
  const r = await fetch(req, { signal: AbortSignal.timeout(60000) });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { _raw: text.slice(0,200) }; }
  return { status: r.status, data, text };
}

// ---------- 签到 ----------
async function checkin(acc) {
  const r = await signedReq(`${SNAP_HOST}/v1/ops/delivery?channel=IDE`, 'GET', acc, undefined);
  if (r.status !== 200) return { ok: false, msg: `delivery HTTP ${r.status}` };
  const items = r.data?.data?.items || r.data?.items || [];
  const daily = items.find(x => typeof x?.campaignId === 'number'
    && String(x.title || '').includes('每日签到'));
  if (!daily) return { ok: false, msg: '未找到每日签到活动' };
  if (daily.claimable !== true) {
    return { ok: true, skipped: true,
      msg: daily.status === 'CLAIMED' ? '今日已签到' : `状态=${daily.status}` };
  }
  const body = JSON.stringify({
    campaignId: daily.campaignId,
    idempotentKey: hex32(),
    channel: 'IDE',
  });
  const c = await signedReq(`${SNAP_HOST}/v1/ops/claim`, 'POST', acc, body);
  if (c.status === 200 && (c.data?.code === 0 || c.data?.error_code === '0000')) {
    return { ok: true, amount: daily.benefitAmount || 100,
      msg: `+${daily.benefitAmount || 100} 积分` };
  }
  return { ok: false, msg: `claim HTTP ${c.status} ${redact(JSON.stringify(c.data)).slice(0,120)}` };
}

// ---------- 主流程 ----------
const STORE = '/root/relay/codearts-accounts.json';
const store = JSON.parse(fs.readFileSync(STORE, 'utf8'));
const MODE = process.argv[2] || 'all';   // all | refresh | checkin

// 签到日志按「[YYYY/MM/DD HH:MM:SS] ✅/❌」格式输出，relay 面板的
// checkin/status 按这个格式统计当天成功/失败次数（与 WorkBuddy/MiniMax 一致）。
function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `[${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}] `;
}

// 提前多久续期（分钟）。token 实际寿命约 105 分钟，默认 95 表示「每次跑都续」，
// 目的是让服务器尽量抢先，避免和桌面端抢同一个一次性 refresh_token。
const REFRESH_BEFORE_MIN = Number(process.env.CA_REFRESH_BEFORE_MIN || 95);

let changed = false;
for (const [id, acc] of Object.entries(store.accounts)) {
  console.log(`\n===== ${acc.userName || id.slice(0,12)} =====`);

  // 停用的账号直接跳过：它的 refresh_token 可能已被别处用掉，
  // 再试只会一直报 STS5.1806，把日志刷满。
  if (acc.enabled === false) {
    console.log(`  已停用，跳过（${acc.disabledReason || '无说明'}）`);
    continue;
  }

  const expMs = acc.expiration ? Date.parse(acc.expiration) : 0;
  const minsLeft = Math.round((expMs - Date.now()) / 60000);
  console.log(`  token ${minsLeft > 0 ? `剩余 ${minsLeft} 分钟` : `已过期 ${-minsLeft} 分钟`}`);

  let cur = acc;

  // 需要时刷新
  if (MODE === 'all' || MODE === 'refresh') {
    if (minsLeft < REFRESH_BEFORE_MIN) {
      try {
        cur = await refreshAccount(acc);
        store.accounts[id] = cur;
        changed = true;
        console.log(`  ✓ 续期成功，新有效期 ${cur.expiration}`);
      } catch (e) {
        console.log(`  ✗ ${e.message}`);
        if (MODE === 'refresh') continue;
      }
    } else {
      console.log('  有效期充足，跳过续期');
    }
  }

  // 签到
  if (MODE === 'all' || MODE === 'checkin') {
    try {
      const r = await checkin(cur);
      store.accounts[id].lastCheckinAt = Date.now();
      store.accounts[id].lastCheckinOk = r.ok;
      store.accounts[id].lastCheckinMsg = r.msg || '';
      changed = true;
      if (r.skipped) console.log(stamp() + `· 签到: ${r.msg}`);
      else if (r.ok)  console.log(stamp() + `✅ 签到: ${r.msg}`);
      else            console.log(stamp() + `❌ 签到: ${r.msg}`);
    } catch (e) {
      console.log(stamp() + `❌ 签到异常: ${String(e.message||e).slice(0,150)}`);
    }
  }
}

if (changed) {
  const tmp = STORE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, STORE);
  console.log('\n账号文件已更新');
}
