---
name: browser-delegation
description: Drive user's real Chrome browser via Extension Relay Bridge with existing login sessions, cookies, multi-profile credentials, purple tab-group isolation, and clean lifecycle auto-teardown. Use when user asks to operate authenticated websites, download reports, click/fill forms, or automate browser tasks using their existing logged-in accounts.
metadata: {"moltbot":{"emoji":"🤖","requires":{"bins":["python3"]}}}
---

# Browser Delegation (浏览器代操作能力 v2.0)

通过 **Chrome 扩展原生桥接（Extension Relay Bridge）** 架构，让 AI Agent 代替用户安全、平滑地操作其正在使用的真实 Chrome 浏览器，**100% 复用现有登录态与多账号 Cookie，且零破坏系统加密凭证**。

## 适用场景（When to Use）

- 用户需要 AI 代替其登录、查看、操作企业内部后台或带有登录态的数据平台（如广告后台、统计平台、云控制台）。
- 用户需要下载报表、点击导出、筛选表单、填写复杂数据、上传文件，或在遇到验证码/2FA 时半自动协同完成。
- 严禁要求用户重新登录账号、重新扫码或重启浏览器。

---

## 核心设计铁律（Guardrails）

1. **绝对禁止命令行强起 Chrome 调试端口**：
   - 严禁执行 `chrome.exe --remote-debugging-port=9222`！Chrome 127+ 的 App-Bound Encryption 会把这判定为恶意攻击，**直接拒绝解密 Cookie，导致用户所有账号全部被强制下线！**
2. **后台静默 + 专属紫色标签组隔离**：
   - `open_tab` 默认 `active=False`，通过 CDP `Emulation.setFocusEmulationEnabled` 让后台页签保活不降频，**绝不抢占用户当前浏览焦点**。
   - 同一任务复用同一个**紫色标签组** `[🤖 AI 代操作进行中...]`；点击 `target="_blank"` 或 `window.open` 弹出的新页签也会自动收编进紫色组。
3. **严格的生命周期闭环与本地安全隔离**：
   - 操作完成后先清理 HUD 并 `detach` 撤销顶部调试条，再 `close` 销毁标签页。
   - 扩展已收敛权限（移除 `<all_urls>` 与 `cookies` 权限）；本地 `ws://127.0.0.1:18999` 校验 `chrome-extension://` Origin，HTTP `127.0.0.1:18998` 强制校验 `~/.browser-delegation/bridge.token`（`X-Bridge-Token`）并拒绝浏览器跨站 `Origin` 请求。

---

## 首次安装 / 升级重载（必做）

本 skill 需要一个 Chrome 扩展作为桥接端，源码已随本 skill 一起入库（`extension/`）：

1. 打开 `chrome://extensions`，右上角开启 **开发者模式**。
2. 首次安装点 **加载已解压的扩展程序**，选择本 skill 的 `extension/` 目录；**若是从 v1.x 升级到 v2.0，请点该扩展卡片上的「刷新」按钮**，并重启之前残留的后台 `server.py`。
3. 确认扩展已启用；它会自动连接本机 `ws://127.0.0.1:18999`，等待 AI 侧的服务端拉起。
4. Python 侧依赖：`pip install aiohttp websockets`。
5. 可选安全黑名单：在 `~/.browser-delegation/config.json` 中配置 `{"blocked_domains": ["bank.example.com"]}`，仅作用于 AI 托管标签页，不影响日常浏览。

---

## 快速使用方法

### 方式 A：Python SDK（推荐）

```python
import os
import sys

SKILL_DIR = os.path.expanduser("~/.agents/skills/browser-delegation")  # 或 ~/.claude/skills/browser-delegation
sys.path.append(os.path.join(SKILL_DIR, "scripts"))

from client import BrowserDelegation

browser = BrowserDelegation()

# 1. 在后台紫色标签组中打开页面并等待加载完成（不抢占当前焦点）
with browser.open_tab("https://example.com/admin", group_name="🤖 AI 数据下载中...") as tab:
    # 2. 获取 AXTree 语义快照（密码框自动脱敏为 [REDACTED]）
    print(tab.snapshot(interactive_only=True))

    # 3. 优先按 ref 或 CSS 选择器执行真 CDP 点击/输入（isTrusted=true）
    tab.fill_ref("e3", "CleanPro")
    tab.click_ref("e4")

    # 4. 捕获下载报表并拿回本地文件路径
    with tab.expect_download(timeout=30) as dl:
        tab.click('button.export-csv')
    csv_path = dl.wait()
    print("已下载:", csv_path)

    # 5. 如遇到滑块验证码/二次验证，可切到前台等待人工点「交还 AI」
    # tab.wait_for_human(reason="请完成滑块验证")
```

### 方式 B：CLI 命令行快速调用

```bash
cd ~/.agents/skills/browser-delegation/scripts   # 换成你的实际安装目录

python cli.py status
python cli.py tabs
python cli.py open "https://example.com" --snapshot
python cli.py stop-all
```

---

## 架构组件

- `scripts/server.py`：本地双模安全通信服务端（WS `18999` 校验扩展 Origin + HTTP `18998` Token 鉴权 + 按 Tab 隔离事件总线）。
- `scripts/ax_tree.py`：无障碍树（AXTree）语义快照解析器与密码字段自动脱敏器。
- `scripts/client.py`：面向对象的 Python 控制 SDK（CDP 原生点击/输入/上传、弹窗收编、下载等待、`wait_for_human` 人工接管）。
- `scripts/cli.py`：命令行快捷工具。
- `extension/`：Manifest V3 Chrome 扩展源码（`background.js`、`hud.js`、`popup.html`、`popup.js`）。
