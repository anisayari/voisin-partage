@echo off
setlocal
cd /d "%~dp0"
if not exist "node_modules\yazl\package.json" (
  call npm.cmd ci --ignore-scripts
  if errorlevel 1 goto erreur
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0windows\start.ps1"
if errorlevel 1 goto erreur
exit /b 0
:erreur
echo Verifiez que Node.js 22 ou plus recent est installe.
pause
exit /b 1
