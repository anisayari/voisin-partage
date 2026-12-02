$ErrorActionPreference = 'Stop'
$rootDir = Split-Path $PSScriptRoot -Parent
$buildDir = Join-Path $rootDir 'dist'
$exe = Join-Path $buildDir 'Voisin.exe'
$sourceFile = Join-Path $PSScriptRoot 'Voisin.cs'
if (-not (Test-Path $exe) -or (Get-Item $sourceFile).LastWriteTimeUtc -gt (Get-Item $exe).LastWriteTimeUtc) {
    $null = New-Item -ItemType Directory -Force -Path $buildDir
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    & $compiler /nologo /target:winexe /codepage:65001 /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll "/out:$exe" $sourceFile
    if ($LASTEXITCODE -ne 0) { throw 'Compilation de Voisin impossible.' }
}
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'Voisin.lnk'
$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut($shortcut)
$link.TargetPath = $exe
$link.WorkingDirectory = $rootDir
$link.Save()
Start-Process -FilePath $exe -WindowStyle Hidden
