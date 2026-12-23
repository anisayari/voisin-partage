import http from 'node:http';
import https from 'node:https';
import { browserCookies, lanTransport, tlsEnvironment } from './transport.js';
import dgram from 'node:dgram';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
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
import { assertFolder, beginUpload, commitUpload, createTransfers, discardUpload, storedPath } from './transfers.js';
import { clearOnExitFor, loadOrClear, setClearOnExit } from './storage.js';
import { grant, guestMayRead, limits, timedGroup } from './audience.js';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/verify.js', ['verify.js', 'text/javascript; charset=utf-8']],
  ['/recovery.js', ['recovery.js', 'text/javascript; charset=utf-8']],
  ['/upload.js', ['upload.js', 'text/javascript; charset=utf-8']],
  ['/pairing.js', ['pairing.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']]
]);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hashAssets = new Set(['/hash/sha2.js', '/hash/_md.js', '/hash/_u64.js', '/hash/utils.js']);
const privateIp = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
const fail = (status, message) => Object.assign(new Error(message), { status });
const ipNumber = ip => ip.split('.').reduce((n, octet) => (n << 8) | Number(octet), 0);

function rangeFor(header, total, res) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (match && (match[1] || match[2]) && total > 0) {
    const start = match[1] ? Number(match[1]) : Math.max(0, total - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && start < total) {
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      return { start, end };
    }
  }
  res.setHeader('Content-Range', 'bytes */' + total);
  throw fail(416, 'Range not available.');
}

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

