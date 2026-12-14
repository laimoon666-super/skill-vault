#requires -Version 5.1
param(
    [switch]$NoStartup,
    [switch]$SkipPipUpgrade,
    [switch]$AutoInstallDeps,
    [string]$DownloadDir = ""
)

$ErrorActionPreference = "Stop"
$RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$ServerDir = Join-Path $RootDir "server"
$ExtDir = Join-Path $RootDir "extension"
$VenvDir = Join-Path $RootDir ".venv"
$DefaultDlDir = if ($DownloadDir) { $DownloadDir } else { Join-Path $RootDir "downloads" }

function Test-PortOpen([string]$HostName, [int]$Port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $client.BeginConnect($HostName, $Port, $null, $null)
        if ($iar.AsyncWaitHandle.WaitOne(250, $false)) {
            $client.EndConnect($iar)
            return $true
        }
        return $false
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

function Find-LocalProxy {
    foreach ($p in @(7897, 7890, 10809, 10808, 7891)) {
        if (Test-PortOpen "127.0.0.1" $p) {
            return "http://127.0.0.1:$p"
        }
    }
    try {
        $reg = Get-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings" -ErrorAction SilentlyContinue
        if ($reg -and $reg.ProxyEnable -eq 1 -and $reg.ProxyServer) {
            $s = [string]$reg.ProxyServer
            if ($s -notmatch "://") { $s = "http://$s" }
            return $s
        }
    } catch {}
    return $null
}

function Find-PythonCmd {
    foreach ($name in @("python", "py")) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        if (-not $cmd) { continue }
        try {
            $ver = if ($name -eq "py") { & py -3 -c "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}')" } else { & python -c "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}')" }
            if ($LASTEXITCODE -eq 0 -and $ver -match "^(\d+)\.(\d+)") {
                $maj = [int]$Matches[1]; $min = [int]$Matches[2]
                if ($maj -gt 3 -or ($maj -eq 3 -and $min -ge 10)) {
                    return $name
                }
            }
        } catch {}
    }
    return $null
}

function Find-Ffmpeg {
    $c = Get-Command "ffmpeg" -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    $wingetPkg = Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Packages"
    if (Test-Path $wingetPkg) {
        $hit = Get-ChildItem -Path $wingetPkg -Filter "ffmpeg.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($hit) { return $hit.FullName }
    }
    return $null
}

