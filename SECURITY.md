# 安全说明

本文件记录本项目的安全设计、已知风险与处置方式。

---

## 密钥管理

**本项目不含任何硬编码密钥。** 所有敏感值通过环境变量或运行时配置文件注入。

| 密钥 | 存放位置 | 说明 |
|---|---|---|
| 控制台密码 | `DASH_PASS` 环境变量 | 必填 |
| SnowLuma 密码 | `SL_PASSWORD` 环境变量 | 必填 |
| 中转站密钥 | `RELAY_API_KEY` 环境变量 | 必填 |
| AstrBot 面板密码 | `AB_PASS` 环境变量 | 必填 |
| noVNC 密码 | `VNC_PASS` 环境变量 | 可选 |
| WorkBuddy 代理 token | `WBPROXY_TOKEN` 环境变量 | 可选 |
| OneBot token | `ONEBOT_TOKEN` 环境变量 | 可选 |
| 供应商 API key | `relay/relay.json` | 运行时生成，**权限 600** |

详见 [`ENVIRONMENT.md`](./ENVIRONMENT.md)。

---

## 已修复的历史问题

### v1.1.0 之前的硬编码（已在代码中移除）

早期版本把密码直接写在源码里，v1.1.0 全部改为环境变量：

- `dashboard/server.mjs`：控制台密码、SnowLuma 密码、中转站密钥、noVNC 密码、WorkBuddy token
- `backup/astrbot-tls.mjs`：AstrBot 面板密码
- `plugins/astrbot_plugin_yu_wake/main.py`：OneBot token
- `relay/relay.mjs`：中转站默认密钥、服务器 IP

### ⚠️ 历史提交仍含旧值

`plugins/astrbot_plugin_yu_wake/main.py` 在 **v1.1.0 之前的 10 次提交**中
包含字符串 `fisher2026token`（一个 OneBot HTTP token）。

**处置结论：该 token 已失效，无实际风险。**

- 现行 OneBot token 是完全不同的另一个值
- 用旧 token 调用返回 `{"retcode":1401,"wording":"unauthorized"}`
- OneBot HTTP 接口未对公网开放（仅容器网络内可达）

> 如果你 fork 或克隆了旧版本，请**不要使用任何旧 token**，
> 并自行生成新的：见 `ENVIRONMENT.md` 的「生成随机密钥」。

---

## 纵深防御

| 措施 | 现状 |
|---|---|
| 控制台未登录访问 API | 返回登录页，不返回数据（已实测） |
| 中转站管理接口 | 需 `Authorization: Bearer` 或 `X-Relay-Admin`，无密钥返回 401 |
| OneBot HTTP | 需 Bearer token，无 token 返回 401 |
| 含密钥文件权限 | `600`（仅 root 可读） |
| 备份包 | 代码与密钥分离，密钥部分不上传任何远程 |
| 备份脱敏 | 8 条正则剥除 `sk-` / `ghp_` / `cfut_` / `mmo[ar]t_` 等形态，带自检 |

---

## 报告问题

发现安全问题请提 [Issue](https://github.com/ZhengWill/dafeiyu/issues)，
**不要在 Issue 里贴真实密钥**。确认后我会尽快处理。