export function safeFilename(encoded) {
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
  computerName = os.hostname(), discoverPeers = discover, now = Date.now, tls = tlsEnvironment() } = {}) {
  const security = await lanTransport(tls);
  const transport = security ? 'https' : 'http';
  // At login the default route may not exist yet. Only a pinned IP needs
  // validation up front; otherwise select the interface on a trusted probe.
  let lan = address ? await selectInterface(address) : undefined;
  const addressAllowed = () => !security || (lan && security.allows(lan.address));
  const newCode = () => String(randomInt(100000000)).padStart(8, '0');
  let code = newCode();
  let expiresAt = 0, previousCode = '';
  const sessions = new Map();
  const failures = new Map();
  const files = new Map();
  const uploads = new Map();
  const downloads = new Map();
  const activeDownloads = new Set();
  const removing = new Set();
  await fs.mkdir(directory, { recursive: true });
  const uploadPath = path.resolve(directory);
  directory = await fs.realpath(directory);
  const storage = { directory, files, safeFilename, clearOnExit: await clearOnExitFor(pairingDirectory, uploadPath) };
  const transfers = createTransfers({ ...storage, now });
  let ready = false, closing = false, cleanupSkipped = 0, savingPolicy = false;
  let lanUrl;
  let qr;
  let allowedUntil = 0;
  let stopDiscovery, discoveryUnavailable = false, retryDiscoveryAt = 0;
  const allowed = () => Boolean(lanUrl) && Date.now() < allowedUntil && addressAllowed();
  function rotateCode() {
    previousCode = code;
    do { code = newCode(); } while (code === previousCode);
    expiresAt = now() + 10 * 60_000;
    qr = undefined;
  }
  async function invitation() {
    if (!allowed()) return null;
    if (now() >= expiresAt) rotateCode();
    const snapshot = code, url = lanUrl;
    const image = qr || await QRCode.toDataURL(url + '/#' + snapshot, { width: 200, margin: 4 });
    if (!allowed() || url !== lanUrl || code !== snapshot || now() >= expiresAt) return null;
    qr = image;
    return { code, url, qr, secondsLeft: Math.ceil((expiresAt - now()) / 1000) };
  }
  function checkAttempts(ip) {
    const recent = (failures.get(ip) || []).filter(t => Date.now() - t < 60000);
    if (recent.length >= 8) throw fail(429, 'Wait one minute before trying again.');
    return recent;
  }
  function checkCode(ip, matches) {
    const recent = checkAttempts(ip);
    if (now() >= expiresAt) rotateCode();
    if (!matches(code)) {
      failures.set(ip, [...recent, Date.now()]);
      if (previousCode && matches(previousCode)) throw fail(410, 'That code expired. Use the current code on the host computer.');
      throw fail(401, 'Incorrect code. Check the code on the host computer.');
    }
    failures.delete(ip);
  }
  // The display ID never authenticates a request. Only the server-issued
  // session cookie can select a recipient, never the persistent device cookie.
  function revokeSession(token) {
    const session = sessions.get(token);
    if (!session) return;
    sessions.delete(token);
    transfers.revoke(token, session.id);
    for (const { req, res } of session.requests) {
      res.destroy();
      req.destroy();
    }
  }
  function guestSessions() {
    return [...sessions].filter(([, s]) => s.device !== 'pc' && s.expires > Date.now());
  }
  const peers = await createPeers({ folder: pairingDirectory, name: computerName.slice(0, 80),
    tls: security?.client, allowed, checkAttempts, checkCode,
    revoke: key => {
      for (const [token, session] of sessions) if (session.peer === key) revokeSession(token);
      rotateCode();
    }
  });
  let networkMessage = 'Checking the network profile…';
  async function handle(req, res) {
    if (!ready || closing) throw fail(503, 'Sharing is not available yet.');
    const onPC = req.socket.localAddress === '127.0.0.1';
    const secure = req.socket.encrypted === true;
    const endpoint = req.socket.localAddress + ':' + req.socket.localPort;
    const { host, origin } = new URL((secure ? 'https://' : 'http://') + endpoint);
    const cookies = browserCookies(secure);
    if ((req.headers.host !== host && req.headers.host !== endpoint) || (!onPC && (!allowed() ||
        (ipNumber(req.socket.remoteAddress) & ipNumber(lan.netmask)) !== (ipNumber(lan.address) & ipNumber(lan.netmask)))))
      throw fail(403, 'Network sharing is paused.');
    const route = req.url;
    const post = req.method === 'POST';
    const get = req.method === 'GET';
    if (post && (req.headers['x-voisin'] !== '1' ||
        (req.headers.origin && req.headers.origin !== origin))) throw fail(403, 'Request origin denied.');
    function json(body) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(body));
    }
    if (get && hashAssets.has(route)) {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      return res.end(await fs.readFile(new URL('./node_modules/@noble/hashes/' + route.slice(6), import.meta.url)));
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
      for (const [key, session] of sessions) if (session.expires <= Date.now()) revokeSession(key);
      const saved = cookies.device(req.headers.cookie);
      const device = onPC ? 'pc' : (uuid.test(saved || '') ? saved : randomUUID());
      sessions.set(token, { id: randomUUID(), requests: new Set(), expires: Date.now() + 86400000, device, peer, delivered: new Set() });
      res.setHeader('Set-Cookie', cookies.issue(token, device));
      return json({ ok: true });
    }
    const token = cookies.session(req.headers.cookie);
    const session = sessions.get(token);
    if (!(session?.expires > Date.now())) throw fail(401, 'Pair this device with the host computer.');
    const { device } = session;
    if ((device === 'pc') !== onPC) throw fail(403, 'Use the paired address.');
    // Only the cookie authenticates. A precondition from the UI prevents a
    // pending action from being replayed after another tab changes that cookie.
    const expectedSession = req.headers['x-voisin-session'];
    const recovery = route === '/api/transfer/resume' || route === '/api/transfer/cancel';
    if (post && (expectedSession !== undefined || recovery || route === '/api/leave') && expectedSession !== session.id)
      throw fail(409, 'Session changed. Check the current pairing before continuing.');
    const live = { req, res };
    session.requests.add(live);
    res.once('close', () => session.requests.delete(live));
    const visible = item => onPC || guestMayRead(item, session.id, now());
    if (post && route === '/api/leave') {
      if (onPC) throw fail(403, 'Only a guest can leave this session.');
      // Interrupt the other streams but keep this response alive long enough to
      // clear the two browser cookies and confirm the server-side revocation.
      session.requests.delete(live);
      revokeSession(token);
      res.setHeader('Set-Cookie', cookies.clear());
      return json({ disconnected: true });
    }
    if (post && route.startsWith('/api/disconnect/')) {
      if (!onPC) throw fail(403, 'Only the host can disconnect a session.');
      const id = route.slice('/api/disconnect/'.length);
      const target = guestSessions().find(([, s]) => s.id === id);
      if (!target) throw fail(404, 'Session not found.');
      revokeSession(target[0]);
      rotateCode();
      return json({ disconnected: true });
    }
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
      res.once('finish', () => { void close().catch(reportShutdownError); });
      return json({ ok: true });
    }
    if (post && route === '/api/settings/clear-on-exit') {
      if (!onPC || device !== 'pc') throw fail(403, 'Only the host can change storage settings.');
      const value = req.headers['x-voisin-clear-on-exit'];
      if (value !== '1' && value !== '0') throw fail(400, 'Choose whether to clear shared copies on exit.');
      if (uploadPath !== directory) throw fail(409, 'Automatic cleanup requires a direct sharing folder.');
      if (savingPolicy) throw fail(409, 'Storage settings are being saved.');
      savingPolicy = true;
      try {
        await setClearOnExit(pairingDirectory, directory, value === '1');
        storage.clearOnExit = value === '1';
        return json({ clearOnExit: storage.clearOnExit });
      } finally { savingPolicy = false; }
    }
    if (get && route === '/api/tray') {
      if (!onPC) throw fail(403, 'Only the host can use the desktop menu.');
      return json({ invitation: await invitation() });
    }
    if (get && route === '/api/state') {
      return json({ onPC, transport, device, sessionId: session.id, guests: onPC ? guestSessions().map(([, s]) => s.id) : [], networkMessage, clearOnExit: storage.clearOnExit, cleanupWarning: onPC && storage.clearOnExit && cleanupSkipped > 0,
        invitation: onPC ? await invitation() : null,
        tlsExpires: onPC ? security?.expires : undefined,
        ...(onPC ? { computerName: computerName.slice(0, 80), computers: peers.list(), discovery: allowed() ? (discoveryUnavailable ? 'unavailable' : 'active') : 'paused' } : {}),
        pending: transfers.pending(token), accessLimits: true,
        uploads: [...uploads.values(), ...transfers.receiving()].filter(item => visible(item) && item.device !== device)
          .map(({ name, size, loaded, writer }) => ({ name, size, loaded: writer?.bytesWritten ?? loaded })),
        files: [...files.values()].filter(visible).sort((a, b) => b.date.localeCompare(a.date))
          .map(file => ({ ...file,
            recipient: file.recipient === timedGroup ? undefined : file.recipient,
            expired: file.readUntil === undefined ? undefined : file.readUntil <= now(),
            downloaded: session.delivered.has(file.id) })) });
    }
    if (post && recovery) {
      return json(await transfers.manage(req.headers, token, route === '/api/transfer/cancel'));
    }
    const recipient = req.headers['x-voisin-recipient'];
    const minutes = req.headers['x-voisin-minutes'];
    if (post && minutes !== undefined && !limits.includes(minutes))
      throw fail(400, 'Choose a supported access limit.');
    const validRecipient = () => recipient === undefined || (uuid.test(recipient) &&
      (onPC ? guestSessions().some(([, guest]) => guest.id === recipient) : recipient === session.id));
    const isAuthorized = () => !closing && sessions.get(token) === session && session.expires > Date.now() && (onPC || allowed());
    if (post && (route === '/api/transfer' || route === '/api/files') && !validRecipient())
      throw fail(403, 'That recipient is unavailable. Select a current session.');
    if (post && route === '/api/transfer') {
      return json(await transfers.transfer(req, token, device, onPC, () => isAuthorized() && validRecipient(), recipient));
    }
    if (post && route.startsWith('/api/remove/')) {
      const id = route.slice('/api/remove/'.length);
      if (!uuid.test(id)) throw fail(400, 'Invalid file ID.');
      const file = files.get(id);
      if (!file || !visible(file)) return json({ removed: id });
      if (!onPC && !session.delivered.has(id)) throw fail(403, 'Download this file before removing it.');
      if (removing.has(id) || [...activeDownloads].some(ids => ids.has(id)))
        throw fail(409, 'This file is in use. Try again when the transfer finishes.');
      const folder = path.join(directory, file.id);
      const content = path.join(folder, 'contenu');
      removing.add(id);
      try {
        await assertFolder(folder);
        await assertFolder(content);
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
      await beginUpload(temp, { id, name, size });
      try {
        const target = path.join(content, name);
        const writer = createWriteStream(target, { flags: 'wx', mode: 0o600 });
        uploads.set(id, { device, recipient, name, size, writer });
        const hash = createHash('sha256');
        const meter = new Transform({ transform(chunk, enc, done) { hash.update(chunk); done(null, chunk); } });
        await pipeline(req, meter, writer);
        if ((await fs.stat(target)).size !== size) throw fail(400, 'Incomplete transfer.');
        if (!isAuthorized() || !validRecipient()) throw fail(401, 'Pair this device again.');
        const sha256 = hash.digest('hex');
        if (req.headers['x-voisin-sha256'] !== undefined && req.headers['x-voisin-sha256'] !== sha256)
          throw fail(422, 'Verification failed.');
        const meta = { id, name, size, sha256, exchange, device, ...grant(recipient, minutes, now()), date: new Date().toISOString(), source: onPC ? 'PC' : 'Paired device' };
        await commitUpload(directory, temp, meta);
        files.set(id, meta);
        return json(meta);
      } finally {
        uploads.delete(id);
        if (!files.has(id)) await discardUpload(temp, path.join(content, name));
      }
    }
    if (get && route.startsWith('/api/download/')) {
      const job = downloads.get(route.slice(14));
      if (!job || job.owner !== token) throw fail(404, 'Download not found.');
      return json({ loaded: job.loaded, total: job.total, state: job.state });
    }
    if (get && (route.startsWith('/f/') || route.startsWith('/zip/'))) {
      const url = new URL(route, origin);
      const [, type, key] = url.pathname.split('/');
      const jobId = url.searchParams.get('job');
      const single = type === 'f';
      const previous = downloads.get(jobId);
      const retry = previous && single && req.headers.range && previous.owner === token &&
        previous.key === key && ['partial', 'error'].includes(previous.state);
      if (jobId && (!uuid.test(jobId) || (previous && !retry))) throw fail(400, 'Invalid download.');
      const selected = single ? [files.get(key)].filter(file => file && visible(file))
        : [...files.values()].filter(f => visible(f) && (key === 'all' || (f.exchange || f.id) === key));
      if (!selected.length) throw fail(404, single ? 'File not found.' : 'There are no files to download.');
      const ids = new Set(selected.map(file => file.id));
      if (selected.some(file => removing.has(file.id))) throw fail(409, 'A selected file is being removed.');
      activeDownloads.add(ids);
      const job = { owner: token, key, loaded: 0, total: 0, state: 'active' };
      if (jobId) downloads.set(jobId, job);
      try {
        let stream, name;
        let hash, partial = false;
        if (single) {
          const file = selected[0];
          const target = await storedPath(directory, file);
          job.total = file.size;
          const etag = file.sha256 && '"' + file.sha256 + '"';
          res.setHeader('Accept-Ranges', 'bytes');
          if (etag) res.setHeader('ETag', etag);
          const range = req.headers.range && (!req.headers['if-range'] || req.headers['if-range'] === etag)
            ? rangeFor(req.headers.range, file.size, res) : undefined;
          if (range) {
            job.total = range.end - range.start + 1;
            partial = job.total !== file.size;
          }
          if (file.sha256) {
            const value = 'sha-256=:' + Buffer.from(file.sha256, 'hex').toString('base64') + ':';
            res.setHeader('Repr-Digest', value);
            if (!partial) {
              res.setHeader('Content-Digest', value);
              hash = createHash('sha256');
            }
          }
          stream = createReadStream(target, range);
          name = file.name;
        } else {
          for (const file of selected) await storedPath(directory, file);
          ({ stream, size: job.total } = archive(selected, directory));
          name = key === 'all' ? 'Voisin-files.zip' : 'Voisin-exchange.zip';
        }
        if (!isAuthorized() || res.destroyed) {
          stream.destroy();
          throw fail(401, 'Pair this device again.');
        }
        res.setHeader('Content-Length', job.total);
        res.setHeader('Content-Type', single ? 'application/octet-stream' : 'application/zip');
        res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16)));
        const meter = new Transform({
          transform(chunk, enc, done) {
            if (!isAuthorized()) return done(fail(401, 'Pair this device again.'));
            hash?.update(chunk); job.loaded += chunk.length; done(null, chunk);
          },
          flush(done) {
            done(hash && hash.digest('hex') !== selected[0].sha256 ? fail(422, 'File integrity check failed.') : null);
          }
        });
        await pipeline(stream, meter, res);
        if (!isAuthorized()) throw fail(401, 'Pair this device again.');
        if (job.loaded !== job.total) throw fail(500, 'Incomplete download.');
        if (partial) {
          job.state = 'partial';
          return;
        }
        for (const id of ids) session.delivered.add(id);
        job.state = 'done';
      }
      catch (error) { job.state = 'error'; throw error; }
      finally {
        activeDownloads.delete(ids);
        if (jobId) setTimeout(() => { if (downloads.get(jobId) === job) downloads.delete(jobId); }, 120000).unref();
      }
      return;
    }
    throw fail(404, 'Unknown address.');
  }
  const servers = new Set();
  const inFlight = new Set();
  async function bind(ip) {
    // The local tray and web controls remain bound to loopback. All remote
    // sessions, QR links, transfers and peer messages use the same LAN mode.
    const options = { requestTimeout: 0, headersTimeout: 15000 };
    const handler = (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      const request = handle(req, res).catch(error => {
        if (res.headersSent || res.destroyed) return res.destroy();
        const status = error.status || (error.code === 'ENOENT' ? 404 : error.code === 'ENOSPC' ? 507 : 500);
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: error.status ? error.message : status === 507 ? 'Not enough disk space.' : 'File or storage unavailable.' }));
      });
      inFlight.add(request);
      request.finally(() => inFlight.delete(request));
    };
    const server = security && ip !== '127.0.0.1'
      ? https.createServer({ ...options, ...security.server, handshakeTimeout: 15000 }, handler)
      : http.createServer(options, handler);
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
  // Claim the host port first. A second launch must never clear a running session.
  const local = await bind('127.0.0.1');
  try { cleanupSkipped = await loadOrClear(storage); }
  catch (error) { await shutdown(local); throw error; }
  let listener, change = Promise.resolve();
  function startDiscovery() {
    discoveryUnavailable = false;
    stopDiscovery = discoverPeers({ lan, allowed, beacon: () => peers.beacon(port), receive: peers.receive,
      unavailable: () => { discoveryUnavailable = true; retryDiscoveryAt = Date.now() + 10000; } });
  }
  let latestProbe;
  const reconcile = probe => {
    change = change.then(async () => {
      if (listener && !allowed()) {
        lanUrl = undefined;
        stopDiscovery?.(); stopDiscovery = undefined;
        peers.reset();
        for (const [key, session] of sessions) if (session.device !== 'pc') revokeSession(key);
        await shutdown(listener); listener = undefined;
        rotateCode();
      }
      if (closing || !probe || probe !== latestProbe || !probe.ips.length) return;
      if (!listener) {
        if (!address) lan = await selectInterface();
        const current = () => !closing && probe === latestProbe && Date.now() < probe.until;
        if (!current() || !lan || !probe.ips.includes(lan.address)) return;
        if (!addressAllowed()) {
          networkMessage = 'The TLS certificate is expired or does not cover this address. Check the host and restart Voisin.';
          return;
        }
        listener = await bind(lan.address);
        if (!current() || !addressAllowed()) {
          await shutdown(listener); listener = undefined;
          return;
        }
        rotateCode();
        allowedUntil = probe.until;
        lanUrl = transport + '://' + lan.address + ':' + port;
        startDiscovery();
      } else if (discoveryUnavailable && Date.now() >= retryDiscoveryAt) startDiscovery();
    }).catch(() => { networkMessage = 'Network interface unavailable. Retrying…'; });
  };
  const stopMonitor = monitor((ips, message) => {
    if (closing) return;
    latestProbe = { ips: Array.isArray(ips) ? ips : [], until: Date.now() + 6500 };
    // A public or stale probe must revoke the old sessions even if a private
    // report arrives before the queued shutdown has had a chance to run.
    allowedUntil = allowed() && latestProbe.ips.includes(lan.address) ? latestProbe.until : 0;
    networkMessage = message;
    reconcile(latestProbe);
  });
  const watchdog = setInterval(() => {
    for (const [key, session] of sessions) if (session.expires <= Date.now()) revokeSession(key);
    if (listener && !allowed()) {
      reconcile();
    }
  }, 400);
  const cleanup = setInterval(() => { void transfers.sweep(); }, 60_000);
  cleanup.unref();
  let stopped;
  const close = () => stopped ??= stop();
  async function stop() {
    closing = true;
    for (const key of sessions.keys()) revokeSession(key);
    allowedUntil = 0;
    stopMonitor();
    clearInterval(watchdog);
    clearInterval(cleanup);
    await change;
    stopDiscovery?.(); peers.reset(); await peers.settled();
    await Promise.all([...servers].map(shutdown));
    // Socket closure can precede the last asynchronous disk write.
    await Promise.allSettled([...inFlight]);
    await transfers.sweep(true);
    if (storage.clearOnExit && await loadOrClear({ ...storage, closing: true })) {
      console.warn('Some shared copies could not be cleared. Voisin will retry at startup.');
    }
  }
  await change;
  ready = true;
  return { pcUrl: 'http://127.0.0.1:' + port, get lanUrl() { return lanUrl; }, close };
}

function reportShutdownError() {
  console.error('Voisin could not finish closing the sharing folder.');
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const open = process.argv.includes('--open');
  const browse = url => spawn('explorer.exe', [url], { stdio: 'ignore' }).unref();
  start().then(app => {
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => { void app.close().catch(reportShutdownError); });
    }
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
