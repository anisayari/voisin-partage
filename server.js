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

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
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
    if (!selected) throw new Error('VOISIN_IP doit désigner une adresse IPv4 privée de ce PC.');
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
  catch { throw fail(400, 'Nom de fichier illisible.'); }
  name = name.normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').replace(/[. ]+$/g, '');
  if (!name || name === '.') throw fail(400, 'Nom de fichier manquant.');
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) name = '_' + name;
  while (Buffer.byteLength(name) > 240) name = Array.from(name).slice(0, -1).join('');
  return name;
}

export async function start({ port = Number(process.env.VOISIN_PORT || 47831),
  directory = process.env.VOISIN_DIR || path.join(os.homedir(), 'Downloads', 'Voisin'),
  address = process.env.VOISIN_IP } = {}) {
  const lan = await localInterface(address);
  const code = String(randomInt(100000000)).padStart(8, '0');
  const sessions = new Map();
  const failures = new Map();
  const files = new Map();
  await fs.mkdir(directory, { recursive: true });
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
    try {
      const meta = JSON.parse(await fs.readFile(path.join(directory, entry.name, 'info.json'), 'utf8'));
      if (meta.id === entry.name && safeFilename(encodeURIComponent(meta.name)) === meta.name &&
          (await fs.lstat(path.join(directory, entry.name, 'contenu', meta.name))).isFile()) files.set(meta.id, meta);
    } catch { /* Un dépôt incomplet ou déplacé reste hors du catalogue. */ }
  }
  let lanUrl;
  let qr;
  async function handle(req, res) {
    const onPC = req.socket.localAddress === '127.0.0.1';
    const host = req.socket.localAddress + ':' + req.socket.localPort;
    if (req.headers.host !== host || (!onPC && (ipNumber(req.socket.remoteAddress) & ipNumber(lan.netmask))
        !== (ipNumber(lan.address) & ipNumber(lan.netmask)))) throw fail(403, 'Adresse refusée.');
    const route = req.url;
    const post = req.method === 'POST';
    const get = req.method === 'GET';
    if (post && (req.headers['x-voisin'] !== '1' ||
        (req.headers.origin && req.headers.origin !== 'http://' + host))) throw fail(403, 'Origine refusée.');
    function json(body) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(body));
    }
    if (get && assets.has(route)) {
      const [name, type] = assets.get(route);
      res.setHeader('Content-Type', type);
      return res.end(await fs.readFile(new URL('./public/' + name, import.meta.url)));
    }
    if (post && route === '/api/pair') {
      if (!onPC) {
        const peer = req.socket.remoteAddress;
        const now = Date.now();
        const recent = (failures.get(peer) || []).filter(t => now - t < 60000);
        if (recent.length >= 8) throw fail(429, 'Patiente une minute avant de réessayer.');
        if (req.headers['x-voisin-code'] !== code) {
          failures.set(peer, [...recent, now]);
          throw fail(401, 'Code incorrect. Vérifie le code affiché sur le PC.');
        }
        failures.delete(peer);
      }
      const token = randomBytes(32).toString('hex');
      for (const [key, expires] of sessions) if (expires <= Date.now()) sessions.delete(key);
      sessions.set(token, Date.now() + 86400000);
      res.setHeader('Set-Cookie', 'voisin=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400');
      return json({ ok: true });
    }
    const token = /(?:^|;\s*)voisin=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
    if (!(sessions.get(token) > Date.now())) throw fail(401, 'Associe cet appareil au PC.');
    if (post && route === '/api/stop') {
      if (!onPC) throw fail(403, 'Commande réservée au PC.');
      res.once('finish', () => { for (const server of servers) server.close(); });
      return json({ ok: true });
    }
    if (get && route === '/api/state') {
      return json({ onPC, invitation: onPC ? { code, url: lanUrl, qr } : null,
        files: [...files.values()].sort((a, b) => b.date.localeCompare(a.date)) });
    }
    if (post && route === '/api/files') {
      const size = Number(req.headers['content-length']);
      if (!Number.isSafeInteger(size) || size < 0) throw fail(411, 'Taille du fichier requise.');
      const name = safeFilename(req.headers['x-voisin-name']);
      const id = randomUUID();
      const temp = path.join(directory, '.part-' + id);
      const content = path.join(temp, 'contenu');
      await fs.mkdir(content, { recursive: true });
      try {
        const target = path.join(content, name);
        await pipeline(req, createWriteStream(target, { flags: 'wx' }));
        if ((await fs.stat(target)).size !== size) throw fail(400, 'Transfert incomplet.');
        const meta = { id, name, size, date: new Date().toISOString(), source: onPC ? 'PC' : 'Appareil associé' };
        await fs.writeFile(path.join(temp, 'info.json'), JSON.stringify(meta));
        await fs.rename(temp, path.join(directory, id));
        files.set(id, meta);
        return json(meta);
      } finally {
        await fs.rm(temp, { recursive: true, force: true });
      }
    }
    if (get && route.startsWith('/f/')) {
      const file = files.get(route.slice(3));
      if (!file) throw fail(404, 'Fichier introuvable.');
      const target = path.join(directory, file.id, 'contenu', file.name);
      const stat = await fs.stat(target);
      res.setHeader('Content-Length', stat.size);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(file.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16)));
      return pipeline(createReadStream(target), res);
    }
    throw fail(404, 'Adresse inconnue.');
  }
  const servers = [];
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
        res.end(JSON.stringify({ error: error.status ? error.message : status === 507 ? 'Espace disque insuffisant.' : 'Fichier ou stockage indisponible.' }));
      });
    });
    server.setTimeout(120000);
    await new Promise((resolve, reject) => server.once('error', reject).listen(port, ip, resolve));
    servers.push(server);
    port = server.address().port;
  }
  const close = () => Promise.all(servers.map(server => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  })));
  await bind('127.0.0.1');
  try {
    if (lan) {
      lanUrl = 'http://' + lan.address + ':' + port;
      qr = await QRCode.toDataURL(lanUrl + '/#' + code, { width: 200, margin: 4 });
      await bind(lan.address);
    }
  } catch (error) { await close(); throw error; }
  return { pcUrl: 'http://127.0.0.1:' + port, lanUrl, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const open = process.argv.includes('--open');
  const browse = url => spawn('explorer.exe', [url], { stdio: 'ignore' }).unref();
  start().then(app => {
    console.log('Voisin est ouvert sur ' + app.pcUrl);
    if (open) browse(app.pcUrl);
  }).catch(async error => {
    if (open && error.code === 'EADDRINUSE') {
      const url = 'http://127.0.0.1:' + (process.env.VOISIN_PORT || 47831);
      const response = await fetch(url, { signal: AbortSignal.timeout(1500) }).catch(() => null);
      if (response?.ok && (await response.text()).includes('<title>Voisin · Partage local</title>')) {
        browse(url);
        return;
      }
    }
    console.error(error.message);
    process.exitCode = 1;
  });
}
