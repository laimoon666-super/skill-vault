# 插件清单

本仓库对插件分两类处理：

| 类别 | 是否备份文件 | 原因 |
|:---|:---|:---|
| **自研插件** | ✅ **完整备份源码** | 商店里没有，丢了就真没了；且多以本地链接方式挂载，包管理器拉不回来 |
| **第三方插件** | ❌ 只记录名称与来源 | 官方商店随时可重装，且体积大、更新快 |

---

## 一、自研插件（完整备份）

源码存放在本仓库 `plugins/<插件名>/`。按各插件自己的 `README.md` 手动恢复。

| 插件名 | 平台 | 目录 | 版本 | 用途 | 恢复方式 |
|:---|:---|:---|:---|:---|:---|
| `token-stats` | 🖥️ **仅 DSH** | [`plugins/token-stats/`](./token-stats/) | 1.0.0 | DSH 桌面端 Token 用量统计面板：折叠全部会话日志，按 provider / 模型统计 token 消耗，支持今日 / 近 7 天 / 近 30 天 / 自定义区间 | 见 [`token-stats/README.md`](./token-stats/README.md)：改 profile 的 `package.json`（`bundles` 加一行 + `link:` 依赖）后 `pnpm install` |
| `local-video-downloader` | 🌐 **Chrome / Edge + Windows** | [`plugins/local-video-downloader/`](./local-video-downloader/) | 1.0.0 | 浏览器悬浮一键下载器 + 本机后台伴侣（`yt-dlp` + `FFmpeg`）：自动带浏览器实时登录态 Cookie 下载 YouTube / B站 / TikTok / 抖音 / X / 小红书高清视频，国内强制直连、海外自动探测本机代理 | 见 [`local-video-downloader/AI_HANDOFF.md`](./local-video-downloader/AI_HANDOFF.md) 或 [`README.md`](./local-video-downloader/README.md)：运行 `scripts\install.ps1` 后加载 `extension/` |
| `universal-browser-bridge` | 🌐 **Chrome / Edge + Node.js (MCP)** | [`plugins/universal-browser-bridge/`](./universal-browser-bridge/) | 2.1.0 | 多账号并发 + Muse 级零卡顿 AI 浏览器桥接插件：支持多 Chrome Profile 同时在线与持久化命名区分、CDP 隔离世界 HUD + 19 个常驻 MCP 工具（`browser_act` 连招、双 `rAF` 结算、`OffscreenCanvas` JPEG/SoM、可选 `profile` 路由）+ `browser-operator-flash` 自主闭环子智能体 | 见 [`universal-browser-bridge/README.md`](./universal-browser-bridge/README.md)：`npm install`、加载 `extension/` 并挂载 `src/mcp-server.mjs` |

---

## 二、第三方插件（只记录不备份）

### 为什么不备份文件

这些插件从官方商店 / 远程市场下载，随时可以重装。备份它们没有意义：

- 单个插件可能只有几 MB，但缓存目录累计可达数百 MB（含二进制运行时）
- 官方会持续更新版本，备份下来的是旧快照
- 重装只要一条命令

**需要还原时**：照下表把插件重新装一遍即可，不用从本仓库复制文件。

### 安装方式速查

| 平台 | 命令 |
|---|---|
| Codex | `codex plugin install <name>` |
| Claude Code | `/plugin install <name>@<marketplace>` |
| DSH | 在 Agent 预设界面导入 |

### 已安装的第三方插件

> 下表为模板。等用户点名要记录哪些插件后再逐行填写。

| 插件名 | 来源 / 市场 | 版本 | 用途 | 备注 |
|:---|:---|:---|:---|:---|
| _（待登记）_ | | | | |

<!--
填写示例：

| 插件名 | 来源 / 市场 | 版本 | 用途 | 备注 |
|:---|:---|:---|:---|:---|
| figma | openai-curated-remote | 2.0.10 | Figma 设计稿转代码、设计系统规则 | 含 4 个 skill |
| github | openai-curated-remote | 0.1.5 | GitHub PR / Issue 操作 | |
| browser | openai-bundled | 26.616.81150 | 浏览器自动化（内置） | 系统自带，无需重装 |

登记前请确认「来源 / 市场」写准确，否则换机器时找不到。
-->
