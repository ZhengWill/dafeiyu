#!/usr/bin/env bash
# 大肥鱼部署备份
#
# 设计原则：
#   1. 只备"重装时要手写"的东西 —— 配置、账号池、代码、systemd 单元。
#      表情包图片（555M）和 temp 垃圾（802M）不备，可重新获取。
#   2. 敏感与不敏感分开 —— secrets/ 与 code/ 两个目录，前者永不进公开仓库。
#   3. tar 前先验证可读，避免备份出空包还以为成功。
#
# 用法：
#   ./backup.sh              备份到 /root/backups/dafeiyu-<时间>.tar.gz.age（age 加密）
#   ./backup.sh --keep 7     保留最近 7 份加密包（默认 14）
#
# 2026-12-13 第二批：包内含明文 secrets，打包后必须 age 加密才落盘/推送。
# 公钥在 /root/backup-age.pub（可公开，进备份包）；私钥不在服务器上，
# 由 Muse 保管在本机 ~/.ssh/dafeiyu-backup-age.key，restore 时传入。
# age 或公钥缺失时直接失败，绝不产出可推送的明文包。
set -uo pipefail

STAMP=$(date +%Y%m%d-%H%M%S)
ROOT_DIR="${BACKUP_ROOT:-/root/backups}"
KEEP=14
if [[ "${1:-}" == "--keep" && -n "${2:-}" ]]; then KEEP="$2"; fi

WORK="$ROOT_DIR/work-$STAMP"
OUT="$ROOT_DIR/dafeiyu-$STAMP.tar.gz"
OUT_ENC="$OUT.age"
AGE_RECIPIENT_FILE="${AGE_RECIPIENT_FILE:-/root/backup-age.pub}"
if ! command -v age >/dev/null 2>&1; then
  echo "缺少 age，拒绝生成明文备份包（apt install age）" >&2; exit 1
fi
if [[ ! -s "$AGE_RECIPIENT_FILE" ]]; then
  echo "缺少 age 公钥 $AGE_RECIPIENT_FILE，拒绝生成明文备份包" >&2; exit 1
fi
AGE_RECIPIENT="$(tr -d ' \t\r\n' < "$AGE_RECIPIENT_FILE")"
case "$AGE_RECIPIENT" in age1*) ;; *) echo "age 公钥格式不对" >&2; exit 1;; esac

mkdir -p "$WORK"/{code,secrets}

say() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }

# ---------- 1. 代码与配置模板 ----------
say "收集代码…"
# 缺失计数器：最后汇总，有缺失就明确告警（防止路径写错却静默成功）
MISSING=0
MISSING_LIST=()

copy_into() {
  local src="$1" dst="$2"
  if [[ -e "$src" ]]; then
    mkdir -p "$(dirname "$WORK/$dst")"
    cp -a "$src" "$WORK/$dst" 2>/dev/null && say "  ✓ $dst"
  else
    say "  ✗ 缺失: $src"
    MISSING=$((MISSING + 1))
    MISSING_LIST+=("$src")
  fi
}

# 中转站（代码部分，relay.json 归 secrets）
copy_into /root/relay/relay.mjs            code/relay/relay.mjs
copy_into /root/relay/ui                   code/relay/ui
copy_into /root/sync_relay_usage.py       code/relay/sync_relay_usage.py
copy_into /root/relay/minimax-checkin.mjs  code/relay/minimax-checkin.mjs
copy_into /root/relay/minimax-refresh.mjs  code/relay/minimax-refresh.mjs
copy_into /root/relay/codearts-proxy.mjs   code/relay/codearts-proxy.mjs
copy_into /root/relay/codearts-tools.mjs   code/relay/codearts-tools.mjs
# _seed.mjs 里硬编码了所有供应商 key，属于机密，放 secrets
copy_into /root/relay/_seed.mjs             secrets/relay-seed.mjs

# 控制台
copy_into /root/dashboard/server.mjs       code/dashboard/server.mjs
copy_into /root/dashboard/index.html       code/dashboard/index.html
copy_into /root/dashboard/tpl/login.html   code/dashboard/tpl/login.html

# 2FA 验证器（2026-12-19 迁入；代码进 code，vault/key 进 secrets）
copy_into /root/twofa/twofa-service.py     code/twofa/twofa-service.py
copy_into /root/twofa/index.html           code/twofa/index.html
copy_into /etc/systemd/system/twofa.service code/systemd-system/twofa.service

