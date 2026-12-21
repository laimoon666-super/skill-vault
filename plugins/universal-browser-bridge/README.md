# Universal Browser Bridge v2.1.0 (多账号并发 + Muse 级零卡顿 AI 浏览器桥接插件)

跨平台、多 Agent 通用 Chrome 浏览器桥接插件（**Chrome MV3 扩展 + 共享中继守护进程 + 常驻标准 MCP `stdio` Server + Flash 自主操盘子智能体**），在不重登、不破坏 Chrome 127+ App-Bound Encryption 的前提下，直接安全接管用户当前已登录的真实 Chrome 会话。

---

## v2.1.0 核心特性

1. **多 Chrome 账号（Profile）并发连接与命名区分**：
   - 支持多个独立 Chrome 用户配置文件同时连接共享中继，**不再互相顶号**（仅对同一 `profileId` 重连替换旧连接，兼容旧版 v2.0.0 扩展无痛共存）。
   - 扩展弹窗新增持久化「账号名称」与自动生成的唯一 `profileId`（改名实时推送生效，重启浏览器永久记住）。
   - `browser_status` / `browser_tabs` 返回每个标签页的 `profileId` 与 `profileName` 归属标注；所有 `tabId` 类工具自动按所属账号路由，全部 19 个 MCP 工具均支持可选 `profile` 参数精确指定目标账号。
2. **Muse 级零卡顿 CDP 隔离世界 HUD（`extension/hud.js`）**：
   - 运行在独立 CDP Isolated World (`__ubb_hud_world`) + `popover="manual"` + `contain: layout style`，**零 `backdrop-filter`**、**零 `subtree: true` 全树监听**（仅浅层监听 `document` / `documentElement`），在 Google Flow / 视频 / WebGL 等重度 SPA 页面不拖垮主线程帧率。
   - 纯 GPU `style.translate` 虚拟 AI 光标（`24ms linear` 补间 + 点击缩放动画），支持随时点击「接管控制」或按 `Esc` 立即暂停交还人工。
2. **扩展内连招引擎（`browser_act`）+ 双 `rAF` 渲染结算**：
   - 单次下发 1~20 步复合操作（`click`/`dblclick`/`hover`/`type`/`key`/`scroll`/`upload`/`wait`/`settle`/`navigate`/`evaluate`），在扩展进程内直调 CDP 拟真鼠标轨迹与分段键入，消灭跨进程 IPC 乒乓。
   - 动作后采用 **轻量 DOM 静默窗 + 双 `requestAnimationFrame` (`rAF -> rAF`) 渲染栅栏** 结算，拒绝死等 `sleep`。
   - `Page.captureScreenshot` 启用 `fromSurface: true` + `optimizeForSpeed: true`，在 Service Worker `OffscreenCanvas` 内缩放并叠画 **Set-of-Mark (SoM)** 元素编号框后导出压缩 JPEG，**同回合直接内联返回图像与交互元素清单**。
3. **CDP 文件选择器高速注入 & 媒体下载**：
   - 原生监听 `Page.fileChooserOpened` + `DOM.setFileInputFiles`，无需静态 `<input type="file">` 即可上传本地素材；支持 `browser_download_media` 携带登录态直接保存 `blob:` / 受保护媒体。
4. **常驻共享中继（`relay-daemon.mjs`）+ 目标委派 Flash 自主闭环（`agents/browser-operator-flash.md`）**：
   - 多个 AI Agent 并发共用 `ws://127.0.0.1:18999` + `http://127.0.0.1:18998`。
   - 主模型只出面下发完整任务书，由 `browser-operator-flash`（`model: flash`）自主看图连招并交付成品，彻底消灭主模型逐按钮乒乓延迟。

---

## 目录结构

- `extension/` — Chrome MV3 扩展源码 v2.1.0（`manifest.json`, `background.js`, `hud.js`, `popup.*`, `icons/`）
- `src/mcp-server.mjs` — 标准 MCP `stdio` 服务端（19 个 `browser_*` 工具）
- `src/relay-daemon.mjs` — 共享 WebSocket (`18999`) + HTTP (`18998`) 中继守护进程
- `src/bridge-client.mjs` — 自动拉起守护进程与 HTTP RPC 客户端
- `agents/browser-operator-flash.md` — 自主浏览器操盘子智能体定义（`model: flash`）
- `configs/mcp-clients.json` — Antigravity / Claude Code / Codex / Gemini CLI 配置模板
- `scripts/manage-relay.ps1` — PowerShell 守护进程启停脚本
- `tests/test_mcp_and_relay.mjs` — MCP 工具清单、并发复用与全链路 Mock 测试
- `tests/test_multi_profile.mjs` — 多 Chrome 账号并发、命名区分、冲突消歧、动态改名与旧版兼容端到端测试
- `SKILL.md` — Agent 操作规范（同步于仓库 `skills/universal-browser-bridge/SKILL.md`）

