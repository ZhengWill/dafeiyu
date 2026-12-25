#!/usr/bin/env python3
"""大肥鱼下载服务（杭州机版）—— Python 标准库单文件服务，仿 twofa 挂法。

为什么不用 nginx+Lua：新机是宝塔镜像，装 lua 模块要动 nginx 编译/模块，
且原 Lua 逻辑靠 shell 调 curl/openssl/base64 拼凑，维护成本高。
本服务只听 127.0.0.1，由 dashboard 登录后反代（与 twofa 一致），
标准库足够：流式转发、Range 透传、限速、并发限制都在这里做。

鉴权（二选一，可同时开）：
  A. dashboard 反代：dashboard 登录后反代时带上
       X-DFY-User: <用户名>
       X-DFY-Proxy-Secret: <与 DL_PROXY_SECRET 相同>
     dashboard 必须先剥掉客户端自带的 X-DFY-* 头再设置自己的。
  B. 单密码（沿用原下载站口径：无用户名、只有访问密码）：
     配 DL_PASSWORD_HASH 后，/api/login 可登录发会话 cookie。
     生成哈希：  printf '%s' '密码' | python3 server.py --hash-password
  两样都没配时 fail-closed：页面壳子能打开，数据与下载一律 401。

数据：clients.json 沿用原 schema（generated/generated_str/clients/mirrors），
原 gen-clients-json.py 可继续生成。源 URL 只在服务器端使用，
/api/clients 返回的脱敏数据不含 url/html_url/mirrors，下载走 /dl/<key>/<平台>/<序号>。

环境变量见 download.env.example / README.md。
日志不记：密码、cookie、源 URL、query string。只记方法/路径/状态/字节/文件名。
"""
import base64
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
HOST = os.environ.get("DL_HOST", "127.0.0.1")
PORT = int(os.environ.get("DL_PORT", "8100"))
DATA_PATH = os.environ.get("DL_DATA", os.path.join(HERE, "clients.json"))
INDEX_PATH = os.environ.get("DL_INDEX", os.path.join(HERE, "index.html"))
BASE_PATH = "/" + os.environ.get("DL_BASE_PATH", "/download").strip("/")  # 如 /download
PROXY_SECRET = os.environ.get("DL_PROXY_SECRET", "")
PASSWORD_HASH = os.environ.get("DL_PASSWORD_HASH", "")
SESSION_SECRET = os.environ.get("DL_SESSION_SECRET", "") or secrets.token_hex(32)
SESSION_TTL = int(os.environ.get("DL_SESSION_TTL", "43200"))  # 12h，与原站一致
RATE_KBPS = int(os.environ.get("DL_RATE_KBPS", "16384"))  # 每连接限速 KB/s，0=不限
MAX_PER_IP = int(os.environ.get("DL_MAX_PER_IP", "3"))  # 每 IP 并发下载数
ALLOW_HTTP = os.environ.get("DL_ALLOW_HTTP", "") == "1"  # 仅本地测试用
ALLOW_PRIVATE = os.environ.get("DL_ALLOW_PRIVATE", "") == "1"  # 仅本地测试用
USE_ENV_PROXY = os.environ.get("DL_USE_ENV_PROXY", "") == "1"  # 仅本地测试用（生产直连回源）
COOKIE_SECURE = os.environ.get("DL_COOKIE_SECURE", "") == "1"
UPSTREAM_TIMEOUT = int(os.environ.get("DL_UPSTREAM_TIMEOUT", "30"))
CHUNK = 65536
COOKIE_NAME = "dfy_dl_session"
TOKEN_TTL = int(os.environ.get("DL_TOKEN_TTL", "300"))  # 下载令牌 5 分钟，与原站一致


def _token_secret():
    return (PROXY_SECRET or SESSION_SECRET or PASSWORD_HASH).encode()


def make_dl_token(path, ip):
    exp = int(time.time()) + TOKEN_TTL
    sig = hmac.new(_token_secret(), f"{path}|{exp}|{ip}".encode(),
                   hashlib.sha256).hexdigest()
    return exp, sig


