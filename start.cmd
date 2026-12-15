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

rem 首次运行：先编译 osview 辅助组件（需要 VS2022 Build Tools 的 C++ 工具链）
if not exist "osview\devicehook9.dll" goto :need_build
if not exist "osview\launchinject.exe" goto :need_build
if not exist "osview\procwatch.exe" goto :need_build
if not exist "osview\injector.exe" goto :need_build
goto :after_build

:need_build
echo [信息] 未找到 osview 辅助组件，正在自动编译（需要 VS2022 Build Tools）...
call "%~dp0build.cmd"
if errorlevel 1 (
  echo [错误] osview 编译失败。请安装 Visual Studio 2022 Build Tools（勾选“使用 C++ 的桌面开发”）后重试。
  pause
  exit /b 1
)

:after_build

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
