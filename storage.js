import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { assertFolder, storedPath } from './transfers.js';
import { validWindow } from './audience.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function record(filename) {
  const stat = await fs.lstat(filename);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16384) throw new Error('Invalid storage record.');
  return JSON.parse(await fs.readFile(filename, 'utf8'));
}

async function policyFor(pairingDirectory) {
  try { return await record(path.join(pairingDirectory, 'storage.json')); }
  catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

async function checkFolder(pairingDirectory, target) {
  if (target === path.parse(target).root || target === path.resolve(pairingDirectory)) {
    throw new Error('Invalid sharing folder for automatic cleanup.');
  }
  await assertFolder(target);
}

// A local preference applies only to the exact upload folder it was enabled for.
// In particular, changing VOISIN_DIR must never opt another folder into deletion.
export async function clearOnExitFor(pairingDirectory, directory) {
  const policy = await policyFor(pairingDirectory);
  if (policy?.clearOnExitFor !== path.resolve(directory)) return false;
  await checkFolder(pairingDirectory, policy.clearOnExitFor);
  return true;
}

export async function setClearOnExit(pairingDirectory, directory, enabled) {
  const policy = await policyFor(pairingDirectory);
  if (enabled) {
    await checkFolder(pairingDirectory, directory);
    policy.clearOnExitFor = directory;
  } else {
    if (policy.clearOnExitFor !== directory) return;
    delete policy.clearOnExitFor;
  }
  const filename = path.join(pairingDirectory, 'storage.json');
  const temp = filename + '.' + randomUUID() + '.tmp';
  await fs.writeFile(temp, JSON.stringify(policy), { flag: 'wx', mode: 0o600 });
  try { await fs.rename(temp, filename); }
  catch (error) { await fs.unlink(temp).catch(() => {}); throw error; }
}

function checkName(meta, id, safeFilename) {
  if (meta?.id !== id || typeof meta.name !== 'string' || path.basename(meta.name) !== meta.name ||
      safeFilename(encodeURIComponent(meta.name)) !== meta.name ||
      !Number.isSafeInteger(meta.size) || meta.size < 0) throw new Error('Invalid upload record.');
}

async function nonRecursiveRemoval(folder, target, metadata) {
  // Leave anything else in the folder alone, even if it appeared during the transfer.
  const content = path.join(folder, 'contenu');
  await assertFolder(folder);
  await assertFolder(content);
  if (target) await fs.unlink(target);
  for (const file of metadata) await fs.unlink(file);
  for (const dir of [content, folder]) {
    try { await fs.rmdir(dir); }
    catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
  }
}

async function cleanPartial(folder, id, safeFilename) {
  // Never infer ownership of an interrupted upload just from its directory name.
  const marker = path.join(folder, 'pending.json');
  const info = path.join(folder, 'info.json');
  const names = await fs.readdir(folder);
  const receipts = [marker, info].filter(p => names.includes(path.basename(p)));
  if (!receipts.length) return;
  const meta = await record(receipts[0]);
  checkName(meta, id, safeFilename);
  if (receipts.length === 2) {
    const other = await record(info);
    checkName(other, id, safeFilename);
    if (meta.name !== other.name || meta.size !== other.size) throw new Error('Inconsistent upload records.');
  }
  const content = path.join(folder, 'contenu');
  await assertFolder(content);
  const target = path.join(content, meta.name);
  const stat = await fs.lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > meta.size)) throw new Error('Unexpected partial file.');
  await nonRecursiveRemoval(folder, stat && target, receipts);
}

// With cleanup enabled, a failed removal must never republish an old exchange.
export async function loadOrClear({ directory, safeFilename, clearOnExit, files, closing = false }) {
  await assertFolder(directory);
  let skipped = 0;
  const entries = closing ? [...files.keys()] : await fs.readdir(directory);
  for (const name of entries) {
    const partial = name.startsWith('.part-');
    if (partial && !clearOnExit) continue;
    const id = partial ? name.slice(6) : name;
    if (!uuid.test(id)) continue;
    try {
      const folder = path.join(directory, name);
      await assertFolder(folder);
      if (partial) {
        await cleanPartial(folder, id, safeFilename);
        continue;
      }
      const info = path.join(folder, 'info.json');
      const meta = await record(info);
      checkName(meta, id, safeFilename);
      if (!validWindow(meta) || typeof meta.date !== 'string' || !Number.isFinite(Date.parse(meta.date)) ||
          (meta.exchange && !uuid.test(meta.exchange)) ||
        (meta.recipient !== undefined && (typeof meta.recipient !== 'string' || !uuid.test(meta.recipient))) ||
          (meta.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(meta.sha256))) throw new Error('Invalid upload metadata.');
      const target = await storedPath(directory, meta);
      if (!clearOnExit) {
        files.set(id, meta);
        continue;
      }
      if (closing) {
        const original = files.get(id);
        if (original.name !== meta.name || original.size !== meta.size || original.sha256 !== meta.sha256) {
          throw new Error('Changed upload metadata.');
        }
      }
      await nonRecursiveRemoval(folder, target, [info]);
      files.delete(id);
    } catch { skipped++; } // Preserve incomplete, moved, locked or linked files.
  }
  return skipped;
}
