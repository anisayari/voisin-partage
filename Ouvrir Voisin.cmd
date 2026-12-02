@echo off
setlocal
cd /d "%~dp0"
if not exist "node_modules\qrcode\package.json" (
  call npm.cmd ci --ignore-scripts
  if errorlevel 1 goto erreur
)
node server.js --open
if errorlevel 1 goto erreur
exit /b 0
:erreur
echo Verifiez que Node.js 22 ou plus recent est installe.
pause
exit /b 1
