// One-time handover for a tray server started before cleanup was available.
// This is never registered at login. It does not stop or restart any process.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { safeFilename } from '../server.js';
import { clearOnExitFor, loadOrClear } from '../storage.js';

export async function finishSession(directory, pairingDirectory, exitedAt) {
  if (!Number.isSafeInteger(exitedAt) || exitedAt > Date.now() ||
      !await clearOnExitFor(pairingDirectory, directory)) return;
  const files = new Map();
  const storage = { directory, files, safeFilename };
  await loadOrClear({ ...storage, clearOnExit: false });
  // A new server may already be accepting files. Only consider older receipts.
  for (const [id, file] of files) {
    const receipt = await fs.lstat(path.join(directory, id, 'info.json')).catch(() => null);
    if (!receipt || receipt.birthtimeMs >= exitedAt || receipt.mtimeMs >= exitedAt ||
        Date.parse(file.date) >= exitedAt) files.delete(id);
  }
  if (await clearOnExitFor(pairingDirectory, directory)) {
    await loadOrClear({ ...storage, clearOnExit: true, closing: true });
  }
}

async function waitForTrayServer() {
  const [pid, started] = process.argv.slice(2);
  if (process.platform !== 'win32' || !/^[1-9]\d*$/.test(pid) || !/^\d{13}$/.test(started)) {
    throw new Error('Expected the current Windows tray server and its start time.');
  }
  const directory = path.join(os.homedir(), 'Downloads', 'Voisin');
  const pairingDirectory = path.join(os.homedir(), '.voisin');
  if (!await clearOnExitFor(pairingDirectory, directory)) return;
  // PowerShell only holds an OS process handle and reports its actual exit time.
  const wait = String.raw`
    $ErrorActionPreference = 'Stop'
    $p = Get-Process -Id ([int]$env:VOISIN_OLD_PID)
    # Keep a process handle open so Windows can still supply ExitTime after it exits.
    $handle = $p.Handle
    if ($p.ProcessName -ne 'node' -or ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() -ne [long]$env:VOISIN_OLD_START) { exit 1 }
    $owner = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $p.Id)
    $tray = Get-Process -Id $owner.ParentProcessId
    if ($tray.Path -ne (Join-Path $PWD.Path 'dist\Voisin.exe')) { throw 'Unexpected Voisin tray executable.' }
    if (-not (Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 47831 -State Listen -OwningProcess $p.Id)) { exit 1 }
    if ($env:VOISIN_CHECK_ONLY -eq '1') { Write-Output 'verified'; return }
    $p.WaitForExit()
    if ($null -eq $p.ExitTime) { throw 'Exit time unavailable.' }
    ([DateTimeOffset]$p.ExitTime).ToUnixTimeMilliseconds()
  `;
  const check = process.argv[4] === '--check';
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', wait], {
    windowsHide: true, cwd: new URL('../', import.meta.url),
    env: { ...process.env, VOISIN_OLD_PID: pid, VOISIN_OLD_START: started, VOISIN_CHECK_ONLY: check ? '1' : '0' }
  });
  if (check) return console.log(stdout.trim());
  await finishSession(directory, pairingDirectory, Number(stdout.trim()));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await waitForTrayServer();
}
