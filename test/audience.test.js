import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { start } from '../server.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const read = (url, headers) => fetch(url, { headers });
const post = (url, headers, body) => fetch(url, { method: 'POST', headers: { ...headers, 'X-Voisin': '1' }, body });
const state = async (url, h) => (await read(url + '/api/state', h)).json();
async function pair(url, code = '', device = '') {
  const r = await post(url + '/api/pair', { 'X-Voisin-Code': code, cookie: 'voisinDevice=' + device });
  assert.equal(r.status, 200);
  return { cookie: r.headers.get('set-cookie').split(';')[0] };
}

test('recipient is a session, not a device label; revoke interrupts its ZIP only', { timeout: 30000 }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'voisin-recipient-'));
  let time = Date.now();
  const opts = {
    now: () => time,
    directory, port: 0, pairingDirectory: path.join(directory, '.pairing'),
    selectInterface: () => ({ address: '127.0.0.2', netmask: '255.0.0.0' }),
    monitor(report) {
      const notify = () => report(['127.0.0.2'], 'Private');
      notify();
      const timer = setInterval(notify, 1000);
      return () => clearInterval(timer);
    },
    discoverPeers: () => () => {},
  };
  let app = await start(opts);
  t.after(async () => { await app.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const pc = app.pcUrl, lan = app.lanUrl;
  const host = await pair(pc);
  const code = (await state(pc, host)).invitation.code;
  const a = await pair(lan, code);
  const { sessionId, device } = await state(lan, a);
  const b = await pair(lan, code, device);
  assert.equal((await state(pc, host)).guests.length, 2);
  assert.deepEqual((await state(lan, b)).guests, []);

  for (const route of ['/api/transfer', '/api/files']) {
    const stale = await post(lan + route, {
      ...b, 'X-Voisin-Session': sessionId, 'X-Voisin-Name': 'wrong-session.txt'
    }, 'stale batch');
    assert.equal(stale.status, 409);
  }
  assert.deepEqual((await state(pc, host)).files, []);
  const upload = { ...host, 'X-Voisin-Recipient': sessionId, 'X-Voisin-Name': 'restricted.bin' };
  const secret = await (await post(pc + '/api/files', { ...upload, 'X-Voisin-Session': (await state(pc, host)).sessionId }, randomBytes(12 * 1024 * 1024))).json();
  const shared = await (await post(pc + '/api/files', { ...host, 'X-Voisin-Name': 'group.txt' }, 'public')).json();
  assert.ok(secret.id && shared.id);
  assert.equal((await state(lan, a)).files.length, 2);
  assert.deepEqual((await state(lan, b)).files.map(x => x.id), [shared.id]);
  assert.equal((await read(lan + '/f/' + secret.id, { ...b, range: 'bytes=1-' })).status, 404);
  assert.equal((await read(lan + '/zip/' + secret.exchange, b)).status, 404);
  const groupZip = Buffer.from(await (await read(lan + '/zip/all', b)).arrayBuffer());
  assert.equal(groupZip.includes('restricted.bin'), false);
  assert.equal(groupZip.includes('group.txt'), true);
  assert.equal((await post(lan + '/api/files', { ...upload, ...b }, 'spoofed')).status, 403);
  assert.equal((await post(lan + '/api/disconnect/' + sessionId, b)).status, 403);

  // The actual browser uses the resumable endpoint. Its audience is fixed at
  // the first block and hidden from unrelated sessions as well.
  const part = {
    ...a, 'X-Voisin-Recipient': sessionId, 'X-Voisin-Name': 'reply.txt',
    'X-Voisin-Exchange': randomUUID(), 'X-Voisin-Transfer': sha('block'),
    'X-Voisin-Offset': '0', 'X-Voisin-Total': '2', 'X-Voisin-Chunk-Sha256': sha('x'),
  };
  assert.equal((await post(lan + '/api/transfer', part, 'x')).status, 200);
  assert.deepEqual((await state(pc, host)).uploads, [{ name: 'reply.txt', size: 2, loaded: 1 }]);
  assert.deepEqual((await state(lan, b)).uploads, []);
  const last = { ...part, 'X-Voisin-Offset': '1', 'X-Voisin-File-Sha256': sha('xx') };
  const wider = { ...last };
  assert.equal((await post(lan + '/api/transfer', { ...last, 'X-Voisin-Minutes': '15' }, 'x')).status, 409);
  delete wider['X-Voisin-Recipient'];
  assert.equal((await post(lan + '/api/transfer', wider, 'x')).status, 409);
  const reply = await (await post(lan + '/api/transfer', last, 'x')).json();
  assert.equal(await (await read(pc + '/f/' + reply.id, host)).text(), 'xx');
  assert.equal((await read(lan + '/f/' + reply.id, b)).status, 404);

  const stalled = await new Promise((resolve, reject) =>
    http.get(lan + '/zip/' + secret.exchange, { headers: a }, resolve).once('error', reject));
  t.after(() => stalled.destroy());
  assert.equal(stalled.statusCode, 200);
  assert.equal((await post(pc + '/api/remove/' + secret.id, host)).status, 409);
  assert.equal((await post(lan + '/api/transfer', { ...part, 'X-Voisin-Transfer': sha('unfinished') }, 'x')).status, 200);
  assert.equal((await state(pc, host)).uploads.length, 1);
  assert.equal((await post(pc + '/api/disconnect/' + sessionId, host)).status, 200);
  assert.deepEqual((await state(pc, host)).uploads, []);
  await assert.rejects(async () => { for await (const chunk of stalled) assert.ok(chunk.length); });
  assert.equal((await read(lan + '/f/' + secret.id, { ...a, range: 'bytes=1-' })).status, 401);
  assert.equal(await (await read(lan + '/f/' + shared.id, b)).text(), 'public');
  const next = await pair(lan, (await state(pc, host)).invitation.code, device);
  assert.equal((await read(lan + '/f/' + secret.id, next)).status, 404);
  assert.equal((await post(pc + '/api/files', upload, 'never public')).status, 403);
  let removed;
  for (let i = 0; i < 40; i++) {
    removed = await post(pc + '/api/remove/' + secret.id, host);
    if (removed.status !== 409) break;
    await wait(25);
  }
  assert.equal(removed.status, 200);
  const timedHeaders = { ...host, 'X-Voisin-Name': 'timed.txt', 'X-Voisin-Minutes': '15' };
  assert.equal((await post(pc + '/api/files', { ...timedHeaders, 'X-Voisin-Minutes': 'bad' }, 'window')).status, 400);
  const timed = await (await post(pc + '/api/files', timedHeaders, 'window')).json();
  assert.equal(await (await read(lan + '/f/' + timed.id, b)).text(), 'window');
  time += 15 * 60_000;
  assert.ok(!(await state(lan, b)).files.some(x => x.id === timed.id));
  assert.equal((await read(lan + '/f/' + timed.id, { ...b, range: 'bytes=1-' })).status, 404);
  assert.equal((await read(lan + '/zip/' + timed.exchange, b)).status, 404);
  await app.close();
  app = await start(opts);
  const again = await pair(app.pcUrl);
  const guest = await pair(app.lanUrl, (await state(app.pcUrl, again)).invitation.code);
  assert.equal((await read(app.lanUrl + '/f/' + timed.id, guest)).status, 404);
  assert.equal((await state(app.pcUrl, again)).files.find(x => x.id === timed.id).expired, true);
  assert.equal(await (await read(app.pcUrl + '/f/' + timed.id, again)).text(), 'window');
  assert.equal((await read(app.lanUrl + '/f/' + reply.id, guest)).status, 404);
  assert.equal(await (await read(app.pcUrl + '/f/' + reply.id, again)).text(), 'xx');
});
