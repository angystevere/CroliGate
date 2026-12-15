@echo off
setlocal EnableExtensions
rem Keep this file ASCII-only: cmd.exe may parse UTF-8 comments before chcp.
set "PATH=%SystemRoot%\System32;%SystemRoot%;%SystemRoot%\System32\Wbem;%SystemRoot%\System32\WindowsPowerShell\v1.0;D:\app\nodejs;%PATH%"
set "NODE=D:\app\nodejs\node.exe"
cd /d "%~dp0"

echo ==========================================
echo   Croli gateway stop
echo ==========================================

echo [1/3] Stopping gateway / panel ...
if exist "%NODE%" (
  "%NODE%" scripts\service.mjs stop >nul 2>&1
)
rem Fallback: stop the process listening on 7866.
for /f "tokens=5" %%P in ('netstat -ano ^| findstr /C:":7866 " ^| findstr /C:"LISTENING"') do (
  taskkill /PID %%P /F /T >nul 2>&1
)

echo [2/3] Stopping Croli / procwatch / croli-server ...
taskkill /IM Croli.exe /F /T >nul 2>&1
taskkill /IM croli-server.exe /F /T >nul 2>&1
taskkill /IM procwatch.exe /F /T >nul 2>&1
taskkill /IM croli-mcp.exe /F /T >nul 2>&1

echo [3/3] Checking ...
netstat -ano | findstr /C:":7866 " | findstr /C:"LISTENING" >nul 2>&1
if not errorlevel 1 (
  echo [WARN] port 7866 is still listening; check Task Manager.
) else (
  echo Port 7866 released.
)

echo.
echo Gateway, panel and Croli stopped.
echo To disable login autostart: npm run service:uninstall
exit /b 0