#!/usr/bin/env python3
"""
生成客户端版本数据（供下载站页面使用）。

为什么需要这个脚本：
  GitHub API 未认证时限流 60 次/小时，而页面每次请求都要展示版本号与文件大小。
  因此由本脚本定期抓取并缓存为 JSON，页面直接读缓存。

输出：默认与脚本同目录 clients.json（可用环境变量 DL_DATA 或命令行参数指定）

用法：
  gen-clients-json.py                    # 抓取并写入默认路径（DL_DATA 或同目录 clients.json）
  gen-clients-json.py /tmp/out.json      # 指定输出
数据源：GitHub Releases API（镜像探测默认关，DL_PROBE_MIRRORS=1 才开；新下载服务不向前端暴露镜像）
"""

import io
import json
import os
import ssl
import subprocess
import sys
import time
import urllib.request
import fcntl

API = "https://api.github.com/repos/{repo}/releases/latest"
UA = "dfy-download/1.0"
OUT_DEFAULT = os.environ.get("DL_DATA") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "clients.json")

# 客户端清单：每个平台下若干客户端，每个客户端列出可下载的「文件变体」
# key      唯一标识
# repo     GitHub 仓库
# name     展示名
# desc     说明
# rec      是否推荐
# assets   变体列表：label 展示标签 / pat 用于匹配资产名的正则
CLIENTS = [
    {
        "key": "clash-verge", "repo": "clash-verge-rev/clash-verge-rev",
        "name": "Clash Verge Rev", "rec": True,
        "desc": "目前最活跃的 Clash 图形客户端，界面现代，支持 TUN 模式",
        "platforms": {
            "windows": [
                {"label": "Windows 安装包 (x64)", "pat": r"_x64-setup\.exe$"},
                {"label": "Windows 安装包 (ARM64)", "pat": r"_arm64-setup\.exe$"},
            ],
            "macos": [
                {"label": "macOS (Apple Silicon)", "pat": r"_aarch64\.dmg$"},
                {"label": "macOS (Intel)", "pat": r"_x64\.dmg$"},
            ],
            "linux": [
                {"label": "Linux .deb (amd64)", "pat": r"_amd64\.deb$"},
                {"label": "Linux .rpm (x86_64)", "pat": r"\.x86_64\.rpm$"},
            ],
        },
    },
    {
        "key": "mihomo-party", "repo": "mihomo-party-org/mihomo-party",
        "name": "Mihomo Party", "rec": False,
        "desc": "基于 Mihomo 内核的一体化客户端，开箱即用，自带订阅管理",
        "platforms": {
            # 注意：该项目同时发布 clash-party-* 与 mihomo-party-* 两套同名资产，
            # 这里统一取 mihomo-party-* 前缀。macOS 是 .pkg 而非 .dmg。
            "windows": [
                {"label": "Windows 安装包 (x64)",
                 "pat": r"^mihomo-party-windows-[0-9.]+-x64-setup\.exe$"},
                {"label": "Windows 安装包 (ARM64)",
                 "pat": r"^mihomo-party-windows-[0-9.]+-arm64-setup\.exe$"},
                {"label": "Windows 便携版 (x64，免安装)",
                 "pat": r"^mihomo-party-windows-[0-9.]+-x64-portable\.7z$"},
                {"label": "Windows 便携版 (ARM64，免安装)",
                 "pat": r"^mihomo-party-windows-[0-9.]+-arm64-portable\.7z$"},
            ],
            "macos": [
                {"label": "macOS (Apple Silicon)",
                 "pat": r"^mihomo-party-macos-[0-9.]+-arm64\.pkg$"},
                {"label": "macOS (Intel)",
                 "pat": r"^mihomo-party-macos-[0-9.]+-x64\.pkg$"},
            ],
            "linux": [
                {"label": "Linux .deb (amd64)",
                 "pat": r"^mihomo-party-linux-[0-9.]+-amd64\.deb$"},
                {"label": "Linux .deb (ARM64)",
                 "pat": r"^mihomo-party-linux-[0-9.]+-arm64\.deb$"},
            ],
        },
    },
    {
        "key": "flclash", "repo": "chen08209/FlClash",
        "name": "FlClash", "rec": False,
        "desc": "Flutter 编写的跨平台客户端，体积小、启动快，全平台统一体验",
        "platforms": {
            "windows": [
                {"label": "Windows 安装包 (x64)", "pat": r"windows-amd64.*\.exe$"},
                {"label": "Windows 安装包 (ARM64)", "pat": r"windows-arm64.*\.exe$"},
                {"label": "Windows 便携版 (x64，免安装)", "pat": r"windows-amd64.*portable\.zip$"},
                {"label": "Windows 便携版 (ARM64，免安装)", "pat": r"windows-arm64.*portable\.zip$"},
            ],
            "android": [
                {"label": "Android APK (arm64-v8a)", "pat": r"android-arm64-v8a.*\.apk$"},
            ],
            "macos": [
                {"label": "macOS (Apple Silicon)", "pat": r"macos-arm64.*\.dmg$"},
                {"label": "macOS (Intel)", "pat": r"macos-amd64.*\.dmg$"},
            ],
            "linux": [
                {"label": "Linux AppImage (amd64)", "pat": r"linux-amd64.*\.AppImage$"},
                {"label": "Linux .deb (amd64)", "pat": r"linux-amd64.*\.deb$"},
            ],
        },
    },
    {
        "key": "cmfa", "repo": "MetaCubeX/ClashMetaForAndroid",
        "name": "Clash Meta for Android", "rec": False,
        "desc": "安卓端老牌客户端（CMFA），基于 Mihomo 内核，稳定省电",
        "platforms": {
            "android": [
                {"label": "Android APK (arm64-v8a，绝大多数手机)", "pat": r"arm64-v8a.*\.apk$"},
                {"label": "Android APK (armeabi-v7a，老旧机型)", "pat": r"armeabi-v7a.*\.apk$"},
                {"label": "Android APK (通用版)", "pat": r"universal.*\.apk$"},
            ],
        },
    },
    {
        "key": "nyanpasu", "repo": "libnyanpasu/clash-nyanpasu",
        "name": "Clash Nyanpasu", "rec": False,
        "desc": "二次元风格客户端，功能齐全（可能为 RC 预发布版）",
        "platforms": {
            "windows": [
                {"label": "Windows 安装包 (x64)", "pat": r"(x64|amd64).*\.exe$"},
                {"label": "Windows 便携版 (x64，免安装)", "pat": r"x86_64_portable\.zip$"},
                {"label": "Windows 便携版 (ARM64，免安装)", "pat": r"aarch64_portable\.zip$"},
            ],
            "macos": [
                {"label": "macOS (Apple Silicon)", "pat": r"(aarch64|arm64).*\.dmg$"},
                {"label": "macOS (Intel)", "pat": r"(x64|amd64).*\.dmg$"},
            ],
            "linux": [
                {"label": "Linux .deb (amd64)", "pat": r"(amd64|x86_64).*\.deb$"},
            ],
        },
    },
    {
        "key": "clashx-meta", "repo": "MetaCubeX/ClashX.Meta",
        "name": "ClashX Meta", "rec": False,
        "desc": "macOS 原生菜单栏客户端，轻量，仅支持 macOS",
        "platforms": {
            "macos": [
                # 注意：该项目发布的是 .zip（非 .dmg），两种都接受以兼容历史版本
                {"label": "macOS 通用版 (Intel + Apple Silicon)", "pat": r"\.(dmg|zip)$"},
            ],
        },
    },
]

