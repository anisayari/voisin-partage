import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';
import { SendQueue } from '../public/queue.js';

test('a pause holds all selections through a rapid resume and second pause', async () => {
  const events = [];
  const queue = new SendQueue(q => events.push([q.remaining, q.paused]));
  queue.pause();
  queue.add(2);
  queue.pause();
  queue.pause();
  queue.add(1);
  let sent = false;
  const waiting = queue.ready().then(() => { sent = true; });
  queue.resume();
  queue.pause();
  await tick();
  assert.equal(sent, false);
  queue.resume();
  await waiting;
  queue.finish();
  queue.finish();
  queue.finish();
  assert.deepEqual(events, [
    [2, false], [2, true], [3, true], [3, false],
    [3, true], [3, false], [2, false], [1, false], [0, false],
  ]);
});

test('finishing the last in-flight file clears the pause for future selections', async () => {
  const queue = new SendQueue(() => {});
  assert.throws(() => queue.add(0), RangeError);
  queue.add(1);
  queue.pause();
  queue.finish();
  assert.equal(queue.paused, false);
  assert.throws(() => queue.finish(), /No file/);
  queue.add(1);
  await queue.ready();
  assert.equal(queue.remaining, 1);
});

// Reproduce the /hash/ mapping in server.js locally. No HTTP or remote imports.
async function client(t) {
  const dir = await mkdtemp(join(tmpdir(), 'voisin-client-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  const hashes = dirname(fileURLToPath(import.meta.resolve('@noble/hashes/sha2.js')));
  await cp(hashes, join(dir, 'hash'), { recursive: true });
  const path = join(dir, 'upload.js');
  await copyFile(new URL('../public/upload.js', import.meta.url), path);
  return (await import(pathToFileURL(path).href)).upload;
}

function receipt({ headers, body }) {
  const sha256 = headers['X-Voisin-File-SHA256'];
  assert.equal(headers['X-Voisin-Chunk-SHA256'], createHash('sha256').update(body).digest('hex'));
  return Response.json({ done: Boolean(sha256), sha256, offset: Number(headers['X-Voisin-Offset']) + body.byteLength });
}

test('the current block completes, the next waits, and the total hash only includes each block once', { timeout: 10000 }, async t => {
  const upload = await client(t);
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 19, 42);
  const job = { file: new File([bytes], 'blocks.bin'), session: 'first', recipient: 'peer', exchange: 'shared' };
  const paused = Promise.withResolvers();
  const queue = new SendQueue(q => { if (q.paused) paused.resolve(); });
  queue.add(1);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(options);
    if (calls.length === 1) queue.pause();
    return receipt(options);
  });
  const sent = upload(job, () => {}, () => queue.ready());
  await Promise.race([paused.promise, sent]);
  await tick();
  assert.equal(job.offset, 2 * 1024 * 1024);
  assert.equal(calls.length, 1);
  assert.equal(job.pending, null);
  queue.resume();
  await sent;
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.byteLength, 19);
  assert.equal(calls[1].headers['X-Voisin-File-SHA256'], createHash('sha256').update(bytes).digest('hex'));
  for (const { headers } of calls) {
    assert.equal(headers['X-Voisin-Session'], 'first');
    assert.equal(headers['X-Voisin-Recipient'], 'peer');
    assert.equal(headers['X-Voisin-Transfer'], job.key);
  }
});

test('a pending block cannot be retried under a changed session after a transient failure', { timeout: 10000 }, async t => {
  const upload = await client(t);
  const paused = Promise.withResolvers();
  const queue = new SendQueue(q => { if (q.paused) paused.resolve(); });
  queue.add(1);
  let session = 'one', requests = 0;
  const job = { file: new File([], 'empty.txt'), exchange: 'batch', session };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (++requests === 1) {
      queue.pause();
      return Response.json({}, { status: 503 });
    }
    return receipt(options);
  });
  const ready = async () => {
    await queue.ready();
    if (session !== job.session) throw new Error('Session changed');
  };
  const attempt = upload(job, () => {}, ready);
  await Promise.race([paused.promise, attempt]);
  session = 'two';
  queue.resume();
  await assert.rejects(attempt, /Session changed/);
  assert.equal(requests, 1);
  const key = job.key;
  session = 'one';
  await upload(job, () => {}, ready);
  assert.equal(requests, 2);
  assert.equal(job.key, key);
  assert.equal(job.pending, null);
});
