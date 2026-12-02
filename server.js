import http from 'node:http';
import dgram from 'node:dgram';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import QRCode from 'qrcode';
import { Transform } from 'node:stream';
import { archive } from './archive.js';
import { watchNetwork } from './network.js';
import { trustMac } from './mac-network.js';
import { createPeers } from './peers.js';
import { discover } from './discovery.js';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/pairing.js', ['pairing.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']]
]);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const privateIp = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
const fail = (status, message) => Object.assign(new Error(message), { status });
const ipNumber = ip => ip.split('.').reduce((n, octet) => (n << 8) | Number(octet), 0);

async function localInterface(preferred) {
  const candidates = Object.values(os.networkInterfaces()).flat()
    .filter(item => item.family === 'IPv4' && !item.internal && privateIp.test(item.address));
  if (preferred) {
    const selected = candidates.find(item => item.address === preferred);
    if (!selected) throw new Error('VOISIN_IP must be a private IPv4 address on this computer.');
    return selected;
  }
  const socket = dgram.createSocket('udp4');
  try {
    const address = await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.connect(9, '192.0.2.1', () => resolve(socket.address().address));
    });
    return candidates.find(item => item.address === address) ?? candidates[0];
  } catch {
    return candidates[0];
  } finally {
    socket.close();
  }
}

function safeFilename(encoded) {
  let name;
  try { name = decodeURIComponent(encoded || ''); }
  catch { throw fail(400, 'Could not read the file name.'); }
  name = name.normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').replace(/[. ]+$/g, '');
  if (!name || name === '.') throw fail(400, 'A file name is required.');
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) name = '_' + name;
  while (Buffer.byteLength(name) > 240) name = Array.from(name).slice(0, -1).join('');
  return name;
}