# 第三方 GitHub 加速镜像（前缀形式：镜像 + 完整 GitHub URL）
# 注意：可用性以「服务器视角」为准（在服务器上探测），
# 因为本机网络可能无法解析或连接这些镜像域名。
MIRRORS = [
    {"name": "gh-proxy.com", "prefix": "https://gh-proxy.com/"},
    {"name": "gh.llkk.cc", "prefix": "https://gh.llkk.cc/"},
    {"name": "hk.gh-proxy.com", "prefix": "https://hk.gh-proxy.com/"},
    {"name": "ghfast.top", "prefix": "https://ghfast.top/"},
    {"name": "ghproxy.net", "prefix": "https://ghproxy.net/"},
    {"name": "hub.gitmirror.com", "prefix": "https://hub.gitmirror.com/"},
    {"name": "ghproxy.cc", "prefix": "https://ghproxy.cc/"},
]


def log(msg):
    print(msg, flush=True)


def http_get_json(url, timeout=25):
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": "application/vnd.github+json",
    })
    ctx = ssl.create_default_context()
    with urllib.request.urlopen(req, timeout=timeout, context=ctx) as r:
        return json.loads(r.read().decode("utf-8", errors="replace"))


def fetch_release(repo):
    """
    取最新 release。

    注意两个坑：
      1) 仓库改名/转移后，GitHub API 会返回 301。urllib 会自动跟随重定向，
         但**跟随之后的响应体**可能是 {"message":"Moved Permanently","url":...}，
         而 HTTP 状态仍是 200。若不识别，就会把它当成 release 数据，
         结果 assets 为空（曾导致 Mihomo Party 的 macOS 资产全部缺失）。
      2) 该 url 字段指向 /repositories/<id>/releases/latest，需再请求一次。
    """
    def _looks_like_moved(d):
        return (isinstance(d, dict)
                and not d.get("assets")
                and "Moved Permanently" in str(d.get("message", ""))
                and d.get("url"))

    url = API.format(repo=repo)
    for _ in range(4):
        d = http_get_json(url)

        if _looks_like_moved(d):
            url = d["url"]
            continue

        if isinstance(d, dict) and d.get("assets") is not None:
            return d

        # 其他异常形态
        return d

    raise RuntimeError(f"重定向次数过多: {repo}")