---

## 跨机快速安装

### 1. 拉取并安装依赖

```powershell
git clone https://github.com/laimoon666-super/skill-vault.git "$env:TEMP\skill-vault"
Copy-Item -Recurse -Force "$env:TEMP\skill-vault\plugins\universal-browser-bridge" "<INSTALL_DIR>\universal-browser-bridge"
Remove-Item -Recurse -Force "$env:TEMP\skill-vault"

cd "<INSTALL_DIR>\universal-browser-bridge"
npm install
```

### 2. 在 Chrome 加载扩展

1. 打开 `chrome://extensions/`，开启右上角 **「开发者模式」**；
2. 点击 **「加载已解压的扩展程序」**，选择 `<INSTALL_DIR>\universal-browser-bridge\extension`；
3. 若本机曾启用旧版 `browser-delegation` / `DSH 浏览器桥接器`（同样使用 `18999` 端口），请先关闭旧扩展开关以免互相顶号。

### 3. 注册 MCP Server（并可选安装 Flash 操盘手）

在 `~/.gemini/config/mcp_config.json`（或 Claude Desktop / Cursor / Gemini CLI 对应配置，参考 [`configs/mcp-clients.json`](./configs/mcp-clients.json)）中添加：

```json
{
  "mcpServers": {
    "universal-browser-bridge": {
      "command": "node",
      "args": [
        "<INSTALL_DIR>/universal-browser-bridge/src/mcp-server.mjs"
      ]
    }
  }
}
```

如需启用主模型派单 + Flash 自主闭环，将 `agents/browser-operator-flash.md` 复制到全局 `~/.gemini/config/agents/` 或工作区 `.agents/agents/` 目录。

### 4. 运行自检测试

```powershell
cd "<INSTALL_DIR>\universal-browser-bridge"
npm test
```

---

## 19 个 MCP 工具一览

| 工具名 | 作用 |
| --- | --- |
| **`browser_act`** | **主力连招**：扩展内批量执行 1~20 步操作 + 双 `rAF` 结算 + 同回合内联返回带 SoM 编号 JPEG 与元素表 |
| **`browser_observe`** | 快速采集当前页交互元素、告警提示与内联 SoM/JPEG 截图 |
| **`browser_tabs`** | `all=false` 列 AI 托管页；`all=true` 列 Chrome 全部打开的标签页 |
| **`browser_attach_tab`** | 收编用户已打开的标签页进紫色 AI 分组并挂载零卡顿 HUD |
| **`browser_download_media`** | 携带页面登录态拉取 `blob:` / 受保护媒体 URL 并写入本地文件 |
| `browser_status` | 检查共享中继、扩展连接状态与当前 AI 托管标签页 |
| `browser_open_tab` | 在紫色隔离分组中打开或复用标签页 |
| `browser_navigate` | 导航到指定 URL 并等待加载完成 |
| `browser_click` | 按坐标 / `ref` / 选择器 / 文本执行拟真点击 |
| `browser_type` | 清空并输入文本（支持 React/Vue 受控组件与回车提交） |
| `browser_date_pick` | 日历区间选择 |
| `browser_select_option` | 原生/自定义下拉框选择 |
| `browser_evaluate` | 通过 CDP `Runtime.evaluate` 执行页面 JS |
| `browser_get_content` | 提取纯文本 / 可交互元素 / HTML |
| `browser_screenshot` | 截取 PNG/JPEG 并返回原生 MCP Image Content |
| `browser_set_hud` | 更新页面悬浮 HUD 状态文案 |
| `browser_close_tab` | 解绑 Debugger 并优雅关闭 AI 标签页 |
| `browser_cleanup_tabs` | 回收空闲或全部 AI 标签页 |
| `browser_cdp` | 透传底层 CDP 命令 |

---

## 安全与隔离边界

- **禁止 `--remote-debugging-port=9222`**：避免触发 Chrome 127+ App-Bound Encryption 导致 Cookie 隔离或账号登出。
- **紫色分组物理隔离**：仅操作 AI 分组内创建或显式接管的标签页（默认上限 3 个），绝不误关用户私人标签页。
- **本地回环绑定**：中继仅监听 `127.0.0.1:18998` / `18999`，不暴露公网端口。
