---
name: universal-browser-bridge
description: 通过通用 MCP Server (`universal-browser-bridge` v2.1.0 多账号并发引擎) 与 Chrome MV3 扩展安全接管用户当前登录态浏览器，支持多 Chrome 账号同时在线与命名区分、扩展内连招批处理 (`browser_act`)、零卡顿 HUD、文件选择器注入与媒体下载。支持「主模型派单 + browser-operator-flash 自主闭环」极速操盘模式，也提供本地 HTTP (`http://127.0.0.1:18998`) 桥接。
---

# Universal Browser Bridge 操作规范 (v2.1.0 · 多账号并发 + Muse 级零卡顿自主引擎)

本 Skill 为 **通用 AI Agent 浏览器桥接器 v2.1.0**，采用 **Chrome MV3 扩展（零卡顿 CDP 隔离世界 HUD + 扩展内拟真键鼠/连招/双 `rAF` 结算/JPEG+SoM 截图 + 账号命名身份）+ 多账号共享中继守护进程 (`ws://127.0.0.1:18999` / `http://127.0.0.1:18998`) + 常驻 MCP `stdio` Server**。

## 0. 安装与多账号启用（首次启用必看）

1. 打开 Chrome `chrome://extensions`，开启右上角 **开发者模式**，加载已解压的扩展程序（选择 `<INSTALL_DIR>/universal-browser-bridge/extension`；若已加载过请点 **刷新** 升至 `v2.1.0`）。
2. **多账号同时在线**：在需要被 AI 操控的每个 Chrome 账号（Profile）里都加载/刷新本扩展，点开扩展图标填写各自的**「账号名称」**并点 **保存**（自动持久化并生成唯一 `profileId`）。多个账号可同时在线，不会互相顶号。
3. **避免 18999 端口抢占**：如果之前启用过旧版 `DSH 浏览器桥接器` 或旧版 `browser-delegation` 扩展，请先在 `chrome://extensions` 中将其关闭（只保留本扩展连 `ws://127.0.0.1:18999`）。
4. 全局 MCP 配置位于 `~/.gemini/config/mcp_config.json`（`universal-browser-bridge`），首次启用需在 Agent 客户端重载 MCP Servers 或重启会话使 `browser_*` 工具生效。

## 1. 首选工作流：主模型派单 + `browser-operator-flash` 自主闭环

对于任何需要多步界面交互的网页任务（例如 Google Flow 生图/生视频、后台表单填报、批量操作导出等），**严禁由主模型亲自一步一截图地乒乓点按钮**：

1. **主模型（规划与创意层）**：先确认需求、写好提示词、核对本地素材路径与最终输出路径，打包成一份自包含的 **Mission Brief（任务书）**。
2. **委派 `browser-operator-flash`（`Model: "flash"`）**：一次性把任务书交给它。Flash 操盘手会自己用常驻 MCP 的 `browser_tabs` / `browser_attach_tab` / `browser_act` 连招看图、自主判断、等待异步生成、处理偶发弹窗重试并完成下载落盘，**全程不回传主模型**。
3. **主模型（验收层）**：收到 `DONE` 汇报后验收最终产物即可。

## 2. 核心 MCP 工具清单（常驻零冷启动）

- **`browser_act`（主力连招）**：一次下发多步 `steps`（`click` / `dblclick` / `hover` / `type` / `key` / `scroll` / `upload` / `wait` / `settle` / `navigate` / `evaluate`），扩展内直调 CDP 并经轻量 DOM 静默 + 双 `rAF` 渲染栅栏结算后，**同一回合内联返回压缩 JPEG（含可选 SoM 编号框）与元素清单**。
- **`browser_observe`**：快速采集当前页交互元素、告警提示并内联返回 JPEG/SoM 截图。
- **`browser_tabs` / `browser_attach_tab`**：`all=true` 列出所有在线 Chrome 账号的全部标签页（每条含 `profileId` / `profileName`），可选 `profile` 筛选；用 `browser_attach_tab` 直接接管用户已打开的项目页进紫色隔离组（自动按 `tabId` 路由，仅冲突时传 `profile`）。
- **`browser_open_tab`**：单账号在线时用法不变；多账号同时在线时传入 `profile`（账号名称或 `profileId`）指定目标账号。
- **`browser_download_media`**：携带当前页面登录态拉取 `blob:` 或受保护 `https:` 媒体 URL 并写入本地绝对路径。
- **传统原子工具**（向后兼容，均支持可选 `profile` 参数）：`browser_status`、`browser_navigate`、`browser_click`、`browser_type`、`browser_date_pick`、`browser_select_option`、`browser_evaluate`、`browser_get_content`、`browser_screenshot`、`browser_set_hud`、`browser_close_tab`、`browser_cleanup_tabs`、`browser_cdp`。

## 3. 硬性安全边界

1. **禁止使用 `--remote-debugging-port=9222` 启动 Chrome**：Chrome 127+ 启用了 App-Bound Encryption，绕过扩展强起端口会导致无法读取当前登录态或损坏配置。
2. **严格物理隔离**：仅操作紫色标签组（`🤖 AI 代操作进行中`）内创建或显式接管的标签页；默认最多托管 3 个标签页。
3. **零卡顿 HUD 规范**：扩展 `hud.js` 禁用 `backdrop-filter` 与深层子树监听，使用浅层 `MutationObserver` + GPU `translate` 虚拟光标；若用户点击 HUD「接管控制」或按 `Esc`，`paused: true` 会立即中断连招等待人工处理。
4. **收尾必须清理**：新开的一次性标签页完成后调用 `browser_close_tab` 或 `browser_cleanup_tabs` 自动 `detach` Debugger 并关闭；用户原有页面如要归还，不要强关。

## 4. 本地 HTTP 兜底（非 MCP 环境）

若调用方是 Python/Shell 等不走 MCP 的脚本，可直接访问共享守护进程（`node <INSTALL_DIR>/universal-browser-bridge/src/relay-daemon.mjs`）：

- 健康检查：`GET http://127.0.0.1:18998/health`
- 调用动作：`POST http://127.0.0.1:18998/<action>`（如 `open_tab`、`attach_tab`、`act`、`observe`、`query_tabs`、`upload`、`fetch_media`、`close_tab`、`cleanup_tabs`），Body 为 JSON 参数。