export async function start({ port = Number(process.env.VOISIN_PORT || 47831),
  directory = process.env.VOISIN_DIR || path.join(os.homedir(), 'Downloads', 'Voisin'),
  address = process.env.VOISIN_IP, selectInterface = localInterface, monitor = watchNetwork,
  pairingDirectory = process.env.VOISIN_CONFIG_DIR || path.join(os.homedir(), '.voisin'),
  computerName = os.hostname(), discoverPeers = discover } = {}) {
  const lan = await selectInterface(address);
  const newCode = () => String(randomInt(100000000)).padStart(8, '0');
  let code = newCode();
  const sessions = new Map();
  const failures = new Map();
  const files = new Map();
  const uploads = new Map();
  const downloads = new Map();
  const activeDownloads = new Set();
  const removing = new Set();
  await fs.mkdir(directory, { recursive: true });
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
    try {
      const meta = JSON.parse(await fs.readFile(path.join(directory, entry.name, 'info.json'), 'utf8'));
      if (meta.id === entry.name && safeFilename(encodeURIComponent(meta.name)) === meta.name &&
          (await fs.lstat(path.join(directory, entry.name, 'contenu', meta.name))).isFile()) files.set(meta.id, meta);
    } catch { /* Ignore incomplete or moved uploads. */ }
  }
  let lanUrl;
  let qr;
  let allowedUntil = 0;
  let stopDiscovery, discoveryUnavailable = false, retryDiscoveryAt = 0;
  const allowed = () => Boolean(lanUrl) && Date.now() < allowedUntil;
  function checkAttempts(ip) {
    const recent = (failures.get(ip) || []).filter(t => Date.now() - t < 60000);
    if (recent.length >= 8) throw fail(429, 'Wait one minute before trying again.');
    return recent;
  }
  function checkCode(ip, matches) {
    const recent = checkAttempts(ip);
    if (!matches(code)) {
      failures.set(ip, [...recent, Date.now()]);
      throw fail(401, 'Incorrect code. Check the code on the host computer.');
    }
    failures.delete(ip);
  }
  const peers = await createPeers({ folder: pairingDirectory, name: computerName.slice(0, 80), allowed, checkAttempts, checkCode,
    revoke: key => { for (const [token, session] of sessions) if (session.peer === key) sessions.delete(token); }
  });
  let networkMessage = 'Checking the network profile…';
  async function handle(req, res) {
    const onPC = req.socket.localAddress === '127.0.0.1';
    const host = req.socket.localAddress + ':' + req.socket.localPort;
    if (req.headers.host !== host || (!onPC && (Date.now() >= allowedUntil ||
        (ipNumber(req.socket.remoteAddress) & ipNumber(lan.netmask)) !== (ipNumber(lan.address) & ipNumber(lan.netmask)))))
      throw fail(403, 'Network sharing is paused.');
    const route = req.url;
    const post = req.method === 'POST';
    const get = req.method === 'GET';
    if (post && (req.headers['x-voisin'] !== '1' ||
        (req.headers.origin && req.headers.origin !== 'http://' + host))) throw fail(403, 'Request origin denied.');
    function json(body) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(body));
    }
    if (get && assets.has(route)) {
      const [name, type] = assets.get(route);
      res.setHeader('Content-Type', type);
      return res.end(await fs.readFile(new URL('./public/' + name, import.meta.url)));
    }
    if (post && !onPC && ['/api/desktop/challenge', '/api/desktop/confirm'].includes(route))
      return json(await peers.handshake(route.split('/').pop(), req));
    if (post && (route === '/api/pair' || route === '/api/desktop/join')) {
      let peer;
      if (route === '/api/desktop/join') {
        if (onPC) throw fail(403, 'Open the computer on its network address.');
        peer = peers.redeem(req.headers['x-voisin-ticket']);
      } else if (!onPC) checkCode(req.socket.remoteAddress, expected => req.headers['x-voisin-code'] === expected);
      const token = randomBytes(32).toString('hex');
      for (const [key, session] of sessions) if (session.expires <= Date.now()) sessions.delete(key);
      const saved = /(?:^|;\s*)voisinDevice=([a-f0-9-]{36})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
      const device = onPC ? 'pc' : (uuid.test(saved || '') ? saved : randomUUID());
      sessions.set(token, { expires: Date.now() + 86400000, device, peer, delivered: new Set() });
      res.setHeader('Set-Cookie', ['voisin=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400',
        'voisinDevice=' + device + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000']);
      return json({ ok: true });
    }
    const token = /(?:^|;\s*)voisin=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    const session = sessions.get(token);
    if (!(session?.expires > Date.now())) throw fail(401, 'Pair this device with the host computer.');
    const { device } = session;
    if (post && route.startsWith('/api/peers/')) {
      if (!onPC || device !== 'pc') throw fail(403, 'This action is available only on the host computer.');
      const match = /^\/api\/peers\/([A-Za-z0-9_-]{59})\/(open|favorite|once|forget)$/.exec(route);
      if (!match) throw fail(400, 'Unknown pairing action.');
      return json(await peers.action(match[1], match[2], req.headers['x-voisin-code']));
    }
    if (post && ['/api/network/trust', '/api/network/forget'].includes(route)) {
      if (!onPC || process.platform !== 'darwin') throw fail(403, 'This action is available only on the host Mac.');
      await trustMac(route.endsWith('/trust'));
      return json({ ok: true });
    }
    if (post && route === '/api/stop') {
      if (!onPC) throw fail(403, 'This action is available only on the host computer.');
      res.once('finish', () => { close(); });
      return json({ ok: true });
    }
    if (get && route === '/api/state') {
      return json({ onPC, device, networkMessage, invitation: onPC && lanUrl ? { code, url: lanUrl, qr } : null,
        ...(onPC ? { computers: peers.list(), discovery: allowed() ? (discoveryUnavailable ? 'unavailable' : 'active') : 'paused' } : {}),
        uploads: [...uploads.values()].filter(item => item.device !== device).map(({ name, size, writer }) =>
          ({ name, size, loaded: writer.bytesWritten })),
        files: [...files.values()].sort((a, b) => b.date.localeCompare(a.date))
          .map(file => ({ ...file, downloaded: session.delivered.has(file.id) })) });
    }
    if (post && route.startsWith('/api/remove/')) {
      const id = route.slice('/api/remove/'.length);
      if (!uuid.test(id)) throw fail(400, 'Invalid file ID.');
      const file = files.get(id);
      if (!file) return json({ removed: id });
      if (!onPC && !session.delivered.has(id)) throw fail(403, 'Download this file before removing it.');
      if (removing.has(id) || [...activeDownloads].some(ids => ids.has(id)))
        throw fail(409, 'This file is in use. Try again when the transfer finishes.');
      const folder = path.join(directory, file.id);
      const content = path.join(folder, 'contenu');
      removing.add(id);
      try {
        await fs.rm(path.join(content, file.name), { force: true });
        files.delete(id);
        for (const other of sessions.values()) other.delivered.delete(id);
        await fs.rm(path.join(folder, 'info.json'), { force: true });
        for (const dir of [content, folder]) {
          try { await fs.rmdir(dir); }
          catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
        }
        return json({ removed: id });
      } finally { removing.delete(id); }
    }
    if (post && route === '/api/files') {
      const size = Number(req.headers['content-length']);
      if (!Number.isSafeInteger(size) || size < 0) throw fail(411, 'The file size is required.');
      const name = safeFilename(req.headers['x-voisin-name']);
      const id = randomUUID();
      const exchange = req.headers['x-voisin-exchange'] || id;
      if (!uuid.test(exchange)) throw fail(400, 'Invalid exchange ID.');
      const temp = path.join(directory, '.part-' + id);
      const content = path.join(temp, 'contenu');
      await fs.mkdir(content, { recursive: true });
      try {
        const target = path.join(content, name);
        const writer = createWriteStream(target, { flags: 'wx' });
        uploads.set(id, { device, name, size, writer });
        await pipeline(req, writer);
        if ((await fs.stat(target)).size !== size) throw fail(400, 'Incomplete transfer.');
        const meta = { id, name, size, exchange, device, date: new Date().toISOString(), source: onPC ? 'PC' : 'Paired device' };
        await fs.writeFile(path.join(temp, 'info.json'), JSON.stringify(meta));
        await fs.rename(temp, path.join(directory, id));
        files.set(id, meta);
        return json(meta);
      } finally {
        uploads.delete(id);
        await fs.rm(temp, { recursive: true, force: true });
      }
    }
    if (get && route.startsWith('/api/download/')) {
      const job = downloads.get(route.slice(14));
      if (!job || job.owner !== token) throw fail(404, 'Download not found.');
      return json({ loaded: job.loaded, total: job.total, state: job.state });
    }
    if (get && (route.startsWith('/f/') || route.startsWith('/zip/'))) {
      const url = new URL(route, 'http://' + host);
      const [, type, key] = url.pathname.split('/');
      const jobId = url.searchParams.get('job');
      if (jobId && (!uuid.test(jobId) || downloads.has(jobId))) throw fail(400, 'Invalid download.');
      const single = type === 'f';
      const selected = single ? [files.get(key)].filter(Boolean)
        : [...files.values()].filter(f => key === 'all' || (f.exchange || f.id) === key);
      if (!selected.length) throw fail(404, single ? 'File not found.' : 'There are no files to download.');
      const ids = new Set(selected.map(file => file.id));
      if (selected.some(file => removing.has(file.id))) throw fail(409, 'A selected file is being removed.');
      activeDownloads.add(ids);
      const job = { owner: token, loaded: 0, total: 0, state: 'active' };
      if (jobId) downloads.set(jobId, job);
      try {
        let stream, name;
        if (single) {
          const file = selected[0];
          const target = path.join(directory, file.id, 'contenu', file.name);
          job.total = (await fs.stat(target)).size;
          stream = createReadStream(target);
          name = file.name;
        } else {
          ({ stream, size: job.total } = archive(selected, directory));
          name = key === 'all' ? 'Voisin-files.zip' : 'Voisin-exchange.zip';
        }
        res.setHeader('Content-Length', job.total);
        res.setHeader('Content-Type', single ? 'application/octet-stream' : 'application/zip');
        res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16)));
        const meter = new Transform({ transform(chunk, enc, done) { job.loaded += chunk.length; done(null, chunk); } });
        await pipeline(stream, meter, res);
        if (job.loaded !== job.total) throw fail(500, 'Incomplete download.');
        for (const id of ids) session.delivered.add(id);
        job.state = 'done';
      }
      catch (error) { job.state = 'error'; throw error; }
      finally {
        activeDownloads.delete(ids);
        if (jobId) setTimeout(() => downloads.delete(jobId), 120000).unref();
      }
      return;
    }
    throw fail(404, 'Unknown address.');
  }
  const servers = new Set();
  async function bind(ip) {
    const server = http.createServer({ requestTimeout: 0, headersTimeout: 15000 }, (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      handle(req, res).catch(error => {
        if (res.headersSent || res.destroyed) return res.destroy();
        const status = error.status || (error.code === 'ENOENT' ? 404 : error.code === 'ENOSPC' ? 507 : 500);
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: error.status ? error.message : status === 507 ? 'Not enough disk space.' : 'File or storage unavailable.' }));
      });
    });
    server.setTimeout(120000);
    await new Promise((resolve, reject) => server.once('error', reject).listen(port, ip, resolve));
    servers.add(server);
    port = server.address().port;
    return server;
  }
  const shutdown = server => new Promise(resolve => {
    servers.delete(server);
    server.close(resolve);
    server.closeAllConnections();
  });
  await bind('127.0.0.1');
  let listener, closing = false, change = Promise.resolve();
  function startDiscovery() {
    discoveryUnavailable = false;
    stopDiscovery = discoverPeers({ lan, allowed, beacon: () => peers.beacon(port), receive: peers.receive,
      unavailable: () => { discoveryUnavailable = true; retryDiscoveryAt = Date.now() + 10000; } });
  }
  const reconcile = () => {
    change = change.then(async () => {
      if (closing || Date.now() >= allowedUntil) {
        lanUrl = undefined;
        if (listener) {
          stopDiscovery?.(); stopDiscovery = undefined;
          peers.reset();
          await shutdown(listener); listener = undefined;
          code = newCode();
          for (const [key, session] of sessions) if (session.device !== 'pc') sessions.delete(key);
        }
      } else if (!listener) {
        listener = await bind(lan.address);
        const url = 'http://' + lan.address + ':' + port;
        qr = await QRCode.toDataURL(url + '/#' + code, { width: 200, margin: 4 });
        lanUrl = url;
        startDiscovery();
      } else if (discoveryUnavailable && Date.now() >= retryDiscoveryAt) startDiscovery();
    }).catch(() => { networkMessage = 'Network interface unavailable. Restart sharing.'; });
  };
  const stopMonitor = monitor((ips, message) => {
    if (closing) return;
    allowedUntil = lan && Array.isArray(ips) && ips.includes(lan.address) ? Date.now() + 6500 : 0;
    networkMessage = message;
    reconcile();
  });
  const watchdog = setInterval(() => {
    if (listener && Date.now() >= allowedUntil) {
      reconcile();
    }
  }, 400);
  const close = async () => {
    closing = true;
    allowedUntil = 0;
    stopMonitor();
    clearInterval(watchdog);
    await change;
    stopDiscovery?.(); peers.reset(); await peers.settled();
    await Promise.all([...servers].map(shutdown));
  };
  await change;
  return { pcUrl: 'http://127.0.0.1:' + port, get lanUrl() { return lanUrl; }, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const open = process.argv.includes('--open');
  const browse = url => spawn('explorer.exe', [url], { stdio: 'ignore' }).unref();
  start().then(app => {
    console.log('Voisin is running at ' + app.pcUrl);
    if (open) browse(app.pcUrl);
  }).catch(async error => {
    if (open && error.code === 'EADDRINUSE') {
      const url = 'http://127.0.0.1:' + (process.env.VOISIN_PORT || 47831);
      const response = await fetch(url, { signal: AbortSignal.timeout(1500) }).catch(() => null);
      if (response?.ok && (await response.text()).includes('<title>Voisin · Local file sharing</title>')) {
        browse(url);
        return;
      }
    }
    console.error(error.message);
    process.exitCode = 1;
  });
}
