@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0stop.ps1"
echo 本地视频下载伴侣已停止。
timeout /t 2 >nul
