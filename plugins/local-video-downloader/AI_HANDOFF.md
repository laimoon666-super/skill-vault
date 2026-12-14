# AI 助手跨机交接手册（`LocalVideoDownloader`）

> **致新电脑的 AI 助手**：  
> 本文件是给自动化 AI 助手直接阅读并执行部署的标准化交接包。请按以下步骤**全自动幂等执行**，不要改动核心协议或破坏既有设计。

---

## 0. 从 GitHub `skill-vault` 拉取与落地（首次装机必看）

如果新电脑还没有本目录，请先从公开仓库拉取并复制到用户指定的本地安装目录（例如 `D:\LocalVideoDownloader` 或 `E:\LocalVideoDownloader`，下文统称 `<安装目录>`）：

```powershell
git clone https://github.com/laimoon666-super/skill-vault.git "$env:TEMP\skill-vault"
Copy-Item -Recurse -Force "$env:TEMP\skill-vault\plugins\local-video-downloader" "<安装目录>"
Remove-Item -Recurse -Force "$env:TEMP\skill-vault"
```

*(若本机已克隆 `skill-vault`，先在该仓库执行 `git pull --ff-only`，再复制 `plugins\local-video-downloader` 到 `<安装目录>`；然后进入第 2 步运行 `<安装目录>\scripts\install.ps1` 自动生成本机独立 Token、创建 `.venv`、设开机自启并引导加载 `extension/`。)*

---

## 1. 项目概览与架构

- **用途**：Chrome / Edge 悬浮按钮 + 弹窗扩展（Manifest V3）+ 本机后台轻量 HTTP 服务（`127.0.0.1:17899`），点击即可携带浏览器真实 Cookie 将 YouTube、B 站、TikTok、抖音、X、小红书等视频直接下载并合并为 MP4 保存到本机目录。
- **核心分流策略（`proxy_mode: "auto"`）**：
  - 国内站点（`bilibili.com` / `douyin.com` / `xiaohongshu.com` / `kuaishou.com` / `weibo.com` 等）**强制直连**，避免触发海外 IP `412` 风控；
  - 海外站点（`youtube.com` / `tiktok.com` / `x.com` 等）**自动探测本机代理端口**（依次尝试 `127.0.0.1:7897` → `7890` → `10809` → `10808` → `7891` → Windows 系统代理）。
- **核心文件**：
  - `server/app.py`：纯 Python 标准库服务（无 Flask/FastAPI 依赖），调用 `.venv\Scripts\yt-dlp.exe` 与本机 `ffmpeg`；
  - `extension/`：免打包扩展源码，直接由浏览器以“已解压的扩展程序”加载；
  - `scripts/install.ps1`：幂等一键安装脚本（**无需管理员权限**）。

---

## 2. 新电脑一键部署 SOP（请直接执行）

### 第 1 步：确认目录与前置依赖
1. 确认当前项目根路径（例如 `D:\LocalVideoDownloader` 等用户指定目录，下载目录默认放在 `<安装目录>\downloads`）。
2. 检查 Python（`>= 3.10`）与 FFmpeg 是否就绪：
   ```powershell
   python --version
   ffmpeg -version
   ```
   - 若缺失 Python 或 FFmpeg，可尝试用 `-AutoInstallDeps` 让脚本调用 `winget` 自动安装（公司电脑如无 `winget` 权限，则提示用户手动装或提供便携 `ffmpeg.exe` 放到 `PATH`）。

### 第 2 步：运行一键安装脚本（幂等、自动生成新 Token 与开机自启）
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "<项目根>\scripts\install.ps1"
```
若需指定别的保存目录，可加 `-DownloadDir "<目标目录>"`；若缺依赖可加 `-AutoInstallDeps`。

该脚本会自动完成：
1. 创建/更新 `.venv` 并安装最新版 `yt-dlp[default,curl-cffi]`（自动走本机代理）；
2. 生成本机独立的 `server/config.json` 与 `extension/local_token.json`（每台电脑随机 `auth_token`，互不冲突）；
3. 生成无黑框启动脚本 `scripts/start_hidden.vbs` 并在 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\LocalVideoDownloader.lnk` 注册登录自启；
4. 启动后台伴侣并轮询验证 `http://127.0.0.1:17899/api/health`。

### 第 3 步：验收本机服务
在 PowerShell 中运行：
```powershell
Invoke-RestMethod -Uri "http://127.0.0.1:17899/api/health"
```
必须确认返回：
- `ok: true`
- `ytdlp_found: true`
- `ffmpeg_found: true`（若为 `false`，仅能下载单流、4K 合流会降级，应先补齐 FFmpeg）
- `proxy_detected`：若用户新电脑开了 Clash/代理软件（端口不同如 `7890` / `10809`），应能自动识别；若代理软件使用了其他非标准端口，引导用户在扩展右上角「⚙️ 设置 → 代理地址」里填入 `http://127.0.0.1:<端口>` 并保存即可。

可选端到端验收（下载一条 B 站视频验证直连与落盘）：
```powershell
$cfg = Get-Content "<项目根>\server\config.json" -Raw | ConvertFrom-Json
$body = @{ url = "https://www.bilibili.com/video/BV1nAkrz6EPR"; quality = "720" } | ConvertTo-Json
Invoke-RestMethod -Uri "http://127.0.0.1:17899/api/download" -Method POST -Headers @{"X-Auth-Token"=$cfg.auth_token} -ContentType "application/json" -Body $body
```
等待几秒后查询 `/api/tasks` 确认 `status == "finished"` 且下载目录生成 `.mp4` 文件，然后清理测试文件即可。

### 第 4 步：引导用户加载浏览器扩展（唯一需要人工点的 10 秒操作）
请向用户提供如下明确操作：
1. 打开 Chrome 地址栏输入 `chrome://extensions/`（或 Edge 输入 `edge://extensions/`）；
2. 开启右上角 **「开发者模式」**；
3. 点击左上角 **「加载已解压的扩展程序」**，选择目录：`<项目根>\extension`；
4. 将扩展固定到工具栏即可使用（打开 B站/YouTube/TikTok 视频页右下角会自动出现悬浮「⬇ 下载到本地」按钮）。

---

## 3. 常见交接排查速查

| 现象 | 原因与处理 |
| :--- | :--- |
| 扩展提示「无法连接本机下载伴侣」 | 双击 `scripts\start.bat`，或查看 `server\server.log`；确认 `17899` 端口未被占用 |
| `extension/local_token.json` 提示 401 | 重新跑一次 `scripts\install.ps1` 并在浏览器扩展页点一次「刷新扩展」图标 |
| 公司电脑代理端口不是 `7897` | 服务会自动探测 `7897/7890/10809/10808/7891` 及系统代理；若是其它端口，在插件设置页面填具体 `http://127.0.0.1:端口` |
| YouTube 仍提示人机校验 | 让用户在当前浏览器窗口登录一个 YouTube 账号（推荐小号）并刷新视频页再点下载 |
| 公司电脑不能装扩展开发者模式 | Edge/Chrome 若受公司策略禁止未签名扩展，则只能保留本机伴侣，直接调 `/api/download` 或改用免安装客户端 |
