import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { start } from '../server.js';

async function pair(url, code = '') {
  const res = await fetch(url + '/api/pair', { method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Code': code } });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie').split(';')[0];
}

test('association, transferts binaires, doublons et persistance', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'voisin-test-'));
  const isolated = { directory, port: 0,
    selectInterface: () => ({ address: '127.0.0.2', netmask: '255.0.0.0' }),
    monitor: report => { report(['127.0.0.2'], 'Test local'); return () => {}; } };
  let app = await start(isolated);
  t.after(async () => { await app.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const pc = app.pcUrl;
  assert.equal((await fetch(pc + '/api/state')).status, 401);
  assert.equal((await fetch(pc + '/api/pair', { method: 'POST' })).status, 403);
  const hostCookie = await pair(pc);
  const host = { cookie: hostCookie };
  const state = await (await fetch(pc + '/api/state', { headers: host })).json();
  const mobile = app.lanUrl || pc;
  if (app.lanUrl) {
    const denied = await fetch(mobile + '/api/pair', { method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Code': 'incorrect' } });
    assert.equal(denied.status, 401);
  } else t.diagnostic('Aucune interface privée, transfert via la boucle locale.');
  const mobileCookie = await pair(mobile, state.invitation.code);
  if (app.lanUrl) {
    const remoteState = await (await fetch(mobile + '/api/state', { headers: { cookie: mobileCookie } })).json();
    assert.equal(remoteState.invitation, null);
    const stop = await fetch(mobile + '/api/stop', { method: 'POST', headers: { cookie: mobileCookie, 'X-Voisin': '1' } });
    assert.equal(stop.status, 403);
  }
  const name = 'Vidéo été №2.bin';
  const upload = async (url, cookie, body) => {
    const res = await fetch(url + '/api/files', {
      method: 'POST', body, headers: { cookie, 'X-Voisin': '1', 'X-Voisin-Name': encodeURIComponent(name) }
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const body = randomBytes(2 * 1024 * 1024 + 17);
  const [a, b] = await Promise.all([upload(mobile, mobileCookie, body), upload(pc, hostCookie, Buffer.alloc(0))]);
  assert.notEqual(a.id, b.id);
  assert.equal(a.name, name);
  assert.equal((await fetch(pc + '/f/' + a.id)).status, 401);
  const downloaded = await fetch(pc + '/f/' + a.id, { headers: host });
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), body);
  const empty = await fetch(mobile + '/f/' + b.id, { headers: { cookie: mobileCookie } });
  assert.equal(empty.status, 200);
  assert.equal((await empty.arrayBuffer()).byteLength, 0);
  await app.close();
  app = await start(isolated);
  assert.equal((await fetch(app.pcUrl + '/api/state', { headers: host })).status, 401);
  const restored = await (await fetch(app.pcUrl + '/api/state', { headers: { cookie: await pair(app.pcUrl) } })).json();
  assert.deepEqual(new Set(restored.files.map(file => file.id)), new Set([a.id, b.id]));
});
