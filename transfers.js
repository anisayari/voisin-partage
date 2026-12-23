import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { grant } from './audience.js';

const chunkLimit = 2 * 1024 * 1024;
const ttl = 20 * 60_000;
const digest = /^[0-9a-f]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const error = (status, message) => Object.assign(new Error(message), { status });
const bad = () => error(400, 'Invalid transfer details.');
const conflict = () => error(409, 'The transfer has changed. Select the file again.');
const invalid = () => error(422, 'Verification failed. The file has not been shared.');

export async function assertFolder(folder) {
  const stat = await fs.lstat(folder);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(folder) !== path.resolve(folder)) {
    throw error(409, 'Storage path unavailable.');
  }
}

// Only server-generated IDs and names validated by the HTTP handler reach disk.
export async function storedPath(directory, file) {
  if (!uuid.test(file.id) || path.basename(file.name) !== file.name) throw bad();
  const root = path.join(directory, file.id);
  const content = path.join(root, 'contenu');
  await assertFolder(root);
  await assertFolder(content);
  const target = path.join(content, file.name);
  const stat = await fs.lstat(target);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== file.size) throw invalid();
  return target;
}

function number(value) {
  if (!/^(?:0|[1-9]\d*)$/.test(value ?? '') || !Number.isSafeInteger(Number(value))) throw bad();
  return Number(value);
}

async function verifiedFile(target, size, expected) {
  const check = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(target)) {
    bytes += chunk.length;
    if (bytes > size) throw invalid();
    check.update(chunk);
  }
  if (bytes !== size || check.digest('hex') !== expected) throw invalid();
}

export async function beginUpload(temp, { id, name, size }) {
  await fs.mkdir(temp, { mode: 0o700 });
  await fs.mkdir(path.join(temp, 'contenu'), { mode: 0o700 });
  // Record ownership before writing, even if the host changes the setting mid-upload.
  await fs.writeFile(path.join(temp, 'pending.json'), JSON.stringify({ id, name, size }), { mode: 0o600, flag: 'wx' });
}

export async function commitUpload(directory, temp, meta) {
  await fs.writeFile(path.join(temp, 'info.json'), JSON.stringify(meta), { mode: 0o600, flag: 'wx' });
  await fs.unlink(path.join(temp, 'pending.json'));
  await fs.rename(temp, path.join(directory, meta.id));
}

export async function discardUpload(temp, target) {
  await assertFolder(temp);
  await assertFolder(path.dirname(target));
  const owned = [target, path.join(temp, 'info.json'), path.join(temp, 'pending.json')];
  for (const f of owned) {
    await fs.unlink(f).catch(e => { if (e.code !== 'ENOENT') throw e; });
  }
  await fs.rmdir(path.dirname(target));
  await fs.rmdir(temp);
}

async function writeBlock(entry, offset, data, final) {
  if (!entry.owned) {
    await beginUpload(entry.temp, entry);
    entry.owned = true;
  }
  await assertFolder(entry.temp);
  await assertFolder(path.dirname(entry.target));
  if (offset > 0) {
    const previous = await fs.lstat(entry.target);
    if (!previous.isFile() || previous.nlink !== 1 || previous.size !== offset) throw invalid();
  }
  const file = await fs.open(entry.target, offset === 0 ? 'wx' : 'r+', 0o600);
  try {
    let written = 0;
    while (written < data.length) {
      const part = await file.write(data, written, data.length - written, offset + written);
      if (!part.bytesWritten) throw invalid();
      written += part.bytesWritten;
    }
    if (final) await file.sync();
  } finally { await file.close(); }
}