# 下载服务（2026-12-20 迁入杭州；代码进 code，env/clients 进 secrets）
copy_into /opt/dafeiyu/download/server.py          code/download/server.py
copy_into /opt/dafeiyu/download/gen-clients-json.py code/download/gen-clients-json.py
copy_into /opt/dafeiyu/download/index.html         code/download/index.html
copy_into /opt/dafeiyu/download/README.md          code/download/README.md
copy_into /opt/dafeiyu/download/download.env.example code/download/download.env.example
copy_into /etc/systemd/system/download.service     code/systemd-system/download.service
copy_into /etc/systemd/system/download-gen.service code/systemd-system/download-gen.service
copy_into /etc/systemd/system/download-gen.timer   code/systemd-system/download-gen.timer

# 容器网桥别名（2026-12-20 修复 AstrBot->relay；缺了机器人不回复）
copy_into /etc/systemd/system/dfy-bridge-alias.service code/systemd-system/dfy-bridge-alias.service
copy_into /usr/local/bin/dfy-bridge-alias.sh          code/dfy-bridge-alias.sh

# 其他自定义配置（2026-12-25 diff 主机现状补齐）
copy_into /etc/nginx/conf.d/astrbot-6185.conf      code/nginx/astrbot-6185.conf
copy_into /etc/systemd/system/cloudflared.service  code/systemd-system/cloudflared.service
copy_into /root/snowluma/supervisord.conf          code/snowluma/supervisord.conf
copy_into /root/dashboard/package.json             code/dashboard/package.json
copy_into /root/dashboard/scripts_count_groups.py  code/dashboard/scripts_count_groups.py

# WorkBuddy 代理（代码；auth.*.pool.json 归 secrets）
copy_into /root/bot/workbuddy-openai-proxy/src      code/workbuddy-proxy/src
copy_into /root/bot/workbuddy-openai-proxy/server.mjs code/workbuddy-proxy/server.mjs
copy_into /root/bot/workbuddy-openai-proxy/package.json code/workbuddy-proxy/package.json
copy_into /root/bot/workbuddy-openai-proxy/checkin.mjs code/workbuddy-proxy/checkin.mjs

# AstrBot 插件（自己写的三个）
copy_into /root/bot/astrbot/data/plugins/astrbot_plugin_yu_wake    code/plugins/astrbot_plugin_yu_wake
copy_into /root/bot/astrbot/data/plugins/astrbot_plugin_auto_accept code/plugins/astrbot_plugin_auto_accept
copy_into /root/bot/astrbot/data/plugins/astrbot_plugin_poke_debug  code/plugins/astrbot_plugin_poke_debug

# 表情包插件：只备自己改过的文件，不备整个（含 555M 图）
copy_into /root/bot/astrbot/data/plugins/meme_manager/main.py                           code/plugins/meme_manager/main.py
copy_into /root/bot/astrbot/data/plugins/meme_manager/backend/semantic/models.py        code/plugins/meme_manager/models.py
copy_into /root/bot/astrbot/data/plugins/meme_manager/pages/shared/ui.js                code/plugins/meme_manager/ui.js

# systemd 单元
copy_into /root/.config/systemd/user        code/systemd

# TLS 中间件
copy_into /root/astrbot-tls.mjs             code/astrbot-tls.mjs
copy_into /root/backup-daily.sh             code/backup-daily.sh
copy_into /root/backup.sh                   code/backup.sh
copy_into /root/push_backup.py              code/push_backup.py
copy_into /root/restore.sh                  code/restore.sh
copy_into /root/backup-age.pub              code/backup-age.pub
copy_into /root/snowluma/docker-compose.yml code/snowluma/docker-compose.yml
copy_into /root/sync_usage.sh               code/sync_usage.sh
copy_into /root/bot/conn-guard.sh           code/bot-conn-guard.sh
copy_into /root/bot/auto-accept.mjs         code/bot-auto-accept.mjs
copy_into /root/bot/model-failover.mjs      code/bot-model-failover.mjs

# 清理代码里的 __pycache__
find "$WORK/code" -type d -name __pycache__ -prune -exec rm -rf {} + 2>/dev/null || true
# 历史 .bak 文件不进备份包（2026-12-13：减小体积，旧 bak 已归档到 /root/archive-bak-pre20261213）
find "$WORK/code" -type f -name "*.bak*" -delete 2>/dev/null || true