def human_size(n):
    if not n:
        return "?"
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024:
            return f"{n:.1f} {unit}" if unit != "B" else f"{n} B"
        n /= 1024
    return f"{n:.1f} TB"


def mirror_prefix(prefix, gh_url):
    """把 GitHub URL 包进镜像前缀。注意前缀以 / 结尾时直接拼接原始 URL。"""
    if prefix.endswith("/"):
        return prefix + gh_url
    return prefix + "/" + gh_url


def probe_mirror(prefix, gh_url, timeout=15):
    """
    探测镜像是否可用。

    为省流量，只请求前 1KB（Range: bytes=0-1023）而不是整个文件
    ——最小的安装包也有 37MB，每 10 分钟探测一次会白白消耗几个 GB。
    部分镜像不支持 Range，此时退回整文件请求但把超时压到 8 秒。
    """
    url = mirror_prefix(prefix, gh_url)
    for extra, to in ((["-r", "0-1023"], timeout), ([], 8)):
        try:
            r = subprocess.run(
                ["/usr/bin/curl", "-sS", "-L", "-o", "/dev/null",
                 "-w", "%{http_code} %{size_download}",
                 "--max-time", str(to)] + extra + [url],
                capture_output=True, text=True, timeout=to + 5,
            )
            if r.returncode != 0:
                if extra:
                    continue          # Range 失败，退回整文件
                return False, (r.stderr or "curl 失败").strip()[:80]
            parts = r.stdout.split()
            code = parts[0] if parts else "000"
            if code in ("200", "206"):
                return True, code
            return False, f"HTTP {code}"
        except subprocess.TimeoutExpired:
            if extra:
                continue
            return False, "超时"
        except Exception as e:  # noqa: BLE001
            return False, str(e)[:80]
    return False, "探测失败"


