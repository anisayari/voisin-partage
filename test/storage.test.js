import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { start } from '../server.js';
import { beginUpload, commitUpload } from '../transfers.js';
import { finishSession } from '../windows/finish-session.js';

const setting = '/api/settings/clear-on-exit';
const sha = data => createHash('sha256').update(data).digest('hex');
const enabled = { 'X-Voisin-Clear-On-Exit': '1' };

async function fixture(t) {
  const temp = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(temp, 'voisin-storage-'));
  const directory = path.join(root, 'shared');
  const pairingDirectory = path.join(root, 'config');
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map(s => s.close()));
    assert.equal(await fs.realpath(root), root);
    assert.equal(path.dirname(root), temp);
    assert.ok(path.basename(root).startsWith('voisin-storage-'));
    await fs.rm(root, { force: true, recursive: true });
  });
  await fs.mkdir(pairingDirectory);
  const favorite = JSON.stringify([['A'.repeat(59), 'Favorite PC']]);
  await fs.writeFile(path.join(pairingDirectory, 'favorites.json'), favorite);
  const ip = '127.0.0.2';
  const options = {
    port: 0, directory, pairingDirectory,
    selectInterface: () => ({ address: ip, netmask: '255.0.0.0' }),
    discoverPeers: () => () => {},
    monitor: report => {
      const notify = () => report([ip], 'Private');
      notify();
      const timer = setInterval(notify, 1200);
      return () => clearInterval(timer);
    }
  };
  async function launch(override = {}) {
    const app = await start({ ...options, ...override });
    servers.push(app);
    async function client(url, code = '') {
      const pair = await fetch(url + '/api/pair', { method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Code': code } });
      assert.equal(pair.status, 200);
      const headers = { 'X-Voisin': '1', cookie: pair.headers.getSetCookie()[0].split(';')[0] };
      const post = (route, extra, body) => fetch(url + route, { headers: { ...headers, ...extra }, method: 'POST', body });
      const state = async () => (await fetch(url + '/api/state', { headers })).json();
      const upload = async (name = 'shared.bin', data = 'test') => {
        const response = await post('/api/files', { 'X-Voisin-Name': encodeURIComponent(name) }, data);
        assert.equal(response.status, 200);
        return response.json();
      };
      return { headers, state, post, upload };
    }
    const host = await client(app.pcUrl);
    const guest = await client(app.lanUrl, (await host.state()).invitation.code);
    return { app, host, guest };
  }
  return { launch, root, directory, pairingDirectory, favorite, options };
}

test('the host can enable cleanup without interrupting the exchange, and a real stop clears only shared copies', async t => {
  const { launch, root, directory, pairingDirectory, favorite } = await fixture(t);
  const { app, host, guest } = await launch();
  const original = path.join(root, 'original.bin');
  const saved = path.join(root, 'saved.bin');
  await fs.writeFile(original, 'from PC');
  const sent = await host.upload('original.bin', await fs.readFile(original));
  await guest.upload('sent-from-phone.txt', 'from phone');
  const download = await fetch(app.lanUrl + '/f/' + sent.id, { headers: guest.headers });
  await fs.writeFile(saved, Buffer.from(await download.arrayBuffer()));
  assert.equal((await host.state()).clearOnExit, false);
  assert.equal((await guest.post(setting, enabled)).status, 403);
  assert.equal((await host.post(setting, { ...enabled, Origin: 'https://other.invalid' })).status, 403);
  assert.equal((await host.post(setting, {})).status, 400);
  assert.equal((await host.post(setting, enabled)).status, 200);
  assert.equal((await guest.state()).clearOnExit, true);
  assert.equal((await guest.post('/api/stop')).status, 403);
  assert.equal((await host.state()).files.length, 2);
  const identity = sha(await fs.readFile(path.join(pairingDirectory, 'identity.pem')));
  assert.equal((await host.post('/api/stop')).status, 200);
  await Promise.all([app.close(), app.close()]);
  assert.deepEqual(await fs.readdir(directory), []);
  assert.equal(await fs.readFile(original, 'utf8'), 'from PC');
  assert.equal(await fs.readFile(saved, 'utf8'), 'from PC');
  const fresh = await launch();
  const state = await fresh.host.state();
  assert.equal(state.clearOnExit, true);
  assert.deepEqual(state.files, []);
  assert.equal(state.computers[0].favorite, true);
  assert.equal(await fs.readFile(path.join(pairingDirectory, 'favorites.json'), 'utf8'), favorite);
  assert.equal(sha(await fs.readFile(path.join(pairingDirectory, 'identity.pem'))), identity);
});

test('second launch cannot wipe the active host, cleanup is reversible and scoped to one directory', async t => {
  const { launch, root, directory, options } = await fixture(t);
  const { app, host } = await launch();
  await host.post(setting, enabled);
  const sent = await host.upload();
  await assert.rejects(start({ ...options, port: Number(new URL(app.pcUrl).port) }), { code: 'EADDRINUSE' });
  assert.equal(await fs.readFile(path.join(directory, sent.id, 'contenu', sent.name), 'utf8'), 'test');
  const other = await launch({ directory: path.join(root, 'other') });
  assert.equal((await other.host.state()).clearOnExit, false);
  await other.app.close();
  assert.equal((await host.post(setting, { 'X-Voisin-Clear-On-Exit': '0' })).status, 200);
  await app.close();
  const next = await launch();
  assert.equal((await next.host.state()).files[0].id, sent.id);
  assert.equal((await next.host.state()).clearOnExit, false);
});

test('a completed block upload, a paused upload and a live request all close cleanly', async t => {
  const { launch, directory } = await fixture(t);
  const { app, host, guest } = await launch();
  await host.post(setting, enabled);
  for (const complete of [true, false]) {
    const data = Buffer.from('block');
    const result = await guest.post('/api/transfer', {
      'X-Voisin-Transfer': randomBytes(32).toString('hex'), 'X-Voisin-Name': 'part.bin',
      'X-Voisin-Exchange': randomUUID(), 'X-Voisin-Offset': '0',
      'X-Voisin-Total': complete ? '5' : '10', 'X-Voisin-Chunk-SHA256': sha(data),
      ...(complete ? { 'X-Voisin-File-SHA256': sha(data) } : {})
    }, data);
    assert.equal(result.status, 200);
    assert.equal((await result.json()).done, complete);
  }
  const stalled = http.request(app.lanUrl + '/api/files', {
    method: 'POST', headers: { ...guest.headers, 'X-Voisin-Name': 'stalled.bin', 'Content-Length': 10240 }
  });
  stalled.on('error', () => {});
  stalled.write(Buffer.alloc(1024));
  try {
    for (let i = 0; i < 80 && (await host.state()).uploads.length < 2; i++) await wait(15);
    assert.deepEqual((await host.state()).uploads.map(u => u.name).sort(), ['part.bin', 'stalled.bin']);
    await app.close();
    assert.deepEqual(await fs.readdir(directory), []);
  } finally { stalled.destroy(); }
});

test('startup clears committed and unfinished Voisin files after a crash, never unmarked folders', async t => {
  const { launch, directory } = await fixture(t);
  const { app, host } = await launch();
  await host.post(setting, enabled);
  await app.close();
  for (const finished of [true, false]) {
    const meta = { id: randomUUID(), name: 'copy.bin', size: 4, date: new Date().toISOString(), sha256: sha('data') };
    const temp = path.join(directory, '.part-' + meta.id);
    await beginUpload(temp, meta);
    await fs.writeFile(path.join(temp, 'contenu', meta.name), finished ? 'data' : 'da');
    if (finished) await commitUpload(directory, temp, meta);
  }
  const unrelated = '.part-' + randomUUID();
  await fs.mkdir(path.join(directory, unrelated, 'contenu'), { recursive: true });
  await fs.writeFile(path.join(directory, unrelated, 'contenu', 'personal'), 'keep');
  await fs.writeFile(path.join(directory, 'notes.txt'), 'keep');
  const fresh = await launch();
  assert.deepEqual((await fresh.host.state()).files, []);
  assert.deepEqual((await fs.readdir(directory)).sort(), [unrelated, 'notes.txt'].sort());
  assert.equal(await fs.readFile(path.join(directory, unrelated, 'contenu', 'personal'), 'utf8'), 'keep');
});

test('one-time handover ignores later exchanges and honors a disabled preference', async t => {
  const { launch, directory, pairingDirectory } = await fixture(t);
  const { host } = await launch();
  await host.post(setting, enabled);
  const old = await host.upload();
  await wait(35);
  const exitedAt = Date.now();
  await wait(35);
  const recent = await host.upload();
  await finishSession(directory, pairingDirectory, exitedAt);
  assert.deepEqual(await fs.readdir(directory), [recent.id]);
  assert.notEqual(old.id, recent.id);
  await host.post(setting, { 'X-Voisin-Clear-On-Exit': '0' });
  await wait(30);
  await finishSession(directory, pairingDirectory, Date.now());
  assert.deepEqual(await fs.readdir(directory), [recent.id]);
});

test('modified metadata, hard links and folder junctions cannot redirect cleanup or expose stale copies', async t => {
  const { launch, directory, root } = await fixture(t);
  const { app, host } = await launch();
  await host.post(setting, enabled);
  const outside = path.join(root, 'private');
  await fs.mkdir(outside);
  const original = path.join(outside, 'shared.bin');
  await fs.writeFile(original, 'keep');
  const links = await host.upload(), changed = await host.upload(), moved = await host.upload();
  const linked = path.join(directory, links.id, 'contenu', links.name);
  await fs.unlink(linked);
  await fs.link(original, linked);
  await fs.writeFile(path.join(directory, changed.id, 'info.json'), JSON.stringify({ ...changed, name: '../../private/shared.bin' }));
  const junction = path.join(directory, moved.id, 'contenu');
  await fs.unlink(path.join(junction, moved.name));
  await fs.rmdir(junction);
  await fs.symlink(outside, junction, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await app.close();
    const next = await launch();
    assert.equal((await next.host.state()).cleanupWarning, true);
    assert.equal((await next.guest.state()).cleanupWarning, false);
    assert.deepEqual((await next.guest.state()).files, []);
    assert.equal(await fs.readFile(original, 'utf8'), 'keep');
    assert.equal(await fs.readFile(linked, 'utf8'), 'keep');
    assert.equal(await fs.readFile(path.join(directory, changed.id, 'contenu', changed.name), 'utf8'), 'test');
  } finally { await fs.unlink(junction); }
});
