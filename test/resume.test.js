import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { start } from '../server.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const cookie = response => response.headers.get('set-cookie').split(';')[0];

async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir());
  const directory = await fs.mkdtemp(path.join(temp, 'voisin-resume-'));
  let now = Date.now();
  const app = await start({
    directory, port: 0, pairingDirectory: path.join(directory, 'config'), now: () => now,
    selectInterface: () => ({ address: '127.0.0.2', netmask: '255.0.0.0' }),
    discoverPeers: () => () => {},
    monitor: report => {
      const notify = () => report(['127.0.0.2'], 'Private');
      notify();
      const timer = setInterval(notify, 2000);
      return () => clearInterval(timer);
    },
  });
  t.after(async () => {
    await app.close();
    assert.equal(path.dirname(await fs.realpath(directory)), temp);
    assert.ok(path.basename(directory).startsWith('voisin-resume-'));
    await fs.rm(directory, { force: true, recursive: true });
  });
  function pair(url, code = '') {
    return fetch(url + '/api/pair', { method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Code': code } });
  }
  const host = { cookie: cookie(await pair(app.pcUrl)), 'X-Voisin': '1' };
  const state = async () => (await fetch(app.pcUrl + '/api/state', { headers: host })).json();
  const code = (await state()).invitation.code;
  const join = async () => ({ cookie: cookie(await pair(app.lanUrl, (await state()).invitation.code)), 'X-Voisin': '1' });
  const guest = await join();
  function task(total, name = 'report.bin') {
    const headers = {
      'X-Voisin-Transfer': randomBytes(32).toString('hex'), 'X-Voisin-Total': String(total.length),
      'X-Voisin-Name': encodeURIComponent(name), 'X-Voisin-Exchange': randomUUID(),
    };
    return (offset, body, who = guest, more = {}) => fetch(app.lanUrl + '/api/transfer', {
      method: 'POST', body,
      headers: { ...headers, ...who, 'X-Voisin-Offset': String(offset), 'X-Voisin-Chunk-SHA256': sha(body),
        ...(offset + body.length === total.length ? { 'X-Voisin-File-SHA256': sha(total) } : {}), ...more },
    });
  }
  return { app, directory, state, host, code, join, pair, guest, task, tick: ms => { now += ms; } };
}

test('block progress survives polling between blocks, fades when idle and resumes', async t => {
  const { task, state, tick } = await fixture(t);
  const send = task(Buffer.from('abcdef'));
  const progress = async () => (await state()).uploads;
  assert.equal((await send(0, Buffer.from('ab'))).status, 200);
  tick(2500);
  assert.deepEqual(await progress(), [{ name: 'report.bin', size: 6, loaded: 2 }]);
  tick(15000);
  assert.deepEqual(await progress(), []);
  assert.equal((await send(2, Buffer.from('cd'))).status, 200);
  assert.equal((await progress())[0].loaded, 4);
  assert.equal((await send(4, Buffer.from('ef'))).status, 200);
  assert.deepEqual(await progress(), []);
});

test('two sessions, interrupted transfer, replay, last acknowledgement lost and verified download', async t => {
  const { app, state, directory, join, task, host } = await fixture(t);
  const bytes = randomBytes(85000);
  const head = bytes.subarray(0, 33000);
  const tail = bytes.subarray(head.length);
  const send = task(bytes);
  const first = await (await send(0, head)).json();
  assert.deepEqual(first, { offset: head.length, done: false });
  assert.deepEqual((await state()).files, []);
  assert.deepEqual(await (await send(0, head)).json(), first);
  assert.equal((await send(head.length, tail, await join())).status, 410);
  assert.equal((await send(head.length - 1, tail)).status, 409);
  assert.equal((await send(head.length, tail, undefined, { 'X-Voisin-Chunk-SHA256': 'a'.repeat(64) })).status, 422);
  const finish = await (await send(head.length, tail)).json();
  assert.equal(finish.done, true);
  assert.equal(finish.sha256, sha(bytes));
  assert.deepEqual(await (await send(head.length, tail)).json(), finish);
  assert.equal((await state()).files.length, 1);
  assert.deepEqual(await fs.readFile(path.join(directory, finish.id, 'contenu', 'report.bin')), bytes);
  const response = await fetch(app.pcUrl + '/f/' + finish.id, { headers: host });
  assert.equal(response.headers.get('content-digest'), 'sha-256=:' + Buffer.from(sha(bytes), 'hex').toString('base64') + ':');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
});

test('wrong final checksum and modified on-disk prefix never become visible', async t => {
  const { task, state, directory } = await fixture(t);
  const bytes = Buffer.from('abcDEF');
  const first = task(bytes);
  assert.equal((await first(0, bytes, undefined, { 'X-Voisin-File-SHA256': '0'.repeat(64) })).status, 422);
  const send = task(bytes);
  await send(0, bytes.subarray(0, 3));
  const folder = (await fs.readdir(directory)).find(name => name.startsWith('.part-'));
  await fs.writeFile(path.join(directory, folder, 'contenu', 'report.bin'), 'xyz');
  assert.equal((await send(3, bytes.subarray(3))).status, 422);
  assert.equal((await state()).files.length, 0);
  assert.deepEqual((await fs.readdir(directory)).filter(x => x.startsWith('.part-')), []);
});

test('expiry rotates the pairing code without revoking an existing guest, partial files expire', async t => {
  const { state, pair, app, code, task, tick } = await fixture(t);
  const send = task(Buffer.from('1234'));
  await send(0, Buffer.from('12'));
  tick(600_001);
  assert.equal((await pair(app.lanUrl, code)).status, 410);
  const fresh = (await state()).invitation;
  assert.notEqual(fresh.code, code);
  assert.equal((await pair(app.lanUrl, fresh.code)).status, 200);
  tick(600_001);
  assert.equal((await send(2, Buffer.from('34'))).status, 410);
  const empty = await (await task(Buffer.alloc(0))(0, Buffer.alloc(0))).json();
  assert.equal(empty.sha256, sha(''));
  assert.equal(empty.done, true);
});

test('range requests resume by digest without unlocking deletion for partial reads', async t => {
  const { task, guest, app } = await fixture(t);
  const body = Buffer.from('abcdef');
  const { id } = await (await task(body)(0, body)).json();
  const url = app.lanUrl + '/f/' + id;
  const range = (range, etag) => fetch(url, { headers: { ...guest, Range: range, ...(etag ? { 'If-Range': etag } : {}) } });
  const part = await range('bytes=2-');
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 2-5/6');
  assert.equal(part.headers.get('content-digest'), null);
  assert.equal(await part.text(), 'cdef');
  assert.equal(await (await range('bytes=-2')).text(), 'ef');
  assert.equal((await range('bytes=6-')).status, 416);
  assert.equal((await range('bytes=0-1,4-5')).status, 416);
  const remove = () => fetch(app.lanUrl + '/api/remove/' + id, { method: 'POST', headers: guest });
  assert.equal((await remove()).status, 403);
  const job = randomUUID();
  const whole = await fetch(url + '?job=' + job, { headers: { ...guest, Range: 'bytes=1-', 'If-Range': '"stale"' } });
  assert.equal(whole.status, 200);
  assert.equal(await whole.text(), 'abcdef');
  // The receiving socket can finish a few milliseconds before the server's pipeline.
  let state;
  for (let i = 0; i < 50; i++) {
    ({ state } = await (await fetch(app.lanUrl + '/api/download/' + job, { headers: guest })).json());
    if (state !== 'active') break;
    await wait(20);
  }
  assert.equal(state, 'done');
  assert.equal((await remove()).status, 200);
});

test('a replaced directory cannot expose a file or trick removal into following a link', async t => {
  const { task, host, app, directory } = await fixture(t);
  const data = Buffer.from('safe');
  const { id } = await (await task(data)(0, data)).json();
  const other = path.join(directory, 'unrelated');
  await fs.mkdir(other);
  const secret = path.join(other, 'report.bin');
  await fs.writeFile(secret, 'test');
  const current = path.join(directory, id, 'contenu');
  await fs.rename(current, path.join(directory, id, 'kept'));
  await fs.symlink(other, current, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    for (const route of ['/f/' + id, '/zip/all']) {
      assert.equal((await fetch(app.pcUrl + route, { headers: host })).status, 409);
    }
    const remove = await fetch(app.pcUrl + '/api/remove/' + id, { method: 'POST', headers: host });
    assert.equal(remove.status, 409);
    assert.equal(await fs.readFile(secret, 'utf8'), 'test');
  } finally { await fs.unlink(current); }
});

test('a lost final receipt cannot cross a change of sending session', async t => {
  const { task, app, guest, join } = await fixture(t);
  const bytes = Buffer.from('sent once');
  const block = task(bytes);
  const stateOf = async headers => (await fetch(app.lanUrl + '/api/state', { headers })).json();
  const selected = { 'X-Voisin-Session': (await stateOf(guest)).sessionId };
  const sent = await block(0, bytes, guest, selected);
  const receipt = await sent.json();
  assert.equal(receipt.done, true);
  assert.deepEqual(await (await block(0, bytes, guest, selected)).json(), receipt);

  // A guest can be paired again in a second tab while this one is retrying.
  const next = await join();
  const current = () => stateOf(next);
  const id = (await current()).sessionId;
  assert.notEqual(id, selected['X-Voisin-Session']);
  const stale = await block(0, bytes, next, selected);
  assert.equal(stale.status, 409);
  assert.deepEqual((await current()).files.map(file => file.id), [receipt.id]);

  // A deliberately selected new transfer works, including an empty file.
  const empty = Buffer.alloc(0);
  const fresh = await task(empty)(0, empty, next, { 'X-Voisin-Session': id });
  assert.equal((await fresh.json()).sha256, sha(empty));
  assert.equal((await current()).files.length, 2);
});
