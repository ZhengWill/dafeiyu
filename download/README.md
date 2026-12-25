# 下载服务（杭州机恢复包）

原 AWS 栈下载服务的新实现：Python 标准库小服务，只听本机，由 dashboard
登录后反代（与 twofa 同款挂法）。不用 nginx+Lua——新机是宝塔镜像，装 Lua
模块要动 nginx，且原 Lua 靠 shell 拼 curl/openssl 维护成本高。

## 文件

| 文件 | 说明 |
|---|---|
| `server.py` | 后端：鉴权、脱敏数据接口、流式转发（Range 透传、限速、并发限制） |
| `index.html` | 前端单文件：大肥鱼家族 UI（光晕/视差、亮暗系统切换 `dfy-theme-pref`、页脚导航、搜索、平台筛选） |
| `clients.json` | 条目数据（原备份 2026-12-08 的真实数据，含源地址，**600 权限，勿公开**） |
| `clients.example.json` | 条目格式示例（手动增删条目照这个写） |
| `gen-clients-json.py` | 原版本抓取脚本（已适配新路径）：定期抓 GitHub 最新 release 刷新 `clients.json` |
| `download.service` | systemd unit |
| `download.env.example` | 环境变量样例 |

## 部署（新杭州机，装机完成后做；本文档阶段不要连机器）

```bash
sudo mkdir -p /opt/dafeiyu/download
sudo cp server.py index.html clients.json gen-clients-json.py download.service /opt/dafeiyu/download/
cp download.env.example /opt/dafeiyu/download/download.env
# 编辑 download.env：至少填 DL_PROXY_SECRET（随机长字符串）
chmod 600 /opt/dafeiyu/download/download.env /opt/dafeiyu/download/clients.json
sudo cp download.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now download
```

可选：建专用用户后取消 unit 里 `User=/Group=` 注释并 `chown -R` 部署目录。

## dashboard 反代怎么挂

要求：`/download/` 必须在 dashboard 登录之后；反代时 dashboard **先剥掉
客户端自带的 `X-DFY-*` 头**，再带上自己的两个头。后端只认
`X-DFY-Proxy-Secret` 与 `download.env` 里 `DL_PROXY_SECRET` 相等且
`X-DFY-User` 非空的请求（服务只听 127.0.0.1，双保险）。

若 dashboard 前面是 nginx，片段大致如下（登录校验 location 按 dashboard
现有写法接，`auth_request` 或等价机制）：

```nginx
location /download/ {
    # 先走 dashboard 登录校验（按现有 twofa 的挂法接）
    auth_request /__dashboard_auth;   # 示例名，以 dashboard 实际为准
    proxy_pass http://127.0.0.1:8100;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    # 剥掉客户端伪造头，再设自己的
    proxy_set_header X-DFY-User $remote_user;  # 或 dashboard 的用户名变量
    proxy_set_header X-DFY-Proxy-Secret "<与 DL_PROXY_SECRET 相同>";
    # 大文件流式转发：关缓冲、拉长超时
    proxy_buffering off;
    proxy_request_buffering off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
```

若 dashboard 是 Python 反代（仿 twofa），等价要求：校验登录态后转发到
`127.0.0.1:8100`，删除入站 `X-DFY-*`，注入上述两头，响应流式透传不缓冲。

备选鉴权（不走 dashboard 时）：在 `download.env` 里配 `DL_PASSWORD_HASH`
（`printf '%s' '密码' | python3 server.py --hash-password` 生成）+
`DL_SESSION_SECRET`，即沿用原站单密码口径（无用户名，12 小时会话，
失败 10 次锁 15 分钟）。两样都没配时数据与下载一律 401（fail-closed）。

页脚导航链接写死为 `/`、`/relay/`、`/2fa/`、`/download/`、`/ab/`
（AstrBot 面板）；新域名下路径若不同，改 `index.html` 页脚即可。

## 条目增删

- 自动刷新：`gen-clients-json.py` 抓 6 个客户端的 GitHub 最新 release，
  原站是 cron 每 10 分钟一次。新机可加 systemd timer 或 cron，例如每小时：
  `0 * * * * /usr/bin/python3 /opt/dafeiyu/download/gen-clients-json.py`
  （GitHub 未认证 API 60 次/小时，6 个仓库每小时一次足够；镜像探测默认关。）
- 手动条目：直接编辑 `clients.json`（格式见 `clients.example.json`），
  保存即生效（按 mtime 热加载，不用重启）。注意：手动条目会被
  `gen-clients-json.py` 下次运行覆盖——长期手动条目请同时加进该脚本的
  `CLIENTS` 清单，或停用自动刷新只手动维护。
- 前端只拿到脱敏数据（名称/版本/大小/时间/序号），源 `url` 不出服务器。

## 验证命令

```bash
curl -s http://127.0.0.1:8100/healthz                       # {"ok": true}
curl -s http://127.0.0.1:8100/download/api/status           # 未带头：logged_in false
curl -s http://127.0.0.1:8100/download/api/clients          # 未登录：401
curl -s -H "X-DFY-User: zheng" -H "X-DFY-Proxy-Secret: <密钥>" \
     http://127.0.0.1:8100/download/api/clients | head -c 300
# 下载 + 断点续传（序号以 api/clients 返回为准）
curl -I -H "X-DFY-User: zheng" -H "X-DFY-Proxy-Secret: <密钥>" \
     http://127.0.0.1:8100/download/dl/clash-verge/windows/0
curl -H "X-DFY-User: zheng" -H "X-DFY-Proxy-Secret: <密钥>" \
     -H "Range: bytes=0-1023" -o /tmp/part.bin \
     http://127.0.0.1:8100/download/dl/clash-verge/windows/0   # 应 206，1024 字节
systemctl status download; journalctl -u download -n 50 --no-pager
```

## 安全与限制（已知）

- 源 URL 只来自服务器端 `clients.json`，用户不能传任意 URL；回源只允许
  https、拒绝解析到内网/环回地址的主机、重定向逐跳复检（最多 5 跳）。
  DNS 校验与连接各解析一次，存在 TOCTOU，源可信前提下可接受。
- 每连接限速默认 16MB/s（`DL_RATE_KBPS`，0=不限），每 IP 并发默认 3。
- 日志不记密码/cookie/源 URL/query，只记 IP、路径、状态、文件名、字节数。
- Range/206 透传上游；上游不支持 Range 时自动退化为整文件 200。
- `clients.json` 与 `download.env` 保持 600，不要进公开仓库。
