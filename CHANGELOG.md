# 更新日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

---

## [v1.3.0] — 2026-12-20

2FA 验证器迁入阿里云、四页 UI 统一、条目品牌 logo。

### ✨ 新增

- **2FA 验证器**：`twofa/`（TOTP 服务 + 页面），密钥库 Fernet 加密落盘、服务只听 127.0.0.1、入口在主控制台登录鉴权之后（bot 域名 `/2fa/` 与 2fa 子域名），页面/接口 no-store 防缓存；`systemd/twofa.service` 单元
- **条目品牌 logo**：按 issuer/名称自动匹配内嵌 SVG 品牌图标（无 CDN、无外部请求），匹配不到用首字母配色头像兜底
- **页脚站点导航**：登录页、主控制台、中转站、2FA 四页互通，当前站高亮
- **登录页按域名分品牌**：2fa 子域名下为「登录 · 2FA 验证器」，bot 域名下保持「大肥鱼控制台」

### 🔧 修复

- 2FA 页补齐鼠标跟随光晕/视差/卡片微倾斜与可见的亮/暗/跟随系统切换，与控制台同款
- 备份打包范围加入 twofa 全套（代码、加密 vault、密钥、systemd 单元）与登录页模板

---

## [v1.2.0] — 2026-12-18

AstrBot 面板 HTTPS IP 直连、控制台/中转站死数据改真实数据、MiniMax 聊天真实接入。

### ✨ 新增

- **AstrBot 面板 HTTPS 直连**：nginx TLS 反代示例 `nginx/astrbot-6185.example.conf`（占位符脱敏），主控制台 AstrBot 入口卡片改直连链接
- **MiniMax 聊天真实接入**：服务端持密钥直连上游，支持文字+图片、多轮；生图/生视频套餐未开通时明确标注并禁用，不再模拟生成
- **登录页模板入库**：`dashboard/tpl/login.html`

### 🔧 修复

- 主控制台账号池、Bot 今日统计、身份信息、体检卡、健康警告全部改真实接口数据，删除虚构供应商与恒定假警报
- 中转站最近一周趋势与概览卡改真实日聚合数据
- 中转站接入页删除示例假值，额度面板、降级链延迟、网关探活改真实口径

---

## [v1.1.0] — 2026-12-06

控制台全面重写、账号管理落地、OAuth 链接登录、适配 AstrBot v4.30。

### ✨ 新增

**控制台 UI 全新重写**
- 登录页：现代风格、三态主题（亮/暗/跟随系统）、无闪烁首屏
- 主控制台：服务卡片、实时指标、日志流、快捷入口
- 中转站：7 个面板（概览/降级链/供应商/模型/账号/接入/生图）

**账号管理（三类账号统一管理）**
- WorkBuddy 国内版 / 国际版 / MiniMax / CodeArts 分组视图
- 新增、编辑、启用停用、删除，全部落库
- 账号状态实时反映（可用 / 受限 / 冷却 / 停用）

**OAuth 链接登录添加账号**
- 点「添加账号」直接给授权链接，浏览器登录后自动入库
- 后端 `account/login-start` / `login-poll` / `login-cancel` 三个接口
- 前端 2.5 秒轮询，成功后自动刷新列表

**自动签到可见化**
- 签到开关、立即执行、执行日志都在网页上
- WorkBuddy / MiniMax / CodeArts 三套 timer 状态统一展示

### 🔧 适配

- **AstrBot v4.30.3**：`resolve_selected_persona()` 签名变更兼容（`meme_manager` 插件）
- **AstrBot v4.30 数据库**：`conversations(user_id)` → `conversations_v3(umo)`，双版本兼容
- **SnowLuma 2.4.2**：runtime 可直接替换升级

### 🐛 修复

- 控制台三张服务卡片链接失效（`href="#"`），改为 `/go/snowluma`、`/ab/`、`/relay/`
- 快捷入口四张卡片死链，修正并改对端口号
- 登录页 JS 语法错误（主题切换函数被误伤）
- 账号页筛选/搜索/添加按钮事件绑定丢失
- CodeArts 账号接口泄露 `secretAccessKey`、`dpopPrivateKey`
- 运行时长显示 Docker 英文原文，已转中文
- 中转站卡片工时显示「运行中」，改读进程 uptime

### 🔒 安全

- **全部硬编码密钥移入环境变量**，仓库不含任何真实凭证
- 新增 [`ENVIRONMENT.md`](./ENVIRONMENT.md) 完整说明
- 中转站 `apiKey` 未设置时自动生成随机值

### 📝 文档

- 新增 `ENVIRONMENT.md`（环境变量清单 + systemd 示例）
- 补充 AstrBot v4.30 升级注意事项

### ⚠️ 破坏性变更

如果从 v1.0.0 升级，`dashboard/server.mjs` 与 `astrbot-tls.mjs` **必须设置环境变量**才能启动：

```bash
DASH_PASS=你的密码
SL_PASSWORD=SnowLuma密码
RELAY_API_KEY=中转站密钥
AB_PASS=AstrBot面板密码
```

详见 [`ENVIRONMENT.md`](./ENVIRONMENT.md)。

---

## [v1.0.0] — 2026-11-20

首个公开版本。

- 中转站（零依赖单文件模型网关，双协议互转、自动降级链、多账号池）
- 运维控制台（容器状态、系统指标、日志）
- 自动备份（每日打包上传私有仓库）
- MiniMax 号池脚本（自动续期 + 签到）
- 三个 AstrBot 插件（`yu_wake` / `auto_accept` / `poke_debug`）
- 人设提示词
