@echo off
setlocal
cd /d "%~dp0"
if not exist "node_modules\yazl\package.json" goto install
if not exist "node_modules\@noble\hashes\sha2.js" goto install
goto ready
:install
  call npm.cmd ci --ignore-scripts
  if errorlevel 1 goto error
:ready
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0windows\start.ps1"
if errorlevel 1 goto error
exit /b 0
:error
echo Check that Node.js 22 or later is installed.
pause
exit /b 1
