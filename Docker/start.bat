@echo off
chcp 65001 >nul
cd /d "%~dp0"
set URL=http://127.0.0.1:8787
netstat -ano | findstr "127.0.0.1:8787" | findstr "LISTENING" >nul
if %errorlevel%==0 (
  echo 管理台已经在运行：%URL%
  start "" %URL%
  exit /b 0
)
echo 正在启动 %URL%
start "WSL Docker" cmd /k "cd /d %~dp0 && uv run python server.py"
timeout /t 1 /nobreak >nul
start "" %URL%
