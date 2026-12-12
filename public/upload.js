// Private-network HTTP origins do not expose SubtleCrypto on most phones.
// Load a pinned, local, streaming SHA-256 implementation only when sending.
import { sha256 } from './hash/sha2.js';
import { bytesToHex } from './hash/utils.js';

const blockSize = 2 * 1024 * 1024;
const pause = delay => new Promise(resolve => setTimeout(resolve, delay));
const interrupted = () => Object.assign(new Error('Connection interrupted. Keep this page open to resume.'), { retry: true });

async function sendBlock(block, ready) {
  for (const delay of [0, 500, 1400, 3200]) {
    if (delay) await pause(delay);
    // A pause or a session change may have happened during the retry delay
    // or while reading the file. Do not retry a rejected session check.
    await ready();
    let response, receipt;
    try {
      response = await fetch('/api/transfer', {
        method: 'POST', headers: block.headers, body: block.bytes,
        signal: AbortSignal.timeout(block.final ? 300_000 : 100_000),
      });
      receipt = await response.json();
    } catch { continue; }
    if ([408, 423, 502, 503, 504].includes(response.status)) continue;
    if (!response.ok) {
      const problem = new Error(receipt.error || 'Could not send this file.');
      problem.retry = [429, 507].includes(response.status);
      throw problem;
    }
    if (receipt.offset !== block.next || receipt.done !== block.final ||
        (block.final && receipt.sha256 !== block.headers['X-Voisin-File-SHA256'])) {
      throw new Error('Verification failed. No receipt was accepted.');
    }
    return;
  }
  throw interrupted();
}

export async function upload(job, onProgress, ready) {
  const { file, exchange } = job;
  job.key ??= bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  job.offset ??= 0;
  job.hash ??= sha256.create();
  do {
    if (!job.pending) {
      await ready();
      const next = Math.min(file.size, job.offset + blockSize);
      const bytes = new Uint8Array(await file.slice(job.offset, next).arrayBuffer());
      if (bytes.byteLength !== next - job.offset) throw new Error('Could not read the file.');
      job.hash.update(bytes);
      const final = next === file.size;
      const headers = {
        'X-Voisin': '1',
        'X-Voisin-Session': job.session,
        'X-Voisin-Transfer': job.key,
        'X-Voisin-Name': encodeURIComponent(file.name),
        'X-Voisin-Exchange': exchange,
        'X-Voisin-Offset': String(job.offset),
        'X-Voisin-Total': String(file.size),
        'X-Voisin-Chunk-SHA256': bytesToHex(sha256(bytes)),
      };
      if (job.recipient) headers['X-Voisin-Recipient'] = job.recipient;
      if (final) headers['X-Voisin-File-SHA256'] = bytesToHex(job.hash.digest());
      job.pending = { bytes, next, headers, final };
    }
    onProgress(job.offset, job.pending.final);
    await sendBlock(job.pending, ready);
    job.offset = job.pending.next;
    job.pending = null;
    onProgress(job.offset, false);
  } while (job.offset < file.size);
}
