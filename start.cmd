@echo off
setlocal
cd /d "%~dp0"
title CroliGate

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 找不到 node，请把 Node.js 加入 PATH。
  pause
  exit /b 1
)

rem 已经有网关在运行时，不要重复启动（否则 EADDRINUSE）
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $r = Invoke-RestMethod -Uri 'http://127.0.0.1:7866/healthz' -TimeoutSec 2; if ($r.phase) { exit 0 } } catch { }; exit 1" >nul 2>nul
if not errorlevel 1 (
  echo 管理网关已在运行：http://127.0.0.1:7866/
  start "" http://127.0.0.1:7866/
  exit /b 0
)

netstat -ano | findstr /C:":7866 " | findstr /C:"LISTENING" >nul
if not errorlevel 1 (
  echo [错误] 端口 7866 已被其他进程占用，但 /healthz 不是本网关。
  echo 请先执行：npm run service:status
  pause
  exit /b 1
)

echo 正在启动 Croli + 管理网关，首次获取令牌可能需要 15-30 秒...
node server.js
echo.
echo 网关已退出（退出码 %errorlevel%）
pause