# ---------- 2. 敏感数据 ----------
say "收集敏感配置…"
copy_into /root/relay/relay.json                                secrets/relay.json
copy_into /root/relay/minimax-accounts.json                     secrets/minimax-accounts.json
copy_into /root/relay/codearts-accounts.json                    secrets/codearts-accounts.json
copy_into /root/relay/codearts-proxy.key                        secrets/codearts-proxy.key
copy_into /root/.config/dafeiyu/dashboard.env                   secrets/dashboard.env
copy_into /root/.config/dafeiyu/relay.env                       secrets/relay.env
copy_into /root/bot/astrbot/docker-compose.yml                  secrets/astrbot-docker-compose.yml
copy_into /root/bot/astrbot/data/cmd_config.json                secrets/astrbot-cmd_config.json
copy_into /root/bot/astrbot/data/config/meme_manager_config.json secrets/meme_manager_config.json
copy_into /root/bot/astrbot/data/plugin_data/meme_manager/selection_rules.json secrets/meme_manager_selection_rules.json
copy_into /root/bot/astrbot/data/plugin_data/meme_manager/registry.json        secrets/meme_manager_registry.json
copy_into /root/bot/workbuddy-openai-proxy/config.json          secrets/workbuddy-config.json
copy_into /root/certs/astrbot.crt                               secrets/certs/astrbot.crt
copy_into /root/certs/astrbot.key                               secrets/certs/astrbot.key
copy_into /var/lib/twofa/vault.json                            secrets/twofa/vault.json
copy_into /etc/twofa.key                                       secrets/twofa/twofa.key
copy_into /root/.config/dafeiyu/session-secret                 secrets/session-secret
copy_into /opt/dafeiyu/download/download.env                   secrets/download.env
copy_into /opt/dafeiyu/download/clients.json                   secrets/download-clients.json
copy_into /etc/cloudflared/token                               secrets/cloudflared-token
copy_into /root/relay/relay-state.json                         secrets/relay-state.json

# 账号池逐个
for f in /root/bot/workbuddy-openai-proxy/auth.*.pool.json; do
  [[ -f "$f" ]] || continue
  mkdir -p "$WORK/secrets/workbuddy-pools"
  cp -a "$f" "$WORK/secrets/workbuddy-pools/$(basename "$f")"
done
say "  ✓ 账号池 $(ls /root/bot/workbuddy-openai-proxy/auth.*.pool.json 2>/dev/null | wc -l) 个"

# AstrBot 数据卷：只备数据库和消息配置，不备 temp/dist
# 2026-12-13 修复体积：data_v4.db 已涨到 355M（conversation_events 的 context.rebased
# 快照占 282M），gzip 压不动（整包 256M 超 GitHub Contents API 上限连败 7 天），
# zstd -19 可压到约 49M。改用 sqlite backup API 做一致性快照（旧 cp 不带 -wal
# 本就不一致），再 zstd -19 存为 data_v4.db.zst；restore.sh 已同步支持解压。
mkdir -p "$WORK/secrets/astrbot"
if command -v zstd >/dev/null 2>&1 && python3 - /root/bot/astrbot/data/data_v4.db "$WORK/secrets/astrbot/data_v4.db.tmp" <<'PYEOF'
import sqlite3, sys
src = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True, timeout=60)
dst = sqlite3.connect(sys.argv[2])
src.backup(dst)
dst.close(); src.close()
PYEOF
then
  if zstd -19 --long=31 -q -f -o "$WORK/secrets/astrbot/data_v4.db.zst" "$WORK/secrets/astrbot/data_v4.db.tmp"; then
    rm -f "$WORK/secrets/astrbot/data_v4.db.tmp"
    say "  ✓ secrets/astrbot/data_v4.db.zst ($(du -h "$WORK/secrets/astrbot/data_v4.db.zst" | cut -f1))"
  else
    say "  ✗ data_v4.db zstd 压缩失败"
    MISSING=$((MISSING + 1)); MISSING_LIST+=("data_v4.db.zst")
  fi
else
  say "  ✗ data_v4.db 快照失败（缺 zstd 或 sqlite 备份失败）"
  MISSING=$((MISSING + 1)); MISSING_LIST+=("data_v4.db.zst")
fi
copy_into /root/bot/astrbot/data/webchat       secrets/astrbot/webchat
copy_into /root/bot/astrbot/data/plugins.json  secrets/astrbot/plugins.json

