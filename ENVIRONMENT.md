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
