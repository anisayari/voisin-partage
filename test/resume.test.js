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

// The reload path only applies to clients that committed to the digest of
// the entire source before the first block. It never uses the device label.
async function partial(t, { everybody = false, size = 6 } = {}) {
  const f = await fixture(t);
  const bytes = Buffer.from('abcDEF'.slice(0, size));
  const retrieve = async (headers = f.guest, url = f.app.lanUrl) => (await fetch(url + '/api/state', { headers })).json();
  const id = (await retrieve()).sessionId;
  const pinned = { 'X-Voisin-Session':id, 'X-Voisin-Expected-SHA256':sha(bytes),
    ...(!everybody && { 'X-Voisin-Recipient':id }) };
  const upload = f.task(bytes);
  const send = (offset, block, headers = {}) => upload(offset, block, f.guest, {...pinned,...headers});
  const first = await (await send(0, bytes.subarray(0,3))).json();
  const manage = (action, changes = {}, who = f.guest) => fetch(f.app.lanUrl + '/api/transfer/' + action, {
    method:'POST', headers:{...who, 'X-Voisin-Session':id, 'X-Voisin-Partial':first.id, 'X-Voisin-Offset':'3',
      ...(!everybody && { 'X-Voisin-Recipient':id }),
      ...(action === 'resume' && { 'X-Voisin-SHA256':sha(bytes), 'X-Voisin-Total':String(bytes.length) }),
      ...changes },
  });
  return { ...f, retrieve, bytes, send, first, manage, pinned, id };
}

test('reselection after reload is private, byte-verified and locked to the original audience and cursor', async t => {
  const f = await partial(t);
  const [saved] = (await f.retrieve()).pending;
  assert.equal(saved.id, f.first.id);
  assert.equal(saved.offset, 3);
  assert.equal(saved.recipient, f.id);
  assert.equal(saved.name, 'report.bin');
  assert.equal(saved.size, 6);
  assert.equal(saved.secondsLeft, 1200);
  assert.equal(saved.key, undefined);
  assert.equal(saved.sha256, undefined);
  assert.deepEqual((await f.state()).pending, []);
  const other = await f.join();
  const who = await f.retrieve(other);
  assert.deepEqual(who.pending, []);
  for (const action of ['resume','cancel']) {
    assert.equal((await f.manage(action, { 'X-Voisin-Session':who.sessionId }, other)).status, 404);
    assert.equal((await f.manage(action, { 'X-Voisin-Session':who.sessionId })).status, 409);
    assert.equal((await f.manage(action, { 'X-Voisin-Offset':'2' })).status, 409);
    assert.equal((await f.manage(action, { 'X-Voisin-Recipient':who.sessionId })).status, 409);
  }
  // Same name, same size, same prefix, different remainder: never append.
  assert.equal((await f.manage('resume', { 'X-Voisin-SHA256':sha('abcXYZ') })).status, 422);
  assert.equal((await f.manage('resume', { 'X-Voisin-Total':'9' })).status, 422);
  const selection = await (await f.manage('resume')).json();
  assert.equal(selection.offset, 3);
  assert.equal(selection.recipient, f.id);
  assert.equal(selection.id, f.first.id);
  assert.deepEqual((await (await f.manage('resume')).json()), selection);
  const key = selection.key;
  assert.match(key, /^[0-9a-f]{64}$/);
  const headers = { ...f.guest, ...f.pinned, 'X-Voisin-Transfer':key, 'X-Voisin-Name':encodeURIComponent(selection.name),
    'X-Voisin-Total':'6', 'X-Voisin-Offset':'3', 'X-Voisin-Exchange':selection.exchange,
    'X-Voisin-Chunk-SHA256':sha('DEF'), 'X-Voisin-File-SHA256':sha(f.bytes) };
  const finish = () => fetch(f.app.lanUrl + '/api/transfer', { method:'POST', headers, body:'DEF' });
  const result = await (await finish()).json();
  assert.equal(result.done, true);
  assert.equal(result.id, f.first.id);
  assert.deepEqual(await (await finish()).json(), result);
  assert.deepEqual((await f.retrieve()).pending, []);
  assert.equal((await f.manage('cancel')).status, 404);
  assert.equal((await f.state()).files.length, 1);
  assert.equal((await f.retrieve(other)).files.length, 0);
  assert.deepEqual(await fs.readFile(path.join(f.directory, result.id, 'contenu', 'report.bin')), f.bytes);
});

