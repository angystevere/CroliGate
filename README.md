# 🛰️ CroliGate

> **CroliGate — 把 Croli 免费模型变成你自己的 OpenAI 兼容网关。** 一键启动 Croli、设备签名直连免费池、实时用量账本、Magpie 无缝接入。

[English](README.en.md) | **简体中文**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520.11-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Platform](https://img.shields.io/badge/platform-Windows-0078D6?logo=windows&logoColor=white)](#)
[![Zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](#)

把本机 Croli 的 OpenAI 兼容免费池包装成一个可管理的反代网关：**服务启动时拉起 Croli → 读取 Croli 登录态与设备密钥，向免费池获取 `csk_` 与上游地址 → 启动管理网关**。只记录模型用量，并可一键接入 Magpie。

只保留任务要求的链路：启动 Croli、取令牌、管理网关、模型用量、Magpie 接入。没有账号池、签到、积分、模型体检等额外功能。

---

## 1. 启动流程

```bash
# 首次使用先编译 osview 辅助组件（需要 VS2022 Build Tools 的 C++ 工具链）：
build.cmd

# Windows 直接双击 install.cmd 安装当前用户登录自启并启动（等价于 npm run service:install）：
install.cmd

# 也可以前台运行：
npm start                # = node server.js

# 其他服务管理：
npm run service:status   # 查看进程/端口/health
npm run service:stop
npm run service:uninstall
```

双击 `stop.cmd` 会停止管理网关/面板以及 Croli、croli-server、procwatch；如果不想下次登录自动启动，再执行 `npm run service:uninstall`。

首次启动会创建 `config.json`（随机网关 Key）、`data/upstream.json` 与 `data/usage.json`（首次请求后）。之后打开 `http://127.0.0.1:7866/`。

```
node server.js
  │
  ├─ 1. 调用启动脚本（默认仓库内置 osview\start-all.cmd；
  │      也可在 config.json 配回 D:\app\Croli\_osview\start-all.cmd）
  │      网关传 CROLI_GATEWAY=1：只启动 procwatch / Croli，
  │      不再启动或打开独立的 8902 osview HTTP 页面
  │
  ├─ 2. 等 Croli 本地接口就绪（读取 %APPDATA%\Croli\cli\endpoint-*.json 并探活）
  │      Croli 观察功能由管理网关自身提供，不依赖 8902
  │
  ├─ 3. 获取免费池 token 与上游地址（直连认证）
  │      · 读 %APPDATA%\Croli\auth.json 的 Clerk 登录态；接近过期时刷新，
  │        刷新结果只写 data/croli-session.json，不覆盖官方客户端文件
  │      · GET https://api.croli.net/relay/api/relay/search 取
  │        deepseek-free-pool 的 sk（csk_…）与 url（https://ds.croli.net/v1）
  │      · 从 Windows 凭据管理器 secret:free-device-key.croli 读 P-256
  │        设备私钥，生成 x-croli-device-id/timestamp/nonce/signature
  │      · 用签名头探测 {url}/models；成功后写入 data/upstream.json
  │
  └─ 4. 启动管理网关（默认 http://127.0.0.1:7866）
```

每次启动默认重新获取令牌；若 `croli.reuse_cache=true` 且缓存里的 endpoint pid/url 与当前 Croli 实例一致，会先复用 `data/upstream.json` 并做签名探测，失败再重新获取。首次启动获取通常 5–15 秒（取决于 Croli/relay 网络响应）。面板上的「刷新 Croli 令牌」可随时重新获取。

请求 `ds.croli.net` 时，网关按以下规则现场签名（每次请求重新生成 timestamp/nonce）：

```text
canonical = METHOD + "\n" + PATH + "\n" + unix_ts + "\n" + nonce32hex
          + "\n" + sha256(body bytes) + "\n" + sha256(sk)
signature = base64url(DER ECDSA P-256 / SHA-256)
```

### Clash 前提

Croli 的登录和免费模型服务需要本机可用的代理出网。例如使用 Clash Verge 时，配置 `mixed-port: 7890`，系统代理指向 `127.0.0.1:7890`，并保持 `_osview/spoof.json` 的 `proxyHide` 为 `false`，让 Croli 读取系统代理；若设为 `true`，Croli 会改走 Clash TUN（需要开启 TUN）。

---

## 2. 面板

打开 `http://127.0.0.1:7866/`：

| 页签 | 内容 |
| --- | --- |
| 概览 | 网关/上游状态、启动流程、今日 KPI、最近调用 |
| 模型用量 | 7/14/30/90 天请求、输入/输出/缓存 token、按天 / 按模型 / 最近请求明细，支持导出 JSON/CSV |
| 接入 Magpie | 查看接入状态、一键接入/更新/移除、复制手动命令、模型列表 |
| Croli 观察 | 网关内嵌 `_osview` 功能（设备指纹/注入/事件），和面板共用同一登录鉴权；可重新执行 `start-all.cmd` |
| 日志 | sys / croli / auth / http / upstream / magpie / usage 频道日志 |

**面板需要登录**：初始密码在 `config.json` 的 `panel.password`，也可以用网关 `api_key` 登录；`npm run panel:password` 可查看，`npm run panel:password -- reset` 可重置。登录态是 HttpOnly + SameSite=Strict 的签名 Cookie；未登录访问 `/panel/api/*` 返回 401，访问页面会跳转 `/login`。

**只记录模型用量**：每条记录包含时间、模型、状态、prompt/completion/cache token、耗时、首字、客户端 UA 与请求 id；**不保存 prompt、messages 或回答正文**。

---

## 3. OpenAI 兼容接口

网关 Key 在首次启动时随机生成，写在 `config.json` 的 `api_key`，面板可复制。

```bash
# 模型列表
curl http://127.0.0.1:7866/v1/models \
  -H "Authorization: Bearer sk-croli-..."

# 对话
curl http://127.0.0.1:7866/v1/chat/completions \
  -H "Authorization: Bearer sk-croli-..." \
  -H "Content-Type: application/json" \
  -d '{"model":"DeepSeek-V4.1-Flash","messages":[{"role":"user","content":"你好"}],"stream":true}'
```

- `POST /v1/responses`：兼容 Responses API；也接受 Magpie 只填基址时发来的 `/responses` 别名。
- `GET /v1/models`：透传上游模型目录。
- `POST /v1/chat/completions`：支持流式/非流式；流式会补 `stream_options.include_usage`，并从最终 usage 帧记账。
- `/v1/*` 其他路径：通用透传（不记 token 明细）。
- `GET /healthz`：无鉴权存活探针。

### 鉴权与上游请求

- 网关 Key 是首次启动随机生成的 `sk-croli-…`，**与 Croli 的 `csk_…` / 设备私钥完全独立**；`csk_` 只存在 `data/upstream.json`，不会下发给客户端，也不会写进日志（面板只显示打码值）。
- 网关**不透传调用方的指纹头**（`User-Agent`、`x-stainless-*`、`x-title`、`referer` 等），统一使用官方客户端 Firefox 140 User-Agent，并按本次请求 body 现场计算 `x-croli-device-id / x-croli-timestamp / x-croli-nonce / x-croli-signature`。
- 面板接口 `/panel/api/*` 默认只允许本机访问；`/v1/*` 一律需要 Bearer 网关 Key。

---

## 4. 接入 Magpie

面板「接入 Magpie → 一键接入 / 更新」会调用：

```text
D:\app\magpie\magpie.com provider add croli-local url=http://127.0.0.1:7866/v1 key=<网关Key> models=<模型ID列表>
```

已存在时改用 `provider set` 更新地址/Key/模型。也可以手动执行面板上复制的命令。

接入后：

```bash
magpie providers                 # 应看到 croli-local
magpie provider show croli-local
magpie models                    # 模型列表里出现 croli-local/...
```

`config.json` 里 `magpie.auto_connect=true` 可在每次网关启动后自动接入/更新。

---

## 5. 配置

首次启动自动生成 `config.json`（参考 `config.example.json`）：

```json
{
  "server": {
    "host": "127.0.0.1",
    "port": 7866,
    "strip_codex_preamble": true
  },
  "osview": {
    "dir": ""
  },
  "croli": {
    "start_cmd": "",
    "croli_exe": "D:\\app\\Croli\\Croli.exe",
    "data_dir": "C:\\Users\\<你>\\AppData\\Roaming\\Croli",
    "reuse_cache": false
  },
  "magpie": {
    "cli": "D:\\app\\magpie\\magpie.com",
    "provider_id": "croli-local"
  }
}
```

`osview.dir` 和 `croli.start_cmd` 留空时自动使用仓库里的 `osview/`；`osview/` 只跟踪源码、`start-all.cmd` 与 `build.cmd`，首次使用先执行 `osview\build.cmd` 生成 `devicehook9.dll`、`launchinject.exe`、`procwatch.exe`、`injector.exe`。Croli 默认安装在 `D:\app\Croli\Croli.exe`，可用 `croli.croli_exe` 覆盖。

修改后重启生效。`data/upstream.json` 保存当前免费池地址与 `csk_` Key（默认 `reuse_cache=false` 不会拿来启动）；`data/croli-session.json` 仅在网关刷新过 Clerk 登录态时生成；`data/usage.json` 保存用量账本。免费池 Key 或设备状态变化时，面板「刷新 Croli 令牌」/「重启 Croli」可重新获取。

`server.strip_codex_preamble=true` 时，网关会在转发前移除请求中以 `You are Codex, an agent based on GPT-…` 开头的 system/developer 消息（以及 Responses 的 `instructions`）。这是 Codex/OMP 客户端自带的身份提示词，不属于网关提示；关闭后原样透传。注意 `gpt-6.1-sol` 自身还会自带一段约 4k tokens 的 Codex 缓存提示，这段不在网关请求里，网关无法剥离；如果只要轻量聊天，可用 `gpt-5.6-luna` 或 `DeepSeek-V4.1-Flash`。

---

## 6. 目录

```
server.js              启动编排 + HTTP 入口
src/croli.js           start-all.cmd / endpoint 探活 / 直连凭证编排 / 健康检查
src/croli-auth.js      Croli 登录态刷新 / 免费池查询 / 设备私钥与请求签名
src/proxy.js           OpenAI 兼容转发 + SSE 用量解析
src/usage.js           用量账本（按天/按模型/最近请求）
src/panel.js           面板 API 与登录/静态页
src/panel-auth.js      面板密码 / HMAC 会话 Cookie / 登录限速
src/osview.js          Croli _osview 功能内嵌模块（无 8902）
src/magpie.js          Magpie provider add/set/rm
osview/                Croli 启动/注入辅助源码、start-all.cmd、build.cmd（不跟踪 DLL/EXE）
public/                面板前端（含 login.html）
scripts/               magpie-connect / magpie-status / service（常驻）
start.cmd              手动前台启动
build.cmd              编译 osview 辅助组件 + 运行测试
install.cmd            编译缺失组件 + 安装当前用户登录自启并启动
install-service.cmd    兼容别名，转调 install.cmd
data/                  运行时生成：upstream.json、croli-session.json、usage.json、logs/
```

---

## 7. 说明

- 仅绑定 `127.0.0.1`；管理面板即使在本机也需要登录。如需局域网访问，改 `server.host` 后仍然要登录，并建议加防火墙/反向代理。
- 已把 `_osview` 功能内嵌到管理网关：`start-all.cmd` 只启动 procwatch/Croli，不再启动或打开独立的 8902 osview HTTP；所有 HTTP 只有管理网关 `7866` 一个入口，统一面板登录鉴权。
- 上游 Key 只存在本机 `data/upstream.json`，面板与日志只显示打码值。
- 网关 Key 泄露时改 `config.json` 的 `api_key` 并重启；Magpie 侧用面板「一键接入 / 更新」同步。
- **直连认证失败**：先确认 Croli 客户端已登录（`%APPDATA%\Croli\auth.json` 存在且可刷新），并且 Windows 凭据管理器里有 `secret:free-device-key.croli`。重装/移除 Croli 设备后需重启网关重新读取。
- **Magpie 报 502 / `dial tcp 127.0.0.1:7866: connectex: No connection could be made`**：说明管理网关进程没在运行，不是上游拒绝。双击 `install-service.cmd` 或执行 `npm run service:install` 让网关常驻，然后 `npm run service:status` 确认 `health.ok=true`。
- **上游 `free model service unreachable` 的 502/503**：这是 Croli 服务端临时不可用，不代表本地网关或鉴权错误。网关不会因此重启 Croli，也不会清空当前凭证；短暂恢复期间请求会等待凭证刷新。
- **Croli 进程被系统挂起 / 卡死**：健康检查连续 `recover_after_failures` 次失败（默认 2 次）会自动杀掉 Croli 主进程树并重新执行 `start-all.cmd`；概览页也有「重启 Croli」按钮。`start-all.cmd` 已调整为**先启动 Croli、再启动 procwatch**，避免 procwatch 50ms 轮询与 launchinject 同时注入导致进程卡在暂停状态。
- `gpt-6.1-sol` + `reasoning_effort: "xhigh"` 已通过网关和 Magpie 两条链路验证返回 200；如果 502，先看 Magpie 日志里的 URL 是不是 `127.0.0.1:7866` 连接被拒。

---

## 8. 贡献者

- **angy76306-cmyk** — 项目所有者与维护者，负责需求、验收与发布。
- **DeepSeek** — AI 编程助手，生成了本项目代码并协助调试。此处仅致谢其协助；版权与作者身份归项目所有者。

## 9. License

[MIT](LICENSE) © 2026 angy76306-cmyk