# ---------- 3. 元信息 ----------
say "写入元信息…"
{
  echo "备份时间: $STAMP"
  echo "主机名: $(hostname)"
  echo "内网IP: $(hostname -I | awk '{print $1}')"
  echo "系统: $(. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME")"
  echo "内核: $(uname -r)"
  echo "Node: $(node -v 2>/dev/null || echo 无)"
  echo "运行时长: $(uptime -p 2>/dev/null || uptime)"
  echo
  echo "--- 已启用的 systemd (user) ---"
  systemctl --user list-units --type=service --state=running --no-legend --no-pager 2>/dev/null | awk '{print $1}'
  echo
  echo "--- 定时器 ---"
  systemctl --user list-timers --no-pager --no-legend 2>/dev/null | awk '{print $NF}'
  echo
  echo "--- 容器 ---"
  docker ps --format '{{.Names}} {{.Image}} {{.Status}}' 2>/dev/null
  echo
  echo "--- 端口 ---"
  ss -tlnp 2>/dev/null | awk 'NR>1 {print $4}' | sort -u | head -30
} > "$WORK/BACKUP-INFO.txt" 2>/dev/null

# ---------- 4. 校验敏感文件可读（避免备出空包） ----------
say "校验完整性…"
FAIL=0
for f in "$WORK/secrets/relay.json" "$WORK/secrets/astrbot-cmd_config.json"; do
  if [[ ! -s "$f" ]]; then
    say "  ✗ 关键文件为空: $f"
    FAIL=1
  fi
done
if [[ $FAIL -ne 0 ]]; then
  say "关键文件缺失，放弃打包"
  exit 1
fi

# 脱敏副本（供公开仓库用）：把 key/token/password 换成占位符
say "生成脱敏配置…"
python3 - "$WORK" <<'PYEOF'
import json, os, re, sys

work = sys.argv[1]
out_dir = os.path.join(work, 'secrets', 'redacted')
os.makedirs(out_dir, exist_ok=True)

SECRET_KEYS = re.compile(r'(key|token|secret|password|passwd|pwd|cookie|authorization)', re.I)
PLACEHOLDER = "REPLACE_ME"

def scrub(obj, in_secret=False):
    """递归脱敏。

    in_secret=True 表示当前子树挂在敏感键名下（如 key / token / password）。
    这种情况下：
      - 值为字符串 → 换占位符
      - 值为列表（AstrBot 的 key 字段就是数组）→ 每个元素换占位符
      - 值为数字 → 换占位符
    以前只处理 str/int/float，导致 key: ["sk-xxx"] 这种数组形式被原样放过。
    """
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            secret = bool(SECRET_KEYS.search(k))
            out[k] = scrub(v, in_secret=secret)
        return out

    if isinstance(obj, list):
        if in_secret:
            # 敏感键下的数组：元素同样要脱敏，但保留数量
            return [PLACEHOLDER if isinstance(x, (str, int, float)) and str(x).strip()
                    else scrub(x, in_secret=True) for x in obj]
        return [scrub(x, in_secret=False) for x in obj]

    if in_secret and isinstance(obj, (str, int, float)) and str(obj).strip():
        return PLACEHOLDER

    return obj

targets = {
    'relay.json': 'relay.example.json',
    'astrbot-cmd_config.json': 'astrbot-cmd_config.example.json',
    'meme_manager_config.json': 'meme_manager_config.example.json',
    'workbuddy-config.json': 'workbuddy-config.example.json',
    'minimax-accounts.json': 'minimax-accounts.example.json',
}
for src, dst in targets.items():
    p = os.path.join(work, 'secrets', src)
    if not os.path.exists(p):
        continue
    try:
        data = json.load(open(p, encoding='utf-8'))
    except Exception as e:
        print(f'  ! 跳过 {src}: {e}')
        continue
    cleaned = scrub(data)
    json.dump(cleaned, open(os.path.join(out_dir, dst), 'w', encoding='utf-8'),
              ensure_ascii=False, indent=2)
    print(f'  ✓ {dst}')