def verify_dl_token(path, exp_s, sig, ip):
    try:
        exp = int(exp_s)
    except (TypeError, ValueError):
        return "bad"
    if exp < int(time.time()):
        return "expired"
    expect = hmac.new(_token_secret(), f"{path}|{exp}|{ip}".encode(),
                      hashlib.sha256).hexdigest()
    return "ok" if hmac.compare_digest(sig or "", expect) else "bad"

# ---------- clients.json（按 mtime 热加载，增删条目不用重启） ----------
_data_lock = threading.Lock()
_data_cache = {"mtime": None, "data": {"clients": []}}


def load_data():
    try:
        mtime = os.path.getmtime(DATA_PATH)
    except OSError:
        return {"clients": []}
    with _data_lock:
        if _data_cache["mtime"] != mtime:
            try:
                with open(DATA_PATH, encoding="utf-8") as f:
                    _data_cache["data"] = json.load(f)
                _data_cache["mtime"] = mtime
            except Exception as e:  # 坏 JSON 时沿用上一份好数据
                print(f"[dl] clients.json 读取失败，沿用旧数据: {type(e).__name__}", flush=True)
        return _data_cache["data"]


def public_clients(data):
    """脱敏：去掉 url/html_url/repo/mirrors，只给前端展示字段 + 下载序号。"""
    out = []
    for c in data.get("clients", []):
        if not isinstance(c, dict):
            continue
        plats = {}
        for plat, items in (c.get("platforms") or {}).items():
            lst = []
            for i, a in enumerate(items or []):
                if not isinstance(a, dict) or not a.get("url"):
                    continue
                lst.append({
                    "id": i,
                    "label": a.get("label") or a.get("name") or "下载",
                    "name": a.get("name") or "",
                    "size": a.get("size"),
                    "size_h": a.get("size_h") or "",
                    "updated_at": a.get("updated_at") or "",
                })
            if lst:
                plats[plat] = lst
        out.append({
            "key": c.get("key") or "",
            "name": c.get("name") or c.get("key") or "未命名",
            "desc": c.get("desc") or "",
            "rec": bool(c.get("rec")),
            "tag": c.get("tag") or "",
            "published_at": c.get("published_at") or "",
            "platforms": plats,
        })
    return {
        "generated_str": data.get("generated_str") or "",
        "clients": out,
    }


def find_asset(data, key, plat, idx):
    for c in data.get("clients", []):
        if isinstance(c, dict) and c.get("key") == key:
            items = (c.get("platforms") or {}).get(plat) or []
            if 0 <= idx < len(items) and isinstance(items[idx], dict):
                return items[idx]
            return None
    return None


# ---------- 鉴权 ----------
def hash_password(pw):
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt, 240000)
    return "pbkdf2_sha256$240000${}${}".format(
        base64.b64encode(salt).decode(), base64.b64encode(dk).decode())


def check_password(pw):
    if not PASSWORD_HASH or not isinstance(pw, str) or len(pw) > 256:
        return False
    try:
        algo, iters, salt_b64, hash_b64 = PASSWORD_HASH.split("$")
        if algo != "pbkdf2_sha256":
            return False
        dk = hashlib.pbkdf2_hmac(
            "sha256", pw.encode(), base64.b64decode(salt_b64), int(iters))
        return hmac.compare_digest(dk, base64.b64decode(hash_b64))
    except Exception:
        return False


def make_session():
    exp = str(int(time.time()) + SESSION_TTL)
    sig = hmac.new(SESSION_SECRET.encode(), exp.encode(), hashlib.sha256).hexdigest()
    return f"{exp}.{sig}"


def check_session(token):
    if not token or "." not in token:
        return False
    exp, sig = token.rsplit(".", 1)
    if not exp.isdigit() or int(exp) < time.time():
        return False
    expect = hmac.new(SESSION_SECRET.encode(), exp.encode(), hashlib.sha256).hexdigest()
    return hmac.compare_digest(sig, expect)


_login_fails = {}  # ip -> [count, window_start]
_login_lock = threading.Lock()


def login_rate_limited(ip):
    now = time.time()
    with _login_lock:
        cnt, start = _login_fails.get(ip, (0, now))
        if now - start > 900:
            cnt, start = 0, now
        _login_fails[ip] = (cnt, start)
        return cnt >= 10


