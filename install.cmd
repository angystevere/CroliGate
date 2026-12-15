@echo off
setlocal EnableExtensions
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js 20.11+ is required.
  exit /b 1
)

node -e "const [a,b]=process.versions.node.split('.').map(Number); if(a<20||(a===20&&b<11)) process.exit(1)"
if errorlevel 1 (
  echo [ERROR] Node.js 20.11+ is required; current: & node -v
  exit /b 1
)

echo [1/3] Checking osview binaries...
if not exist "osview\devicehook9.dll" goto :build_osview
if not exist "osview\launchinject.exe" goto :build_osview
if not exist "osview\procwatch.exe" goto :build_osview
if not exist "osview\injector.exe" goto :build_osview
goto :install_service

:build_osview
echo osview binaries missing; running build.cmd...
call "%~dp0build.cmd"
if errorlevel 1 (
  echo [ERROR] osview build failed; install Visual Studio 2022 Build Tools C++ workload and retry.
  exit /b 1
)

:install_service
echo [2/3] Installing user startup service...
node scripts\service.mjs install
if errorlevel 1 exit /b 1

echo [3/3] Installed and started.
echo Gateway: http://127.0.0.1:7866/
echo Panel password: npm run panel:password
exit /b 0
