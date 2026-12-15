@echo off
setlocal EnableExtensions
cd /d "%~dp0"

if not defined CROLI_EXE set "CROLI_EXE=D:\app\Croli\Croli.exe"
set "DLL=%~dp0devicehook9.dll"

if not exist "%~dp0launchinject.exe" (
  echo [ERROR] launchinject.exe not found. Run build.cmd first.
  exit /b 1
)
if not exist "%~dp0procwatch.exe" (
  echo [ERROR] procwatch.exe not found. Run build.cmd first.
  exit /b 1
)
if not exist "%DLL%" (
  echo [ERROR] devicehook9.dll not found. Run build.cmd first.
  exit /b 1
)

tasklist /FI "IMAGENAME eq Croli.exe" | findstr /I "Croli.exe" >nul
if errorlevel 1 (
  if not exist "%CROLI_EXE%" (
    echo [ERROR] Croli.exe not found: %CROLI_EXE%
    exit /b 1
  )
  "%~dp0launchinject.exe" "%CROLI_EXE%" "%DLL%" >nul
  if errorlevel 1 (
    echo [ERROR] launchinject failed for %CROLI_EXE%
    exit /b 1
  )
)

tasklist /FI "IMAGENAME eq procwatch.exe" | findstr /I "procwatch.exe" >nul
if errorlevel 1 (
  start "procwatch" /min "%~dp0procwatch.exe" "%DLL%"
)

echo Croli started. Gateway: http://127.0.0.1:7866/
ping -n 2 127.0.0.1 >nul
exit /b 0
