import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { watchMac } from './mac-network.js';

// An unknown, stopped or stale network probe closes LAN access.
export function watchNetwork(report) {
  if (process.platform === 'darwin') return watchMac(report);
  if (process.platform !== 'win32') {
    report([], 'Network sharing requires a verified private network profile.');
    return () => {};
  }
  const script = fileURLToPath(new URL('./windows/profiles.ps1', import.meta.url));
  const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const lines = createInterface({ input: proc.stdout });
  const blocked = () => report([], 'The network profile could not be verified.');
  lines.on('line', line => {
    try { report(JSON.parse(line), 'Sharing is paused. Windows must classify this network as Private to allow other devices to connect.'); }
    catch { blocked(); }
  });
  proc.on('error', blocked);
  proc.on('exit', blocked);
  return () => { lines.close(); proc.kill(); };
}
