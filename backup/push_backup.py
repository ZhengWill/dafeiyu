"""把 age 加密备份包推送到 GitHub 私有仓库。

走 GitHub Contents API 而不是 git push，理由：
  - 服务器不用装 git 凭据、不用配 SSH key
  - 单次 PUT 就能提交，不用处理 shallow clone
  - 加密包约 50MB，低于 API 100MB 上限

2026-12-13 第二批：只推 .tar.gz.age 加密包，拒绝推送明文 .tar.gz
（包内含 secrets）。私钥不在服务器上，由 Muse 保管。
推送走真 git 协议（blobless 浅克隆 + commit + push）：Contents API 与
Git Data blob API 对 49MB 包都返回 422 too large，git push 上限 100MB/文件。
token 只经环境变量给 credential helper，不写进 clone 配置/命令行。

用法（在服务器上）：
  GITHUB_TOKEN=ghp_xxx python3 push_backup.py [备份包路径]
"""
import base64
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone

OWNER = "ZhengWill"
REPO = "dafeiyu-backup"
API = "https://api.github.com"
TOKEN = os.environ.get("GITHUB_TOKEN", "").strip()

BACKUP_DIR = "/root/backups"


def api(method, path, payload=None, raw=False):
    url = API + path
    data = None
    headers = {
        "Authorization": "Bearer " + TOKEN,
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "dafeiyu-backup",
    }
    if payload is not None:
        data = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=600) as r:
            body = r.read()
            return r.status, (body if raw else json.loads(body or b"{}"))
    except urllib.error.HTTPError as e:
        body = e.read()
        try:
            j = json.loads(body or b"{}")
        except Exception:
            j = {"raw": body[:300].decode("utf-8", "replace")}
        return e.code, j


def get_sha(path):
    st, j = api("GET", f"/repos/{OWNER}/{REPO}/contents/{path}")
    if st == 200:
        return j.get("sha")
    return None


def push_files(files, message):
    """files: {repo_path: bytes}。blobless 浅克隆后一次 commit+push。"""
    import shutil
    import tempfile
    work = tempfile.mkdtemp(prefix="dafeiyu-backup-push-")
    clone = os.path.join(work, "repo")
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_HTTP_LOW_SPEED_LIMIT"] = "1000"
    env["GIT_HTTP_LOW_SPEED_TIME"] = "30"
    cred = ["-c", "credential.helper=!f() { echo username=x-access-token; "
                  "echo password=$GITHUB_TOKEN; }; f"]

    def git(*args, **kw):
        r = subprocess.run(["git"] + cred + list(args), env=env,
                           capture_output=True, text=True, timeout=900, **kw)
        if r.returncode != 0:
            raise RuntimeError(f"git {args[0]} 失败: {(r.stderr or r.stdout).strip()[-300:]}")
        return r.stdout.strip()

    try:
        git("clone", "--depth", "1", "--filter=blob:none", "--no-checkout",
            f"https://github.com/{OWNER}/{REPO}.git", clone)
        for path, data in files.items():
            dest = os.path.join(clone, path)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as f:
                f.write(data)
            print(f"  staged {path}: {len(data)/1048576:.2f} MB")
        # 清掉 latest/ 下本次不再存在的旧文件（如单文件变分片后的旧整包）
        existing = git("-C", clone, "ls-tree", "-r", "--name-only", "HEAD").splitlines()
        stale = [x for x in existing if x.startswith("latest/") and x not in files]
        if stale:
            git("-C", clone, "rm", "-q", "--ignore-unmatch", "--", *stale)
        git("-C", clone, "add", "--", *files.keys())
        git("-C", clone, "-c", "user.name=dafeiyu-backup",
            "-c", "user.email=dafeiyu-backup@localhost",
            "commit", "-m", message)
        sha = git("-C", clone, "rev-parse", "HEAD")
        out = git("-C", clone, "push", "origin", "HEAD:main")
        if out:
            print(" ", out.splitlines()[-1])
        return sha
    finally:
        shutil.rmtree(work, ignore_errors=True)


def main():
    if not TOKEN:
        print("缺少 GITHUB_TOKEN")
        return 1

    # 找最新加密备份
    if len(sys.argv) > 1:
        pkg = sys.argv[1]
    else:
        cands = sorted(
            (os.path.join(BACKUP_DIR, f) for f in os.listdir(BACKUP_DIR)
             if f.startswith("dafeiyu-") and f.endswith(".tar.gz.age")),
            key=os.path.getmtime,
        )
        if not cands:
            print("找不到加密备份包，先跑 /root/backup.sh")
            return 1
        pkg = cands[-1]

    if not pkg.endswith(".tar.gz.age"):
        print(f"拒绝推送非 age 加密包: {pkg}（只推 .tar.gz.age）")
        return 1
    name = os.path.basename(pkg)
    size = os.path.getsize(pkg)
    print(f"备份包: {name} ({size/1048576:.2f} MB)")

    with open(pkg, "rb") as f:
        data = f.read()

    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    sumfile = pkg + ".sha256"
    sha_text = open(sumfile, "rb").read().strip() if os.path.exists(sumfile) else b""
    meta = {
        "package": name,
        "bytes": size,
        "pushedAt": stamp,
        "hostname": subprocess.run(["hostname"], capture_output=True, text=True).stdout.strip(),
        "sha256": sha_text.decode() if sha_text else None,
        "encrypted": "age",
        "note": "age encrypted; private key held by Muse off-server, restore.sh --age-key <key>",
    }
    # 2026-12-25: GitHub 单文件上限 100MB，包超 90MB 时分片（45MB/片）
    CHUNK = 45 * 1048576
    if size > 90 * 1048576:
        parts = [data[i:i+CHUNK] for i in range(0, len(data), CHUNK)]
        meta["chunked"] = True
        meta["parts"] = [f"backup.tar.gz.age.part{i:02d}" for i in range(len(parts))]
        files = {}
        for i, part in enumerate(parts):
            files[f"archives/{name}.part{i:02d}"] = part
            files[f"latest/backup.tar.gz.age.part{i:02d}"] = part
        files["latest/info.json"] = json.dumps(meta, ensure_ascii=False, indent=2).encode()
        print(f"包 {size/1048576:.1f}MB 超上限，分 {len(parts)} 片推送")
    else:
        files = {
            f"archives/{name}": data,
            "latest/backup.tar.gz.age": data,
            "latest/info.json": json.dumps(meta, ensure_ascii=False, indent=2).encode(),
        }
    if sha_text:
        files["latest/backup.tar.gz.age.sha256"] = sha_text

    # 2026-12-25: github.com 从杭州间歇连不上（api.github.com 稳定），推送重试
    import time
    commit_sha = None
    for attempt in range(1, 7):
        try:
            commit_sha = push_files(files, f"备份 {name}（age 加密，{stamp}）")
            break
        except Exception as e:
            print(f"推送第 {attempt} 次失败: {e}")
            if attempt < 6:
                time.sleep(20)
    if commit_sha is None:
        print("推送失败（6 次重试均失败）")
        return 1
    print(f"完成，commit {commit_sha[:12]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