Write-Host "[1/6] 检查 Python 与 FFmpeg..." -ForegroundColor Cyan
$pyCmd = Find-PythonCmd
if (-not $pyCmd -and $AutoInstallDeps -and (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Host "未找到 Python 3.10+，尝试通过 winget 安装 Python 3.13..."
    & winget install -e --id Python.Python.3.13 --accept-package-agreements --accept-source-agreements
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
    $pyCmd = Find-PythonCmd
}
if (-not $pyCmd) {
    throw "未找到 Python 3.10+。请先安装 Python 3.10+ 或使用 -AutoInstallDeps 参数自动安装。"
}

$ffmpegPath = Find-Ffmpeg
if (-not $ffmpegPath -and $AutoInstallDeps -and (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Host "未找到 FFmpeg，尝试通过 winget 安装 Gyan.FFmpeg..."
    & winget install -e --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements
    $ffmpegPath = Find-Ffmpeg
}
if (-not $ffmpegPath) {
    Write-Warning "未检测到 FFmpeg：1080P/4K 音视频合流需要 FFmpeg（可运行 winget install Gyan.FFmpeg）。"
}

Write-Host "[2/6] 准备虚拟环境与 yt-dlp..." -ForegroundColor Cyan
$venvPy = Join-Path $VenvDir "Scripts\python.exe"
$venvPyw = Join-Path $VenvDir "Scripts\pythonw.exe"
if (-not (Test-Path $venvPy)) {
    if ($pyCmd -eq "py") { & py -3 -m venv $VenvDir } else { & python -m venv $VenvDir }
}
if (-not (Test-Path $venvPy)) { throw "创建 .venv 失败: $venvPy 不存在" }

$proxy = Find-LocalProxy
if ($proxy) {
    Write-Host "检测到本机代理 $proxy，将用于加速安装 yt-dlp"
    $env:HTTP_PROXY = $proxy
    $env:HTTPS_PROXY = $proxy
}

$venvYt = Join-Path $VenvDir "Scripts\yt-dlp.exe"
if (-not $SkipPipUpgrade -or -not (Test-Path $venvYt)) {
    & $venvPy -m pip install --disable-pip-version-check -q -U "yt-dlp[default,curl-cffi]"
    if ($LASTEXITCODE -ne 0) { throw "安装 yt-dlp[default,curl-cffi] 失败" }
}

Write-Host "[3/6] 初始化下载目录与本地认证配置..." -ForegroundColor Cyan
New-Item -ItemType Directory -Force -Path $DefaultDlDir | Out-Null
$cfgPath = Join-Path $ServerDir "config.json"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

if (Test-Path $cfgPath) {
    $cfg = (Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8) | ConvertFrom-Json
    if (-not $cfg.auth_token -or $cfg.auth_token -eq "REPLACE_WITH_RANDOM_HEX_TOKEN") {
        $bytes = New-Object byte[] 16
        [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
        $cfg.auth_token = ([System.BitConverter]::ToString($bytes) -replace "-", "").ToLowerInvariant()
    }
    if ($DownloadDir) { $cfg.download_dir = $DefaultDlDir }
    if (-not $cfg.download_dir) { $cfg.download_dir = $DefaultDlDir }
} else {
    $bytes = New-Object byte[] 16
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $token = ([System.BitConverter]::ToString($bytes) -replace "-", "").ToLowerInvariant()
    $cfg = [ordered]@{
        host            = "127.0.0.1"
        port            = 17899
        auth_token      = $token
        download_dir    = $DefaultDlDir
        proxy_mode      = "auto"
        proxy_url       = "auto"
        default_quality = "best"
        max_concurrent  = 3
    }
}
[System.IO.File]::WriteAllText($cfgPath, ($cfg | ConvertTo-Json -Depth 5), $utf8NoBom)

$tokenJson = [ordered]@{
    api_base   = "http://127.0.0.1:$($cfg.port)"
    auth_token = $cfg.auth_token
}
[System.IO.File]::WriteAllText((Join-Path $ExtDir "local_token.json"), ($tokenJson | ConvertTo-Json -Depth 3), $utf8NoBom)

Write-Host "[4/6] 生成无黑框启动脚本与开机自启..." -ForegroundColor Cyan
$vbsPath = Join-Path $PSScriptRoot "start_hidden.vbs"
$appPy = Join-Path $ServerDir "app.py"
$vbsContent = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.Run """$venvPyw"" ""$appPy""", 0, False
"@
[System.IO.File]::WriteAllText($vbsPath, $vbsContent, [System.Text.Encoding]::GetEncoding(936))

if (-not $NoStartup) {
    $startupDir = [Environment]::GetFolderPath("Startup")
    $lnkPath = Join-Path $startupDir "LocalVideoDownloader.lnk"
    $ws = New-Object -ComObject WScript.Shell
    $sc = $ws.CreateShortcut($lnkPath)
    $sc.TargetPath = "wscript.exe"
    $sc.Arguments = """$vbsPath"""
    $sc.WorkingDirectory = $RootDir
    $sc.Description = "LocalVideoDownloader Companion Server"
    $sc.Save()
}

Write-Host "[5/6] 重启本机伴侣服务..." -ForegroundColor Cyan
& (Join-Path $PSScriptRoot "stop.ps1")
Start-Process -FilePath "wscript.exe" -ArgumentList "`"$vbsPath`"" -WorkingDirectory $RootDir

Write-Host "[6/6] 校验 /api/health..." -ForegroundColor Cyan
$healthUrl = "http://127.0.0.1:$($cfg.port)/api/health"
$health = $null
for ($i = 1; $i -le 20; $i++) {
    Start-Sleep -Milliseconds 500
    try {
        $health = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 2
        if ($health.ok) { break }
    } catch {}
}
if (-not $health -or -not $health.ok) {
    throw "伴侣启动超时，请查看 $ServerDir\server.log"
}

Write-Host ""
Write-Host "================ 安装完成 ================" -ForegroundColor Green
Write-Host "项目目录     : $RootDir"
Write-Host "默认下载目录 : $($health.download_dir)"
Write-Host "服务地址     : http://127.0.0.1:$($cfg.port)"
Write-Host "yt-dlp 版本  : $($health.ytdlp_version)"
Write-Host "FFmpeg 状态  : $(if ($health.ffmpeg_found) { '已就绪' } else { '未找到' })"
Write-Host "JS 运行时    : $(if ($health.js_runtime) { $health.js_runtime } else { '未找到' })"
Write-Host "探测到代理   : $(if ($health.proxy_detected) { $health.proxy_detected } else { '无（直连模式）' })"
Write-Host "浏览器扩展路径: $ExtDir"
Write-Host "加载方式     : 打开 chrome://extensions 或 edge://extensions -> 开启开发者模式 -> 加载已解压的扩展程序 -> 选择上方扩展路径"
Write-Host "==========================================" -ForegroundColor Green