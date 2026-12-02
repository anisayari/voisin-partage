import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';

const run = promisify(execFile);
const settings = path.join(os.homedir(), 'Library', 'Application Support', 'Voisin', 'trusted-network');
async function identify() {
  const { stdout } = await run('/sbin/route', ['-n', 'get', 'default'], { timeout: 1500 });
  const gateway = stdout.match(/^\s*gateway:\s*([\d.]+)\s*$/m)?.[1];
  const iface = stdout.match(/^\s*interface:\s*(en\d+)\s*$/m)?.[1];
  if (!gateway || !iface) throw new Error('Could not identify the local network.');
  const arp = await run('/usr/sbin/arp', ['-n', gateway], { timeout: 1500 });
  const match = arp.stdout.match(/\bat ((?:[\da-f]{1,2}:){5}[\da-f]{1,2}) on (\w+)/i);
  if (!match || match[2] !== iface) throw new Error('Could not identify the router.');
  const link = os.networkInterfaces()[iface]?.find(ip => ip.family === 'IPv4');
  if (!link) throw new Error('The network interface is unavailable.');
  return { ip: link.address, signature: createHash('sha256').update([iface, gateway, match[1], link.cidr].join('|')).digest('hex') };
}
export async function trustMac(allow) {
  if (!allow) return fs.rm(settings, { force: true });
  const { signature } = await identify();
  await fs.mkdir(path.dirname(settings), { recursive: true, mode: 0o700 });
  await fs.writeFile(settings, signature, { mode: 0o600 });
}
export function watchMac(report) {
  let stopped = false, timer;
  async function check() {
    let ips = [];
    try {
      const { signature, ip } = await identify();
      if (signature === await fs.readFile(settings, 'utf8')) ips = [ip];
    } catch { /* Incomplete identification blocks network sharing. */ }
    if (stopped) return;
    report(ips, 'Network not trusted. To share at home, trust your home network in the Voisin menu.');
    timer = setTimeout(check, 1200);
  }
  check();
  return () => { stopped = true; clearTimeout(timer); };
}
