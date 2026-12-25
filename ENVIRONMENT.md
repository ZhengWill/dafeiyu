# 大肥鱼 · 环境变量配置

> 本项目**不硬编码任何密钥**。所有敏感值通过环境变量或配置文件注入。

## 快速理解

两种方式二选一：

1. **环境变量**（推荐，systemd 里配）——`dashboard/server.mjs`、`astrbot-tls.mjs` 读这个
2. **JSON 配置文件**（`relay/relay.json`）——中转站读这个

## dashboard/server.mjs

| 变量 | 必填 | 说明 |
|---|---|---|
| `DASH_USER` | 否 | 控制台登录用户名，默认 `admin` |
| `DASH_PASS` | **是** | 控制台登录密码，**必须设置** |
| `SL_PASSWORD` | **是** | SnowLuma WebUI 密码（用于 `/go/snowluma` 免密跳转） |
| `SL_PUBLIC_HOST` | 否 | 你的服务器域名或 IP，默认 `127.0.0.1` |
| `RELAY_API_KEY` | **是** | 中转站管理密钥，与 relay.json 的 `apiKey` 保持一致 |
| `WBPROXY_TOKEN` | 否 | WorkBuddy 代理的 X-Console-Token |
| `VNC_PASS` | 否 | noVNC 密码（`/go/vnc` 自动填入） |
| `DL_PROXY_SECRET` | 否 | 下载服务反代密钥（`X-DFY-Proxy-Secret`），与 `download.env` 中同名变量一致 |

会话密钥：登录用 HMAC 签名 cookie（30 天「记住登录」/12 小时），签名密钥自动生成并保存在
`/root/.config/dafeiyu/session-secret`（权限 600，不进仓库）；服务重启不掉登录。

示例 systemd unit：

```ini
[Service]
Environment="DASH_PASS=改成你的密码"
Environment="DASH_USER=admin"
Environment="SL_PASSWORD=SnowLuma的密码"
Environment="SL_PUBLIC_HOST=bot.example.com"
Environment="RELAY_API_KEY=改成随机串"
Environment="WBPROXY_TOKEN=WorkBuddy的token"
Environment="VNC_PASS=noVNC的密码"
ExecStart=/usr/bin/node /root/dashboard/server.mjs
```

## astrbot-tls.mjs（AstrBot 面板 HTTPS 前置代理）

| 变量 | 必填 | 说明 |
|---|---|---|
| `AB_USER` | 否 | AstrBot 面板用户名，默认 `admin` |
| `AB_PASS` | **是** | AstrBot 面板密码，`/go` 自动登录用 |

> 不打这个环境变量，`/go` 自动登录会失败并返回 502。

## relay/relay.mjs（中转站）

| 变量 | 必填 | 说明 |
|---|---|---|
| `RELAY_API_KEY` | 否 | 不设则首次启动**自动生成随机密钥**并写入 relay.json |

中转站的供应商密钥、模型配置都在 `relay.json` 里（参考 `relay.example.json`），
由网页管理面板维护，不需要手改。

## relay/codearts-proxy.mjs（CodeArts 代理）

| 变量 | 必填 | 说明 |
|---|---|---|
| `CA_KEY` | 否 | 代理访问密钥；不设则读 `relay/codearts-proxy.key`，仍不存在则自动生成（600） |

## download/server.py（下载服务）

| 变量 | 必填 | 说明 |
|---|---|---|
| `DL_HOST` / `DL_PORT` | 否 | 默认 `127.0.0.1:8100`，不直接对外 |
| `DL_PROXY_SECRET` | **是**（经 dashboard 反代时） | 与 dashboard 的 `DL_PROXY_SECRET` 相同 |
| `DL_PASSWORD_HASH` | 否 | 单密码模式（可选），`--hash-password` 生成 |
| `DL_SESSION_SECRET` | 否 | 单密码模式会话签名密钥 |
| `DL_DATA` / `DL_TOKEN_TTL` | 否 | 数据文件（默认同目录 `clients.json`，600）/ 下载令牌有效期（默认 300 秒） |

详见 `download/README.md` 与 `download/download.env.example`。

## plugins/astrbot_plugin_yu_wake

| 变量 | 必填 | 说明 |
|---|---|---|
| `ONEBOT_TOKEN` | 否 | 调 OneBot HTTP 接口用的 token（查群信息等） |

## 生成随机密钥

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
# 或
openssl rand -hex 24
```

## 安全提醒

- `relay.json` 含全部供应商密钥，**权限设 600**：`chmod 600 relay/relay.json`
- 备份包内代码与密钥分离，密钥部分不要提交到公开仓库
- 换密码后记得同步改 systemd 环境变量并 `systemctl --user restart`
