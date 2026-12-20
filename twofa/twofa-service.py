#!/usr/bin/env python3
"""
TOTP 验证器后端（仅监听 127.0.0.1，由 nginx 代理并做登录校验）

设计要点：
  - 密钥存服务器，但落盘用 Fernet 加密，密钥在 /etc/twofa.key（600 root）
  - TOTP 在服务器算，只把 6 位码发给浏览器，密钥永不下发
  - 不信任外网：只 bind 127.0.0.1，nginx 传 X-2FA-Auth: ok 才放行
"""
import base64
import binascii
import hashlib
import hmac
import json
import os
import re
import struct
import sys
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, unquote

from cryptography.fernet import Fernet, InvalidToken

VAULT = "/var/lib/twofa/vault.json"
INDEX = "/root/twofa/index.html"
KEYFILE = "/etc/twofa.key"
BIND = ("127.0.0.1", 8099)
MAX_BODY = 256 * 1024

ALGOS = {"SHA1": hashlib.sha1, "SHA256": hashlib.sha256, "SHA512": hashlib.sha512}


# ---------------- 存储 ----------------
def _fernet():
    with open(KEYFILE, "rb") as f:
        return Fernet(f.read().strip())


def load_items():
    if not os.path.exists(VAULT):
        return []
    with open(VAULT, "rb") as f:
        raw = f.read()
    if not raw.strip():
        return []
    try:
        plain = _fernet().decrypt(raw)
    except InvalidToken:
        raise RuntimeError("vault 解密失败：密钥不匹配或文件损坏")
    data = json.loads(plain.decode("utf-8"))
    return data.get("items", [])


def save_items(items):
    os.makedirs(os.path.dirname(VAULT), exist_ok=True)
    payload = json.dumps({"version": 1, "items": items}, ensure_ascii=False).encode("utf-8")
    blob = _fernet().encrypt(payload)
    tmp = VAULT + ".tmp"
    with open(tmp, "wb") as f:
        f.write(blob)
    os.chmod(tmp, 0o600)
    os.replace(tmp, VAULT)


# ---------------- TOTP ----------------
def norm_secret(s):
    """把各种写法的 secret 统一成 base32（无填充、大写）"""
    s = (s or "").strip().replace(" ", "").replace("-", "")
    if not s:
        raise ValueError("secret 为空")
    if re.fullmatch(r"[A-Za-z2-7]+=*", s):
        b32 = s.upper().rstrip("=")
        # 校验可解码
        pad = "=" * ((8 - len(b32) % 8) % 8)
        base64.b32decode(b32 + pad)
        return b32
    # 当作 base64（2FAS 导出就是这种）
    try:
        raw = base64.b64decode(s + "=" * ((4 - len(s) % 4) % 4))
        return base64.b32encode(raw).decode().rstrip("=")
    except (binascii.Error, ValueError):
        raise ValueError("secret 既不是 base32 也不是 base64")