def main():
    out_path = sys.argv[1] if len(sys.argv) > 1 else OUT_DEFAULT
    os.makedirs(os.path.dirname(out_path), exist_ok=True)

    # 防止上一轮探测未结束时下一轮并发写坏 JSON；进程退出时自动释放。
    lock_f = open(out_path + ".lock", "w")
    fcntl.flock(lock_f, fcntl.LOCK_EX)

    # 先读上一份好数据：单个仓库失败时沿用旧条目，避免页面上卡片突然变少。
    prev = {}
    try:
        with io.open(out_path, encoding="utf-8") as f:
            prev = json.load(f)
    except Exception:  # noqa: BLE001
        prev = {}
    prev_clients = {c.get("key"): c for c in prev.get("clients", []) if c.get("key")}
    used_prev_all = False

    result = {
        "generated": int(time.time()),
        "generated_str": time.strftime("%Y/%m/%d %H:%M:%S", time.localtime()),
        "clients": [],
        "mirrors": [],
    }

    log("=== 抓取各客户端最新 release ===")
    for c in CLIENTS:
        try:
            rel = fetch_release(c["repo"])
        except Exception as e:  # noqa: BLE001
            old = prev_clients.get(c["key"])
            if old:
                result["clients"].append(old)
                log(f"  ⚠️ {c['name']}: {e} -> 沿用上次 {old.get('tag', '')}")
            else:
                log(f"  ❌ {c['name']}: {e}")
            continue

        tag = rel.get("tag_name") or ""
        assets = rel.get("assets", [])
        log(f"  ✅ {c['name']}: {tag} ({len(assets)} 个文件)")

        entry = {
            "key": c["key"], "repo": c["repo"], "name": c["name"],
            "desc": c["desc"], "rec": c.get("rec", False),
            "tag": tag,
            "html_url": rel.get("html_url") or f"https://github.com/{c['repo']}/releases",
            "published_at": (rel.get("published_at") or "")[:10],
            "platforms": {},
        }

        import re
        for plat, variants in c["platforms"].items():
            items = []
            for v in variants:
                rx = re.compile(v["pat"])
                # 排除签名文件
                cands = [a for a in assets
                         if rx.search(a["name"]) and not a["name"].endswith(".sig")]
                if not cands:
                    continue
                a = max(cands, key=lambda x: x.get("size", 0))
                items.append({
                    "label": v["label"],
                    "name": a["name"],
                    "size": a.get("size", 0),
                    "size_h": human_size(a.get("size", 0)),
                    "url": a.get("browser_download_url") or "",
                    "updated_at": (a.get("updated_at") or "")[:10],
                })
            if items:
                entry["platforms"][plat] = items

        old = prev_clients.get(c["key"])
        if not entry["platforms"] and old:
            result["clients"].append(old)
            log(f"  ⚠️ {c['name']}: 没有匹配到资产 -> 沿用上次")
        else:
            result["clients"].append(entry)

    # ---- 镜像探测：优先挑小文件，避免为探测而下载几十 MB ----
    log("\n=== 探测第三方镜像可用性 ===")
    all_assets = []
    for c in result["clients"]:
        for items in c["platforms"].values():
            for it in items:
                all_assets.append(it)
    if not all_assets:
        for c in result["clients"]:
            log(f"  ⚠️ {c['name']} 未匹配到任何资产（检查 assets 匹配规则）")

    probe_url = None
    if all_assets:
        # 探测只需拿到响应头，但镜像对 Range 的支持不一致，
        # 所以挑最小的资产（通常是 APK 之外的 .deb/.zip，几 MB）
        smallest = min(all_assets, key=lambda x: x.get("size") or 0)
        probe_url = smallest.get("url")
        log(f"  探测样本: {smallest.get('name')} ({smallest.get('size_h')})")

    if probe_url and os.environ.get("DL_PROBE_MIRRORS") == "1":
        for m in MIRRORS:
            ok, info = probe_mirror(m["prefix"], probe_url)
            log(f"  {'✅' if ok else '❌'} {m['name']:<18} {info}")
            result["mirrors"].append({
                "name": m["name"], "prefix": m["prefix"], "ok": ok, "info": info,
            })
    else:
        log("  ⚠️ 无可用于探测的资产 URL")

    # 所有镜像都探测失败时，沿用上一次的可用性结果，避免页面按钮集体消失
    if not any(m.get("ok") for m in result["mirrors"]) and prev.get("mirrors"):
        result["mirrors"] = prev["mirrors"]
        log("  ⚠️ 所有镜像探测失败，沿用上一次结果")

    # 一个客户端都没抓到（且没有旧数据）时，绝不覆盖现有文件
    if not result["clients"]:
        if prev.get("clients"):
            result["clients"] = prev["clients"]
            used_prev_all = True
            if prev.get("generated_str"):
                result["generated_str"] = prev["generated_str"]
            log("  ⚠️ 全部抓取失败，整份沿用上一次 clients.json")
        else:
            log("  ❌ 没有任何客户端数据，保留现有文件，不覆盖")
            return 1

    # ---- 写文件（原子替换，避免页面读到半截 JSON） ----
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    tmp_path = out_path + ".tmp"
    with io.open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp_path, out_path)
    try:
        os.chmod(out_path, 0o600)  # 含源地址，只给服务自己读
    except OSError:
        pass

    log(f"\n已写入 {out_path}")
    log(f"  客户端: {len(result['clients'])} 个")
    log(f"  镜像  : {sum(1 for m in result['mirrors'] if m['ok'])}/{len(result['mirrors'])} 可用")

    # 新版页面是动态读 /api/clients，不再生成静态 HTML


if __name__ == "__main__":
    main()
