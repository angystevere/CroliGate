@echo off
setlocal EnableExtensions
pushd "%~dp0"

where cl >nul 2>nul
if not errorlevel 1 goto :have_cl

set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" goto :try_fixed
for /f "usebackq delims=" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSINSTALL=%%i"
if not defined VSINSTALL goto :try_fixed
if exist "%VSINSTALL%\VC\Auxiliary\Build\vcvars64.bat" call "%VSINSTALL%\VC\Auxiliary\Build\vcvars64.bat" >nul
goto :check_cl

:try_fixed
if exist "%ProgramFiles(x86)%\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" call "%ProgramFiles(x86)%\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul

:check_cl
where cl >nul 2>nul
if errorlevel 1 (
  echo [ERROR] MSVC cl.exe not found.
  echo Install Visual Studio 2022 Build Tools with the C++ workload, or run from a Developer Command Prompt.
  popd
  exit /b 1
)

:have_cl
echo Building devicehook9.dll...
cl /nologo /utf-8 /O2 /LD /EHsc devicehook.cpp /Fe:devicehook9.dll /link /DLL advapi32.lib
if errorlevel 1 goto :fail
echo Building injector.exe...
cl /nologo /utf-8 /O2 /EHsc injector.cpp /Fe:injector.exe
if errorlevel 1 goto :fail
echo Building launchinject.exe...
cl /nologo /utf-8 /O2 /EHsc launchinject.cpp /Fe:launchinject.exe
if errorlevel 1 goto :fail
echo Building procwatch.exe...
cl /nologo /utf-8 /O2 /EHsc procwatch.cpp /Fe:procwatch.exe
if errorlevel 1 goto :fail

del /q *.obj *.lib *.exp >nul 2>nul

if not exist "devicehook9.dll" goto :missing
if not exist "injector.exe" goto :missing
if not exist "launchinject.exe" goto :missing
if not exist "procwatch.exe" goto :missing

echo Build complete.
popd
exit /b 0

:missing
echo [ERROR] Build finished but expected output files are missing.
popd
exit /b 1

:fail
echo [ERROR] Build failed.
popd
exit /b 1