def totp(secret_b32, digits=6, period=30, algorithm="SHA1", now=None):
    algo = ALGOS.get((algorithm or "SHA1").upper(), hashlib.sha1)
    pad = "=" * ((8 - len(secret_b32) % 8) % 8)
    key = base64.b32decode(secret_b32 + pad)
    counter = int((now if now is not None else time.time()) // period)
    mac = hmac.new(key, struct.pack(">Q", counter), algo).digest()
    off = mac[-1] & 0x0F
    code = (struct.unpack(">I", mac[off:off + 4])[0] & 0x7FFFFFFF) % (10 ** int(digits))
    return str(code).zfill(int(digits))


# ---------------- 导入解析 ----------------
def parse_otpauth(uri):
    u = urlparse(uri.strip())
    if u.scheme.lower() != "otpauth":
        raise ValueError("不是 otpauth:// 链接")
    if u.netloc.lower() not in ("totp", "hotp"):
        raise ValueError("只支持 TOTP")
    q = parse_qs(u.query)
    secret = (q.get("secret") or [""])[0]
    label = unquote(u.path.lstrip("/"))
    issuer = (q.get("issuer") or [""])[0]
    if not issuer and ":" in label:
        issuer = label.split(":", 1)[0].strip()
    name = label.split(":", 1)[1].strip() if ":" in label else label
    return {
        "name": name or issuer or "未命名",
        "issuer": issuer or "",
        "secret": norm_secret(secret),
        "digits": int((q.get("digits") or ["6"])[0]),
        "period": int((q.get("period") or ["30"])[0]),
        "algorithm": (q.get("algorithm") or ["SHA1"])[0].upper(),
    }


def parse_2fas(obj):
    out = []
    for s in (obj.get("services") or []):
        otp = s.get("otp") or {}
        if (otp.get("tokenType") or "TOTP").upper() != "TOTP":
            continue
        try:
            sec = norm_secret(s.get("secret") or "")
        except ValueError:
            continue
        out.append({
            "name": otp.get("account") or otp.get("label") or s.get("name") or "未命名",
            "issuer": otp.get("issuer") or "",
            "secret": sec,
            "digits": int(otp.get("digits") or 6),
            "period": int(otp.get("period") or 30),
            "algorithm": (otp.get("algorithm") or "SHA1").upper(),
        })
    return out


def parse_bulk(text):
    text = (text or "").strip()
    if not text:
        raise ValueError("内容为空")
    if text.startswith("{"):
        return parse_2fas(json.loads(text))
    items = []
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        items.append(parse_otpauth(line))
    return items


# ---------------- HTTP ----------------
class Handler(BaseHTTPRequestHandler):
    server_version = "2fa/1.0"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s %s\n" % (time.strftime("%H:%M:%S"), self.command, urlparse(self.path).path))

    # -- helpers --
    _hits = {}
    def _rate(self, limit):
        now = time.time(); key = (self.client_address[0], self.command)
        hits = [t for t in self._hits.get(key, []) if now - t < 60]
        if len(hits) >= limit:
            return False
        hits.append(now); self._hits[key] = hits; return True

    def _send(self, code, obj, ctype="application/json; charset=utf-8"):
        body = obj if isinstance(obj, bytes) else json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(body)

    def _authed(self):
        return self.headers.get("X-2FA-Auth") == "ok"

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0:
            return {}
        if n > MAX_BODY:
            raise ValueError("请求体过大")
        return json.loads(self.rfile.read(n).decode("utf-8"))

    def _guard(self):
        if not self._authed():
            self._send(403, {"error": "unauthorized"})
            return False
        return True

    # -- routes --
    def do_GET(self):
        if not self._guard():
            return
        if not self._rate(240):
            return self._send(429, {"error": "too many requests"})
        path = urlparse(self.path).path
        if path in ("/", "/index.html"):
            try:
                with open(INDEX, "rb") as f:
                    return self._send(200, f.read(), "text/html; charset=utf-8")
            except OSError:
                return self._send(500, {"error": "ui missing"})
        try:
            if path == "/api/2fa/list":
                items = load_items()
                return self._send(200, {"items": [
                    {k: it[k] for k in ("id", "name", "issuer", "digits", "period", "algorithm")}
                    for it in items
                ]})
            if path == "/api/2fa/codes":
                now = time.time()
                out = []
                for it in load_items():
                    period = int(it.get("period") or 30)
                    out.append({
                        "id": it["id"],
                        "name": it.get("name", ""),
                        "issuer": it.get("issuer", ""),
                        "code": totp(it["secret"], it.get("digits", 6), period,
                                     it.get("algorithm", "SHA1"), now),
                        "period": period,
                        "remaining": round(period - (now % period), 2),
                    })
                return self._send(200, {"items": out, "server_time": int(now)})
            if path == "/api/2fa/export":
                lines = []
                for it in load_items():
                    label = (it.get("issuer") + ":" if it.get("issuer") else "") + it.get("name", "")
                    q = "secret=%s&digits=%s&period=%s&algorithm=%s" % (
                        it["secret"], it.get("digits", 6), it.get("period", 30),
                        it.get("algorithm", "SHA1"))
                    if it.get("issuer"):
                        q += "&issuer=" + it["issuer"]
                    lines.append("otpauth://totp/%s?%s" % (label, q))
                return self._send(200, "\n".join(lines).encode("utf-8"),
                                  "text/plain; charset=utf-8")
            self._send(404, {"error": "not found"})
        except Exception as e:  # noqa: BLE001
            self._send(500, {"error": str(e)[:300]})

    def do_POST(self):
        if not self._guard():
            return
        if not self._rate(30):
            return self._send(429, {"error": "too many requests"})
        path = urlparse(self.path).path
        try:
            body = self._body()
            items = load_items()

            if path == "/api/2fa/add":
                if body.get("otpauth"):
                    item = parse_otpauth(body["otpauth"])
                else:
                    item = {
                        "name": (body.get("name") or "").strip(),
                        "issuer": (body.get("issuer") or "").strip(),
                        "secret": norm_secret(body.get("secret") or ""),
                        "digits": int(body.get("digits") or 6),
                        "period": int(body.get("period") or 30),
                        "algorithm": (body.get("algorithm") or "SHA1").upper(),
                    }
                if not item["name"]:
                    return self._send(400, {"error": "名称不能为空"})
                item["id"] = uuid.uuid4().hex[:12]
                item["created"] = int(time.time())
                items.append(item)
                save_items(items)
                return self._send(200, {"ok": True, "id": item["id"]})

            if path == "/api/2fa/import":
                parsed = parse_bulk(body.get("text") or "")
                added = 0
                for p in parsed:
                    p["id"] = uuid.uuid4().hex[:12]
                    p["created"] = int(time.time())
                    items.append(p)
                    added += 1
                save_items(items)
                return self._send(200, {"ok": True, "added": added})

            if path == "/api/2fa/del":
                tid = body.get("id")
                left = [it for it in items if it["id"] != tid]
                if len(left) == len(items):
                    return self._send(404, {"error": "没找到"})
                save_items(left)
                return self._send(200, {"ok": True})

            self._send(404, {"error": "not found"})
        except ValueError as e:
            self._send(400, {"error": str(e)[:300]})
        except Exception as e:  # noqa: BLE001
            self._send(500, {"error": str(e)[:300]})


def main():
    for p in (KEYFILE,):
        if not os.path.exists(p):
            sys.exit("缺少 %s，先运行初始化" % p)
    srv = ThreadingHTTPServer(BIND, Handler)
    srv.daemon_threads = True
    print("2fa service listening on %s:%d" % BIND, flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
