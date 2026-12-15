@echo off
setlocal EnableExtensions
cd /d "%~dp0"

echo [1/2] Building osview helper binaries...
call "%~dp0osview\build.cmd"
if errorlevel 1 exit /b 1

where node >nul 2>nul
if errorlevel 1 (
  echo [WARN] Node.js not found; skipping tests.
  exit /b 0
)

echo [2/2] Running tests...
node --test
if errorlevel 1 exit /b 1

echo Build complete.
exit /b 0