export function createTransfers({ directory, files, safeFilename, now = Date.now }) {
  const entries = new Map();
  let active = 0;

  // Keep the last acknowledged offset visible between HTTP blocks. A paused
  // transfer stops showing as active long before its resume window expires.
  function receiving() {
    const result = [];
    for (const entry of entries.values()) {
      if (entry.done || entry.revoked || (!entry.busy && now() - entry.updated >= 15_000)) continue;
      const { name, size, device, recipient, offset } = entry;
      result.push({ name, size, device, recipient, loaded: offset });
    }
    return result;
  }

  function revoke(token, sessionId) {
    for (const entry of entries.values()) {
      if (entry.token === token || entry.recipient === sessionId) entry.revoked = true;
    }
  }

  async function discard(entry) {
    if (entry.done || !entry.owned) return;
    await discardUpload(entry.temp, entry.target);
    entry.owned = false;
  }

  async function sweep(all = false) {
    for (const [key, entry] of entries) {
      if (entry.busy || (!all && (!entry.revoked || entry.cancelled) && now() - entry.updated < ttl)) continue;
      entries.delete(key);
      await discard(entry).catch(() => undefined);
    }
  }

  // Only entries committed to the full file's digest have enough information
  // to resume after a reload. Do not list transfer keys, digests or unfinished
  // transfers belonging to other sessions (including other host tabs).
  function pending(token) {
    const result = [];
    for (const entry of entries.values()) {
      if (entry.token !== token || entry.busy || entry.done || entry.revoked ||
          !entry.expected || entry.offset === 0 || !entry.owned) continue;
      const remaining = ttl - (now() - entry.updated);
      if (remaining <= 0) continue;
      const { id, name, size, offset, recipient } = entry;
      result.push({ id, name, size, offset, recipient, minutes: entry.minutes, secondsLeft: Math.ceil(remaining / 1000) });
    }
    return result;
  }

  async function manage(headers, token, cancel) {
    const id = headers['x-voisin-partial'];
    if (!uuid.test(id ?? '')) throw bad();
    const entry = [...entries.values()].find(item => item.id === id && item.token === token);
    if (!entry || !entry.expected || entry.done || entry.revoked) throw error(404, 'No unfinished transfer found.');
    if (entry.busy) throw error(423, 'A block is in progress. Try again once it has finished.');
    if (now() - entry.updated >= ttl) throw error(410, 'This transfer expired. Start a new upload.');
    if (number(headers['x-voisin-offset']) !== entry.offset || headers['x-voisin-recipient'] !== entry.recipient) throw conflict();

    if (cancel) {
      // The completed object is never a cancellation target. Keep a bounded
      // receipt so an outstanding retry of block zero cannot start it again.
      entry.busy = entry.revoked = true;
      try {
        await discard(entry);
        entry.cancelled = true;
        entry.done = true;
        entry.hash = entry.key = null;
        return { cancelled: true, id };
      } finally {
        entry.busy = false;
        trimReceipts();
      }
    }
    if (number(headers['x-voisin-total']) !== entry.size || headers['x-voisin-sha256'] !== entry.expected) {
      throw error(422, 'This file does not match the original. Choose the exact same file.');
    }
    const { name, size, offset, recipient, exchange, key } = entry;
    return { id, name, size, offset, recipient, minutes: entry.minutes, exchange, key };
  }

  function trimReceipts() {
    if (entries.size <= 512) return;
    for (const [key, entry] of entries) {
      if (entry.done && !entry.busy) entries.delete(key);
      if (entries.size <= 512) return;
    }
  }

  async function transfer(req, token, device, onPC, isAuthorized, recipient) {
    const headers = req.headers;
    const minutes = headers['x-voisin-minutes'];
    const key = headers['x-voisin-transfer'];
    if (!digest.test(key ?? '')) throw bad();
    const owner = createHash('sha256').update(token).update(key).digest('hex');
    const size = number(headers['x-voisin-total']);
    const offset = number(headers['x-voisin-offset']);
    const length = number(headers['content-length']);
    const name = safeFilename(headers['x-voisin-name']);
    const exchange = headers['x-voisin-exchange'];
    const expected = headers['x-voisin-chunk-sha256'];
    const totalDigest = headers['x-voisin-file-sha256'];
    const committed = headers['x-voisin-expected-sha256'];
    if (committed !== undefined && !digest.test(committed)) throw bad();
    const final = offset + length === size;
    if (length > chunkLimit || offset > size || length > size - offset ||
        (!length && size !== 0) || !uuid.test(exchange ?? '') || !digest.test(expected ?? '') ||
        (final && !digest.test(totalDigest ?? '')) || (!final && totalDigest !== undefined)) throw bad();
    if (final && committed !== undefined && totalDigest !== committed) throw conflict();
    if (active >= 8) throw error(429, 'Too many simultaneous transfers.');
    let entry = entries.get(owner);
    if (entry?.revoked) throw error(410, 'This transfer is no longer active.');
    if (entry?.busy) throw error(423, 'Previous block still pending.');
    if (entry && now() - entry.updated >= ttl) {
      entries.delete(owner);
      await discard(entry).catch(() => undefined);
      throw error(410, 'The partial file expired. Select it again to restart.');
    }
    if (entry && (entry.minutes !== minutes || entry.recipient !== recipient || entry.exchange !== exchange || entry.name !== name ||
        entry.size !== size || entry.expected !== committed)) throw conflict();
    if (!entry) {
      if (offset !== 0) throw error(410, 'This transfer expired. Select the file again.');
      const open = [...entries.values()].filter(item => !item.done && !item.revoked);
      if (open.length >= 24 || open.filter(item => item.token === token).length >= 3) {
        throw error(429, 'Too many unfinished transfers. Resume one or wait 20 minutes.');
      }
      const id = randomUUID();
      const temp = path.join(directory, '.part-' + id);
      entry = { id, temp, target: path.join(temp, 'contenu', name), name, exchange, size,
        device, recipient, minutes, token, expected: committed, key: committed ? key : undefined,
        offset: 0, hash: createHash('sha256'), owned: false };
      entries.set(owner, entry);
    }
    const replay = entry.last && entry.last.offset === offset && entry.last.length === length &&
      entry.last.digest === expected && entry.last.fileDigest === totalDigest;
    if (!replay && (entry.done || offset !== entry.offset)) throw conflict();
    entry.busy = true;
    active++;
    let writing = false;
    try {
      // Read at most one bounded block. Incomplete requests never advance the cursor.
      const hash = createHash('sha256');
      let received = 0;
      const data = Buffer.allocUnsafe(length);
      for await (const chunk of req) {
        if (received + chunk.length > length) throw bad();
        chunk.copy(data, received);
        hash.update(chunk);
        received += chunk.length;
      }
      if (received !== length || hash.digest('hex') !== expected) throw invalid();
      if (!isAuthorized()) throw error(401, 'Pair this device again.');
      if (replay) {
        if (entry.done && !files.has(entry.id)) throw error(410, 'The shared file was removed.');
        return entry.result;
      }
      const disk = await fs.statfs(directory, { bigint: true });
      if (disk.bavail * disk.bsize < BigInt(length) + 32n * 1024n * 1024n) {
        throw error(507, 'Not enough disk space.');
      }
      const { id } = entry;
      writing = true;
      await writeBlock(entry, offset, data, final);
      entry.hash.update(data);
      entry.offset += length;
      entry.last = { offset, length, digest: expected, fileDigest: totalDigest };
      entry.result = { offset: entry.offset, done: false, ...(committed && { id }) };
      if (!final) return entry.result;

      // Bind the receipt to both the sender's digest and the file actually on disk.
      if (entry.hash.digest('hex') !== totalDigest) throw invalid();
      await verifiedFile(entry.target, size, totalDigest);
      if (!isAuthorized()) throw error(401, 'Pair this device again.');
      const meta = { id, name, exchange, size, device, ...grant(recipient, minutes, now()), sha256: totalDigest,
        date: new Date().toISOString(), source: onPC ? 'PC' : 'Paired device' };
      await commitUpload(directory, entry.temp, meta);
      files.set(id, meta);
      entry.done = true;
      entry.hash = entry.key = null;
      entry.result = { offset: size, id, done: true, sha256: totalDigest };
      trimReceipts();
      return entry.result;
    } catch (cause) {
      // Preserve verified blocks after a network interruption, never a partial write.
      if (!entry.done && (!entry.offset || writing)) {
        entries.delete(owner);
        await discard(entry).catch(() => undefined);
      }
      throw cause;
    } finally {
      entry.busy = false;
      entry.updated = now();
      active--;
    }
  }
  return { transfer, sweep, receiving, revoke, pending, manage };
}