# ---- 非 JSON 文件：按内容正则脱敏（_seed.mjs 之类硬编码 key 的脚本）----
JS_PATTERNS = [
    (re.compile(r"('sk-[A-Za-z0-9_\-]{10,}')"), "'REPLACE_ME_KEY'"),
    (re.compile(r'("sk-[A-Za-z0-9_\-]{10,}")'), '"REPLACE_ME_KEY"'),
    (re.compile(r"('(?:wbproxy|relay)-local-[^']*')"), "'REPLACE_ME'"),
    (re.compile(r'("(?:wbproxy|relay)-local-[^"]*")'), '"REPLACE_ME"'),
    (re.compile(r"('cfut_[A-Za-z0-9]+')"), "'REPLACE_ME_CF_TOKEN'"),
    (re.compile(r"('ghp_[A-Za-z0-9]+')"), "'REPLACE_ME_GH_TOKEN'"),
    (re.compile(r"('mmo[ar]t_[A-Za-z0-9_\-]+')"), "'REPLACE_ME_OAUTH'"),
    (re.compile(r"('fisher[0-9A-Za-z#]*')"), "'REPLACE_ME_TOKEN'"),
]
TEXT_TARGETS = {'relay-seed.mjs': 'relay-seed.example.mjs'}
for src, dst in TEXT_TARGETS.items():
    p = os.path.join(work, 'secrets', src)
    if not os.path.exists(p):
        continue
    try:
        txt = open(p, encoding='utf-8').read()
    except Exception as e:
        print(f'  ! 跳过 {src}: {e}')
        continue
    for pat, rep in JS_PATTERNS:
        txt = pat.sub(rep, txt)
    open(os.path.join(out_dir, dst), 'w', encoding='utf-8').write(txt)
    print(f'  ✓ {dst}')

# ---- 空包自检：脱敏副本里不该再出现真实 key 形态 ----
LEAK = re.compile(r'sk-[A-Za-z0-9_\-]{20,}|ghp_[A-Za-z0-9]{20,}|cfut_[A-Za-z0-9]{10,}')
leaks = []
for fn in os.listdir(out_dir):
    fp = os.path.join(out_dir, fn)
    try:
        c = open(fp, encoding='utf-8').read()
    except Exception:
        continue
    if LEAK.search(c):
        leaks.append(fn)
if leaks:
    print(f'  ✗ 脱敏后仍有疑似密钥: {leaks}')
    sys.exit(2)
PYEOF

# 包内 secrets 一律 600（2026-12-13）
find "$WORK/secrets" -type f -exec chmod 600 {} + 2>/dev/null || true

# ---------- 5. 打包 + age 加密 ----------
say "打包…"
tar czf "$OUT" -C "$WORK" . 2>/dev/null
if [[ ! -s "$OUT" ]]; then
  say "打包失败"
  exit 1
fi

# 内容清单（加密前从明文包生成，清单本身不含 secrets 内容）
tar tzf "$OUT" | sed 's|^\./||' | grep -v '/$' | sort > "$ROOT_DIR/last-manifest.txt"
CNT=$(wc -l < "$ROOT_DIR/last-manifest.txt")
say "包含 $CNT 个文件"

say "age 加密…"
if ! age -r "$AGE_RECIPIENT" -o "$OUT_ENC.tmp" "$OUT" || [[ ! -s "$OUT_ENC.tmp" ]]; then
  say "age 加密失败，删除明文包并退出（不留可推送明文）"
  rm -f "$OUT" "$OUT_ENC.tmp"
  exit 1
fi
mv "$OUT_ENC.tmp" "$OUT_ENC"
chmod 600 "$OUT_ENC"
rm -f "$OUT"
SIZE=$(du -h "$OUT_ENC" | cut -f1)
say "完成: $OUT_ENC ($SIZE，age 加密，明文包已删除)"

# SHA256 对加密包
sha256sum "$OUT_ENC" | awk '{print $1}' > "$OUT_ENC.sha256"

# ---------- 5.5 缺失汇总 ----------
if [[ $MISSING -gt 0 ]]; then
  say "⚠️  有 $MISSING 个源文件缺失（备份仍已生成，但请检查路径）："
  for m in "${MISSING_LIST[@]}"; do
    say "      - $m"
  done
  # 写进 manifest 旁边，便于事后排查
  printf '%s\n' "${MISSING_LIST[@]}" > "$ROOT_DIR/last-missing.txt"
else
  rm -f "$ROOT_DIR/last-missing.txt"
  say "✓ 所有源文件均已收集"
fi

rm -rf "$WORK"

# ---------- 6. 轮转 ----------
say "轮转旧备份（保留 $KEEP 份加密包；旧明文包不动，等 zheng 确认再清）…"
ls -1t "$ROOT_DIR"/dafeiyu-*.tar.gz.age 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r old; do
  rm -f "$old" "$old.sha256"
  say "  删除 $(basename "$old")"
done

if [[ $MISSING -gt 0 ]]; then
  say "完成，但有 $MISSING 个文件缺失，退出码 2"
  exit 2
fi
say "全部完成。"
