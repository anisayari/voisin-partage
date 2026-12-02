import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { watchMac } from './mac-network.js';

// Un profil inconnu, une sonde arrêtée ou une réponse périmée ferme l’accès LAN.
export function watchNetwork(report) {
  if (process.platform === 'darwin') return watchMac(report);
  if (process.platform !== 'win32') {
    report([], 'Le partage réseau nécessite un profil privé vérifié.');
    return () => {};
  }
  const script = fileURLToPath(new URL('./windows/profiles.ps1', import.meta.url));
  const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const lines = createInterface({ input: proc.stdout });
  const blocked = () => report([], 'Le profil réseau ne peut pas être vérifié.');
  lines.on('line', line => {
    try { report(JSON.parse(line), 'Partage suspendu sur ce réseau. Windows doit le classer comme privé.'); }
    catch { blocked(); }
  });
  proc.on('error', blocked);
  proc.on('exit', blocked);
  return () => { lines.close(); proc.kill(); };
}