test('a stale, broadened or reselected last block cannot change a partial transfer', async t => {
  const f = await partial(t);
  for (const headers of [{ 'X-Voisin-Expected-SHA256':sha('abcXEF') }, { 'X-Voisin-File-SHA256':sha('abcXEF') }]) {
    const bad = await f.send(3, Buffer.from('XEF'), headers);
    assert.ok([409,422].includes(bad.status));
    assert.equal((await f.retrieve()).pending[0].offset, 3);
  }
  const bad = await f.task(f.bytes)(0, Buffer.from('a'), f.guest, { 'X-Voisin-Expected-SHA256':'bad' });
  assert.equal(bad.status, 400);
  assert.equal((await f.send(3, Buffer.from('D'))).status, 200);
  assert.equal((await f.manage('cancel')).status, 409);
  const last = await f.send(4, Buffer.from('EF'));
  assert.equal(last.status, 200);
  assert.equal((await f.retrieve()).files.length, 1);
});

test('cancellation discards only the selected partial, releases its slot and blocks delayed retries', async t => {
  const f = await partial(t, {everybody:true});
  const folder = path.join(f.directory, '.part-' + f.first.id);
  assert.ok((await fs.stat(folder)).isDirectory());
  const make = async () => f.task(f.bytes)(0, Buffer.from('ab'), f.guest, f.pinned);
  assert.equal((await make()).status, 200);
  assert.equal((await make()).status, 200);
  assert.equal((await make()).status, 429);
  assert.equal((await f.manage('cancel')).status, 200);
  assert.equal((await f.manage('resume')).status, 404);
  assert.equal((await f.send(0, Buffer.from('abc'))).status, 410);
  assert.equal((await f.send(3, Buffer.from('DEF'))).status, 410);
  await assert.rejects(fs.stat(folder), {code:'ENOENT'});
  assert.equal((await make()).status, 200);
  assert.equal((await f.retrieve()).pending.length, 3);
  assert.deepEqual((await f.state()).files, []);
});

test('reselecting or polling does not extend an expired reservation', async t => {
  const f = await partial(t);
  f.tick(1199_000);
  assert.equal((await f.manage('resume')).status, 200);
  assert.equal((await f.retrieve()).pending[0].secondsLeft, 1);
  f.tick(1000);
  assert.deepEqual((await f.retrieve()).pending, []);
  assert.equal((await f.manage('resume')).status, 410);
  assert.equal((await f.send(3, Buffer.from('DEF'))).status, 410);
});

test('a disconnected recipient can neither resume nor read a former upload', async t => {
  const f = await partial(t);
  const revoke = await fetch(f.app.pcUrl + '/api/disconnect/' + f.id, { method:'POST', headers:f.host });
  assert.equal(revoke.status, 200);
  assert.equal((await f.manage('resume')).status, 401);
  const other = await f.retrieve(await f.join());
  assert.deepEqual(other.pending, []);
  assert.deepEqual(other.files, []);
  assert.deepEqual((await f.state()).uploads, []);
});

test('a guest can leave this session without closing the host, other guests or their files', async t => {
  const f = await partial(t);
  const next = await f.join();
  const nextId = (await f.retrieve(next)).sessionId;
  const leave = (identity, session, url = f.app.lanUrl) => fetch(url + '/api/leave', {
    method:'POST', headers: { ...identity, ...(session && { 'X-Voisin-Session':session }) },
  });
  assert.equal((await leave(f.host, (await f.state()).sessionId, f.app.pcUrl)).status,403);
  assert.equal((await leave(f.guest)).status,409);
  assert.equal((await leave(f.guest, nextId)).status,409);
  assert.equal((await f.state()).guests.length,2);
  const other = await (await f.task(Buffer.from('sent'))(0,Buffer.from('sent'),next)).json();
  assert.ok(other.id);
  const response = await leave(f.guest, f.id);
  assert.equal(response.status,200);
  assert.equal((await response.json()).disconnected,true);
  assert.equal(response.headers.getSetCookie().length,2);
  for (const header of response.headers.getSetCookie()) assert.match(header,/; Max-Age=0(?:;|$)/);
  assert.equal((await f.manage('resume')).status,401);
  assert.deepEqual((await f.state()).guests,[nextId]);
  assert.deepEqual((await f.state()).uploads,[]);
  assert.equal((await f.retrieve(next)).files[0].id,other.id);
});

test('a stale action cannot delete an exchange or change settings under a replacement cookie', async t => {
  const f = await fixture(t);
  const uploaded = await (await f.task(Buffer.from('sent'))(0, Buffer.from('sent'))).json();
  const another = {cookie:cookie(await f.pair(f.app.pcUrl)), 'X-Voisin':'1'};
  const previous = (await f.state()).sessionId;
  for (const suffix of ['/api/remove/' + uploaded.id, '/api/settings/clear-on-exit', '/api/stop']) {
    const action = await fetch(f.app.pcUrl + suffix, {method:'POST',
      headers:{...another,'X-Voisin-Session':previous,'X-Voisin-Clear-On-Exit':'1'}});
    assert.equal(action.status,409);
  }
  assert.equal((await f.state()).clearOnExit,false);
  assert.equal((await f.state()).files.length,1);
});