def login_failed(ip):
    now = time.time()
    with _login_lock:
        cnt, start = _login_fails.get(ip, (0, now))
        if now - start > 900:
            cnt, start = 0, now
        _login_fails[ip] = (cnt + 1, start)


def login_succeeded(ip):
    with _login_lock:
        _login_fails.pop(ip, None)


# ---------- 上游安全 ----------
def host_is_public(hostname):
    """拒绝解析到内网/环回/链路本地的源（防配置被改后变成 SSRF 跳板）。
    注：校验与实际连接各解析一次 DNS，存在 TOCTOU；源 URL 来自服务器端
    clients.json（非用户输入），风险可接受，见 README。"""
    if ALLOW_PRIVATE:
        return True
    try:
        infos = socket.getaddrinfo(hostname, None)
    except OSError:
        return False
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if (ip.is_private or ip.is_loopback or ip.is_link_local
                or ip.is_multicast or ip.is_reserved or ip.is_unspecified):
            return False
    return bool(infos)


def validate_upstream(url):
    p = urllib.parse.urlsplit(url)
    if p.scheme not in (("https", "http") if ALLOW_HTTP else ("https",)):
        return False
    if not p.hostname or p.username or p.password:
        return False
    return host_is_public(p.hostname)


class _RedirectGuard(urllib.request.HTTPRedirectHandler):
    max_redirections = 5

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not validate_upstream(newurl):
            raise urllib.error.URLError("redirect target not allowed")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


# 默认忽略环境里的 http_proxy 等变量，生产直连回源，避免被意外代理
_opener = urllib.request.build_opener(
    _RedirectGuard,
    urllib.request.ProxyHandler() if USE_ENV_PROXY else urllib.request.ProxyHandler({}))

# ---------- 并发限制 ----------
_active = {}
_active_lock = threading.Lock()


def acquire_slot(ip):
    with _active_lock:
        if _active.get(ip, 0) >= MAX_PER_IP:
            return False
        _active[ip] = _active.get(ip, 0) + 1
        return True


def release_slot(ip):
    with _active_lock:
        _active[ip] = max(0, _active.get(ip, 1) - 1)
        if _active[ip] == 0:
            _active.pop(ip, None)


