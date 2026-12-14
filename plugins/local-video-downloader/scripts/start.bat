@echo off
if not exist "%~dp0start_hidden.vbs" (
  echo 未找到 start_hidden.vbs，请先运行 install.bat
  pause
  exit /b 1
)
wscript.exe "%~dp0start_hidden.vbs"
echo 本地视频下载伴侣已在后台启动。
timeout /t 2 >nul
