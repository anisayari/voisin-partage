import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { start as startServer } from '../server.js';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

function start(options) {
  return startServer({ ...options, pairingDirectory: path.join(options.directory, '.test-config'), discoverPeers: () => () => {} });
}

// Ordinary transfer scenarios model a healthy monitor for their entire
// lifetime. A one-shot report expires after 6.5s, including on slow CI disks.
// The explicit stale/network-loss scenarios below keep their own probes.
function privateLoopback(report) {
  const pulse = () => report(['127.0.0.2'], 'Private');
  pulse();
  const timer = setInterval(pulse, 1000);
  return () => clearInterval(timer);
}

test('removes delivered shared copies, including ZIP contents, and protects downloads in progress', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'voisin-cleanup-'));
  const options = { directory, port: 0,
    selectInterface: () => ({ address: '127.0.0.2', netmask: '255.0.0.0' }),
    monitor: privateLoopback };
  let app = await start(options);
  t.after(async () => { await app.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const host = { cookie: await pair(app.pcUrl), 'X-Voisin': '1' };
  const state = async (url, headers) => (await fetch(url + '/api/state', { headers })).json();
  const guest = { cookie: await pair(app.lanUrl, (await state(app.pcUrl, host)).invitation.code), 'X-Voisin': '1' };
  async function upload(name, body, exchange) {
    const headers = { ...host, 'X-Voisin-Name': name };
    if (exchange) headers['X-Voisin-Exchange'] = exchange;
    return (await fetch(app.pcUrl + '/api/files', { method: 'POST', headers, body })).json();
  }
  const remove = (url, id, headers) => fetch(url + '/api/remove/' + id, { method: 'POST', headers });
  const a = await upload('one.txt', 'one');
  const b = await upload('two.txt', 'two', a.exchange);
  const c = await upload('large.bin', Buffer.alloc(24 * 1024 * 1024));
  assert.equal((await remove(app.lanUrl, a.id, { 'X-Voisin': '1' })).status, 401);
  assert.equal((await remove(app.lanUrl, a.id, guest)).status, 403);
  assert.equal((await remove(app.pcUrl, a.id, { cookie: host.cookie })).status, 403);
  const stalled = await new Promise((resolve, reject) =>
    http.get(app.lanUrl + '/f/' + c.id, { headers: guest }, resolve).once('error', reject));
  try { assert.equal((await remove(app.pcUrl, c.id, host)).status, 409); }
  finally { stalled.destroy(); }
  const zip = await fetch(app.lanUrl + '/zip/' + a.exchange, { headers: guest });
  assert.equal(zip.status, 200);
  await zip.arrayBuffer();
  assert.deepEqual(new Set((await state(app.lanUrl, guest)).files.filter(f => f.downloaded).map(f => f.id)), new Set([a.id, b.id]));
  const later = await upload('later.txt', 'later', a.exchange);
  assert.equal((await remove(app.lanUrl, later.id, guest)).status, 403);
  for (const id of [a.id, b.id, a.id]) assert.equal((await remove(app.lanUrl, id, guest)).status, 200);
  assert.equal((await fetch(app.pcUrl + '/f/' + a.id, { headers: host })).status, 404);
  assert.equal((await remove(app.pcUrl, c.id, host)).status, 200);
  assert.deepEqual((await fs.readdir(directory)).filter(name => name !== '.test-config'), [later.id]);
  await app.close(); app = await start(options);
  assert.deepEqual((await state(app.pcUrl, { cookie: await pair(app.pcUrl) })).files.map(f => f.id), [later.id]);
});

async function pair(url, code = '') {
  const res = await fetch(url + '/api/pair', { method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Code': code } });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie').split(';')[0];
}

test('pairs devices and preserves binary files, duplicate names and uploads across restarts', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'voisin-test-'));
  const isolated = { directory, port: 0,
    selectInterface: () => ({ address: '127.0.0.2', netmask: '255.0.0.0' }),
    monitor: privateLoopback };
  let app = await start(isolated);
  t.after(async () => { await app.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const pc = app.pcUrl;
  assert.equal((await fetch(pc + '/api/state')).status, 401);
  assert.equal((await fetch(pc + '/api/pair', { method: 'POST' })).status, 403);
  const hostCookie = await pair(pc);
  const host = { cookie: hostCookie };
  const state = await (await fetch(pc + '/api/state', { headers: host })).json();
  const mobile = app.lanUrl;
  assert.ok(mobile, 'the second loopback address must be available');
  const denied = await fetch(mobile + '/api/pair', { method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Code': 'incorrect' } });
  assert.equal(denied.status, 401);
  const mobileCookie = await pair(mobile, state.invitation.code);
  const remoteState = await (await fetch(mobile + '/api/state', { headers: { cookie: mobileCookie } })).json();
  assert.equal(remoteState.invitation, null);
  const stop = await fetch(mobile + '/api/stop', { method: 'POST', headers: { cookie: mobileCookie, 'X-Voisin': '1' } });
  assert.equal(stop.status, 403);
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

async function waitUntil(check) {
  for (let i = 0; i < 80; i++) { if (await check()) return; await delay(25); }
  assert.fail('Network transition was not observed.');
}

test('login before DHCP, stale probes and rapid network changes keep the same host alive', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'voisin-login-'));
  const ip = '127.0.0.2';
  const lan = { address: ip, netmask: '255.0.0.0' };
  let report, resolveSelection, discoveries = 0;
  let select = () => undefined;
  const app = await startServer({
    directory, pairingDirectory: path.join(directory, '.test-config'), port: 0,
    selectInterface: () => select(),
    monitor(notify) { report = notify; notify([ip], 'Starting'); return () => {}; },
    discoverPeers() { discoveries++; return () => {}; },
  });
  t.after(async () => { await app.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const host = { cookie: await pair(app.pcUrl) };
  const tray = async () => (await fetch(app.pcUrl + '/api/tray', { headers: host })).json();
  assert.deepEqual(await tray(), { invitation: null });
  select = () => new Promise(resolve => { resolveSelection = resolve; });
  report([ip], 'Private');
  await waitUntil(() => resolveSelection);
  report([], 'Public');
  resolveSelection(lan);
  select = () => lan;
  report(['192.168.10.8'], 'Other network');
  await delay(50);
  assert.equal(discoveries, 0);
  assert.equal(app.lanUrl, undefined);
  report([ip], 'Private');
  await waitUntil(() => app.lanUrl);
  const first = await tray();
  assert.deepEqual(Object.keys(first), ['invitation']);
  const guest = { cookie: await pair(app.lanUrl, first.invitation.code) };
  assert.equal((await fetch(app.lanUrl + '/api/tray', { headers: guest })).status, 403);
  report([], 'Public');
  report([ip], 'Private');
  await waitUntil(() => discoveries === 2);
  assert.equal((await fetch(app.lanUrl + '/api/state', { headers: guest })).status, 401);
  assert.equal((await tray()).invitation.url, app.lanUrl);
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