class Handler(BaseHTTPRequestHandler):
    server_version = "dfy-download"
    protocol_version = "HTTP/1.1"

    # 日志：不记 query / cookie / 源地址
    def log_message(self, fmt, *args):
        path = urllib.parse.urlsplit(self.path).path
        print(f"[dl] {self.client_address[0]} {self.command} {path} "
              f"{fmt % args}", flush=True)

    def client_ip(self):
        # 只信任本机反代转发的 X-Forwarded-For 首段（服务只听 127.0.0.1）
        xff = self.headers.get("X-Forwarded-For", "")
        if xff:
            return xff.split(",")[0].strip() or self.client_address[0]
        return self.client_address[0]

    def route_path(self):
        path = urllib.parse.urlsplit(self.path).path
        if BASE_PATH != "/" and (path == BASE_PATH or path.startswith(BASE_PATH + "/")):
            path = path[len(BASE_PATH):] or "/"
        return path

    def is_authed(self):
        # A. dashboard 反代
        if PROXY_SECRET:
            given = self.headers.get("X-DFY-Proxy-Secret", "")
            user = self.headers.get("X-DFY-User", "")
            if user and hmac.compare_digest(given, PROXY_SECRET):
                return True
        # B. 单密码会话
        cookie = self.headers.get("Cookie", "")
        for part in cookie.split(";"):
            k, _, v = part.strip().partition("=")
            if k == COOKIE_NAME and check_session(v):
                return True
        return False

    def send_json(self, code, obj, extra_headers=None):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_GET(self):
        self.handle_req()

    def do_HEAD(self):
        self.handle_req()

    def do_POST(self):
        self.handle_req()

    def handle_req(self):
        path = self.route_path()
        try:
            if path == "/healthz":
                return self.send_json(200, {"ok": True})
            if path in ("/", "/index.html"):
                return self.serve_index()
            if path == "/api/status":
                return self.send_json(200, {
                    "logged_in": self.is_authed(),
                    "password_login": bool(PASSWORD_HASH),
                })
            if path == "/api/login" and self.command == "POST":
                return self.do_login()
            if path == "/api/logout" and self.command == "POST":
                return self.send_json(200, {"ok": True}, {
                    "Set-Cookie": f"{COOKIE_NAME}=; Path={BASE_PATH}; Max-Age=0; "
                                  "HttpOnly; SameSite=Lax"})
            if path == "/api/clients":
                if not self.is_authed():
                    return self.send_json(401, {"error": "unauthorized"})
                return self.send_json(200, public_clients(load_data()))
            m = re.fullmatch(r"/dl/([A-Za-z0-9._-]+)/([a-z0-9_-]+)/(\d+)", path)
            if m:
                if not self.is_authed():
                    return self.send_json(401, {"error": "unauthorized",
                                                "detail": "请先登录后再下载"})
                # 自动填令牌（原站行为）：无令牌/令牌过期时 302 到带
                # HMAC 令牌的地址，5 分钟有效、绑定路径与客户端 IP；
                # 令牌不写进页面源码，日志不记 query。
                qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                verdict = verify_dl_token(path, (qs.get("e") or [""])[0],
                                          (qs.get("s") or [""])[0],
                                          self.client_ip())
                if verdict == "bad" and (qs.get("s") or [""])[0]:
                    return self.send_json(403, {"error": "token_invalid",
                                                "detail": "下载令牌无效，请回下载页重新点击"})
                if verdict != "ok":
                    exp, sig = make_dl_token(path, self.client_ip())
                    loc = f"{BASE_PATH}{path}?e={exp}&s={sig}"
                    self.send_response(302)
                    self.send_header("Location", loc)
                    self.send_header("Cache-Control", "no-store")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                return self.serve_download(m.group(1), m.group(2), int(m.group(3)))
            return self.send_json(404, {"error": "not_found"})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            print(f"[dl] 内部错误 {type(e).__name__}", flush=True)
            try:
                self.send_json(500, {"error": "internal"})
            except Exception:
                pass

    def serve_index(self):
        try:
            with open(INDEX_PATH, "rb") as f:
                body = f.read()
        except OSError:
            return self.send_json(500, {"error": "index_missing"})
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self' 'unsafe-inline'; "
            "style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
            "connect-src 'self'; base-uri 'self'; frame-ancestors 'self'")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_login(self):
        ip = self.client_ip()
        if not PASSWORD_HASH:
            return self.send_json(403, {"error": "password_login_disabled",
                                        "detail": "请从主控制台登录后进入"})
        if login_rate_limited(ip):
            return self.send_json(429, {"error": "too_many_attempts",
                                        "detail": "尝试次数过多，请 15 分钟后再试"})
        try:
            length = min(int(self.headers.get("Content-Length") or 0), 4096)
        except ValueError:
            length = 0
        raw = self.rfile.read(length) if length else b""
        pw = ""
        ctype = self.headers.get("Content-Type", "")
        try:
            if "application/json" in ctype:
                pw = json.loads(raw or b"{}").get("password", "")
            else:
                pw = urllib.parse.parse_qs(raw.decode("utf-8", "ignore")) \
                    .get("password", [""])[0]
        except Exception:
            pw = ""
        if not check_password(pw):
            login_failed(ip)
            print(f"[dl] 登录失败 ip={ip}", flush=True)
            return self.send_json(401, {"error": "bad_password", "detail": "密码错误"})
        login_succeeded(ip)
        secure = "; Secure" if (COOKIE_SECURE
                                 or self.headers.get("X-Forwarded-Proto") == "https") else ""
        cookie = (f"{COOKIE_NAME}={make_session()}; Path={BASE_PATH}; "
                  f"Max-Age={SESSION_TTL}; HttpOnly; SameSite=Lax{secure}")
        print(f"[dl] 登录成功 ip={ip}", flush=True)
        return self.send_json(200, {"ok": True}, {"Set-Cookie": cookie})

    def serve_download(self, key, plat, idx):
        asset = find_asset(load_data(), key, plat, idx)
        if not asset or not asset.get("url"):
            return self.send_json(404, {"error": "not_found"})
        url = asset["url"]
        if not validate_upstream(url):
            print(f"[dl] 源地址校验未通过 key={key} plat={plat}", flush=True)
            return self.send_json(502, {"error": "upstream_not_allowed"})
        ip = self.client_ip()
        if not acquire_slot(ip):
            return self.send_json(429, {"error": "too_many_downloads",
                                        "detail": "同时下载数已达上限，请稍后再试"})
        sent = 0
        try:
            headers = {"User-Agent": "dfy-download/1.0",
                       "Accept-Encoding": "identity"}
            range_hdr = self.headers.get("Range")
            if range_hdr and re.fullmatch(r"bytes=\d*-\d*(,\d*-\d*)*", range_hdr.strip()):
                headers["Range"] = range_hdr.strip()
            if self.headers.get("If-Range"):
                headers["If-Range"] = self.headers["If-Range"]
            req = urllib.request.Request(url, headers=headers,
                                         method="HEAD" if self.command == "HEAD" else "GET")
            try:
                resp = _opener.open(req, timeout=UPSTREAM_TIMEOUT)
            except urllib.error.HTTPError as e:
                resp = e  # 4xx/5xx 也透传状态码（不透传源地址）
                if e.code not in (200, 206, 416):
                    return self.send_json(e.code if 400 <= e.code < 600 else 502,
                                          {"error": "upstream_status", "status": e.code})
            except Exception as e:
                print(f"[dl] 回源失败 key={key} {type(e).__name__}", flush=True)
                return self.send_json(502, {"error": "upstream_failed"})

            with resp:
                status = resp.status if hasattr(resp, "status") else resp.code
                filename = asset.get("name") or "download"
                filename = re.sub(r'[\r\n"\\/:*?<>|]', "_", filename)[:150] or "download"
                self.send_response(status)
                ctype = resp.headers.get("Content-Type") or "application/octet-stream"
                # 上游若是网页，仍按附件下发，避免在本站域名下渲染外来 HTML
                if "text/html" in ctype:
                    ctype = "application/octet-stream"
                self.send_header("Content-Type", ctype)
                self.send_header(
                    "Content-Disposition",
                    "attachment; filename=\"{}\"; filename*=UTF-8''{}".format(
                        filename.encode("ascii", "ignore").decode() or "download",
                        urllib.parse.quote(filename)))
                for h in ("Content-Length", "Content-Range", "Accept-Ranges",
                          "ETag", "Last-Modified"):
                    v = resp.headers.get(h)
                    if v:
                        self.send_header(h, v)
                if not resp.headers.get("Accept-Ranges"):
                    self.send_header("Accept-Ranges", "bytes")
                self.send_header("Cache-Control", "no-store, private")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Referrer-Policy", "no-referrer")
                self.end_headers()
                if self.command == "HEAD":
                    return
                started = time.monotonic()
                while True:
                    chunk = resp.read(CHUNK)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    sent += len(chunk)
                    if RATE_KBPS > 0:
                        expect = sent / (RATE_KBPS * 1024)
                        delay = started + expect - time.monotonic()
                        if delay > 0:
                            time.sleep(min(delay, 1.0))
            print(f"[dl] 下载完成 key={key} plat={plat} file={filename} bytes={sent}",
                  flush=True)
        finally:
            release_slot(ip)


def main():
    if len(sys.argv) > 1 and sys.argv[1] == "--hash-password":
        pw = sys.stdin.read().rstrip("\n")
        if not pw:
            print("用法: printf '%s' '密码' | python3 server.py --hash-password",
                  file=sys.stderr)
            return 2
        print(hash_password(pw))
        return 0
    if not PROXY_SECRET and not PASSWORD_HASH:
        print("[dl] 警告: DL_PROXY_SECRET 与 DL_PASSWORD_HASH 都未配，"
              "数据/下载将一律 401（fail-closed）", flush=True)
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    print(f"[dl] 监听 {HOST}:{PORT} base={BASE_PATH} data={DATA_PATH}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
