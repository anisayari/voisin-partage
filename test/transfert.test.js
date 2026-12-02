import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { start } from '../server.js';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

async function pair(url, code = '') {
  const res = await fetch(url + '/api/pair', { method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Code': code } });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie').split(';')[0];
}

test('pairs devices and preserves binary files, duplicate names and uploads across restarts', async t => {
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
  } else t.diagnostic('No private interface available. Using loopback.');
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

test('closes an active transfer and revokes the remote session when the network becomes public', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'voisin-reseau-'));
  let report;
  const ip = '127.0.0.2';
  const app = await start({ directory, port: 0,
    selectInterface: () => ({ address: ip, netmask: '255.0.0.0' }),
    monitor: notify => { report = notify; notify([], 'Public'); return () => {}; } });
  t.after(async () => { await app.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const host = { cookie: await pair(app.pcUrl) };
  const state = async () => (await fetch(app.pcUrl + '/api/state', { headers: host })).json();
  assert.equal((await state()).invitation, null);
  const lan = app.pcUrl.replace('127.0.0.1', ip);
  await assert.rejects(fetch(lan));
  const waitUntil = async check => {
    for (let i = 0; i < 80; i++) { if (await check()) return; await delay(25); }
    assert.fail('Network transition was not observed.');
  };
  report([ip], 'Privé');
  await waitUntil(() => app.lanUrl);
  const cookie = await pair(lan, (await state()).invitation.code);
  const upload = http.request(lan + '/api/files', {
    method: 'POST', headers: { cookie, 'X-Voisin': '1', 'X-Voisin-Name': 'partiel.bin', 'Content-Length': 1048576 }
  });
  upload.on('error', () => {});
  const closed = once(upload, 'close').catch(() => {});
  upload.write(Buffer.alloc(32768));
  await waitUntil(async () => (await state()).uploads.some(u => u.loaded === 32768 && u.size === 1048576));
  report([], 'Public');
  await closed;
  await waitUntil(async () => !(await state()).uploads.length);
  assert.equal((await state()).files.length, 0);
  assert.equal((await state()).invitation, null);
  await assert.rejects(fetch(lan));
  report([ip], 'Privé');
  await waitUntil(() => app.lanUrl);
  assert.equal((await fetch(lan + '/api/state', { headers: { cookie } })).status, 401);
});
