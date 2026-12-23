// The same pinned implementation works on private-network HTTP origins where
// SubtleCrypto may be absent. The local comparison never needs a network call.
import { sha256 } from './hash/sha2.js';
import { bytesToHex } from './hash/utils.js';

const blockSize = 2 * 1024 * 1024;
const pause = delay => new Promise(resolve => setTimeout(resolve, delay));
const interrupted = () => Object.assign(new Error('Connection interrupted. Keep this page open to resume.'), { retry: true });
const identifier = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

async function readBlock(file, start, end, signal) {
  signal?.throwIfAborted();
  const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
  signal?.throwIfAborted();
  if (bytes.length !== end - start) throw new Error('Could not read the file.');
  return bytes;
}

export async function digestFile(file, progress = () => {}, signal) {
  signal?.throwIfAborted();
  const hash = sha256.create();
  for (let offset = 0; offset < file.size; offset += blockSize) {
    const end = Math.min(file.size, offset + blockSize);
    hash.update(await readBlock(file, offset, end, signal));
    progress(end);
    signal?.throwIfAborted();
  }
  return bytesToHex(hash.digest());
}

function deadline(signal, milliseconds) {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal && AbortSignal.any ? AbortSignal.any([signal, timeout]) : timeout;
}

export function partialHeaders(record, session) {
  const headers = {
    'X-Voisin': '1',
    'X-Voisin-Session': session,
    'X-Voisin-Partial': record.id,
    'X-Voisin-Offset': String(record.offset),
  };
  if (record.recipient) headers['X-Voisin-Recipient'] = record.recipient;
  return headers;
}

async function reselect(job, signal) {
  const { resume, file, session, recipient } = job;
  signal?.throwIfAborted();
  let response, saved;
  try {
    response = await fetch('/api/transfer/resume', {
      method:'POST', signal:deadline(signal, 15000),
      headers:{ ...partialHeaders(resume, session), 'X-Voisin-Total':String(file.size), 'X-Voisin-SHA256':job.digest },
    });
    saved = await response.json();
  } catch {
    signal?.throwIfAborted();
    throw interrupted();
  }
  signal?.throwIfAborted();
  if (!response.ok) throw new Error(saved.error || 'Could not confirm the unfinished transfer.');
  if (saved.id !== resume.id || !identifier.test(saved.id) || saved.name !== resume.name ||
      saved.size !== file.size || saved.offset !== resume.offset || saved.offset <= 0 || saved.offset >= file.size ||
      (saved.recipient || '') !== recipient || saved.minutes !== resume.minutes || !identifier.test(saved.exchange) || !/^[a-f0-9]{64}$/.test(saved.key)) {
    throw new Error('Could not confirm the original file and recipient. Nothing was sent.');
  }
  Object.assign(job, { id:saved.id, key:saved.key, exchange:saved.exchange, name:saved.name, minutes:saved.minutes, offset:saved.offset });
}

async function sendBlock(block, signal) {
  for (const delay of [0, 500, 1400, 3200]) {
    signal?.throwIfAborted();
    if (delay) await pause(delay);
    signal?.throwIfAborted();
    let response, receipt;
    try {
      response = await fetch('/api/transfer', {
        method: 'POST', headers: block.headers, body: block.bytes,
        signal: deadline(signal, block.final ? 300_000 : 100_000),
      });
      receipt = await response.json();
    } catch { signal?.throwIfAborted(); continue; }
    if ([408, 423, 502, 503, 504].includes(response.status)) continue;
    if (!response.ok) {
      const problem = new Error(receipt.error || 'Could not send this file.');
      problem.retry = [429, 507].includes(response.status);
      throw problem;
    }
    if (!identifier.test(receipt.id) || (block.id && receipt.id !== block.id) ||
        receipt.offset !== block.next || receipt.done !== block.final ||
        (block.final && receipt.sha256 !== block.headers['X-Voisin-File-SHA256'])) {
      throw new Error('Verification failed. No receipt was accepted.');
    }
    return receipt.id;
  }
  throw interrupted();
}

export async function upload(job, onProgress, signal) {
  const { file } = job;
  if (job.resume && job.resume.size !== file.size) throw new Error('Choose a file of the original size.');
  // Multi-block transfers need the original digest before sending any bytes.
  // A file with the same name, length and prefix cannot replace an unread tail.
  if (!job.digest && (job.resume || file.size > blockSize)) {
    onProgress(0, false, 0);
    job.digest = await digestFile(file, loaded => onProgress(0, false, loaded), signal);
  }
  if (job.resume && !job.key) await reselect(job, signal);
  job.key ??= bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  job.offset ??= 0;
  do {
    signal?.throwIfAborted();
    if (!job.pending) {
      const next = Math.min(file.size, job.offset + blockSize);
      const bytes = await readBlock(file, job.offset, next, signal);
      const final = next === file.size;
      const chunk = bytesToHex(sha256(bytes));
      job.digest ??= chunk;
      const headers = {
        'X-Voisin': '1',
        'X-Voisin-Transfer': job.key,
        'X-Voisin-Name': encodeURIComponent(job.name || file.name),
        'X-Voisin-Exchange': job.exchange,
        'X-Voisin-Offset': String(job.offset),
        'X-Voisin-Total': String(file.size),
        'X-Voisin-Chunk-SHA256': chunk,
        'X-Voisin-Expected-SHA256': job.digest,
      };
      if (job.session) headers['X-Voisin-Session'] = job.session;
      if (job.recipient) headers['X-Voisin-Recipient'] = job.recipient;
      if (job.minutes) headers['X-Voisin-Minutes'] = job.minutes;
      if (final) headers['X-Voisin-File-SHA256'] = job.digest;
      job.pending = { bytes, next, headers, final, id:job.id };
    }
    onProgress(job.offset, job.pending.final);
    job.id = await sendBlock(job.pending, signal);
    job.offset = job.pending.next;
    job.pending = null;
    onProgress(job.offset, false);
  } while (job.offset < file.size);
}
