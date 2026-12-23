import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { start } from '../server.js';

test('discovers and pairs multiple hosts, persists only favorites, and revokes peer sessions', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'voisin-computers-'));
  const hosts = new Map(), announcements = new Set();
  const ip = '127.0.0.2';
  function broadcast() {
    for (const a of announcements) for (const b of announcements) b.receive(a.beacon(), ip);
  }
  async function launch(name) {
    const app = await start({ computerName: name, directory: path.join(root, name, 'files'),
      pairingDirectory: path.join(root, name, 'config'), port: 0,
      selectInterface: () => ({ address: ip, netmask: '255.0.0.0' }),
      monitor: report => {
        const tick = () => report([ip], 'Private'); tick();
        const timer = setInterval(tick, 1000); return () => clearInterval(timer);
      },
      discoverPeers: options => {
        announcements.add(options); broadcast(); return () => announcements.delete(options);
      }
    });
    const session = await fetch(app.pcUrl + '/api/pair', { method: 'POST', headers: { 'X-Voisin': '1' } });
    const headers = { 'X-Voisin': '1', cookie: session.headers.getSetCookie()[0].split(';')[0] };
    const host = { ...app, headers, state: async () => (await fetch(app.pcUrl + '/api/state', { headers })).json() };
    hosts.set(name, host); broadcast(); return host;
  }
  t.after(async () => { await Promise.all([...hosts.values()].map(host => host.close())); await fs.rm(root, { recursive: true, force: true }); });
  let a = await launch('Atlas'), b = await launch('Birch');
  const c = await launch('Cedar');
  const peer = async (host, name) => (await host.state()).computers.find(item => item.name === name);
  const act = async (host, target, action, code = '') => fetch(host.pcUrl + '/api/peers/' + target.id + '/' + action, {
    method: 'POST', headers: { ...host.headers, 'X-Voisin-Code': code }
  });
  assert.deepEqual((await a.state()).computers.map(item => item.name), ['Birch', 'Cedar']);
  const birch = await peer(a, 'Birch'), cedar = await peer(a, 'Cedar');
  assert.equal((await a.state()).computerName, 'Atlas');
  assert.match(birch.mark, /^[A-Z]{4}-[A-Z]{4}$/);
  assert.equal(birch.mark, (await peer(b, 'Atlas')).mark);
  assert.notEqual(birch.mark, cedar.mark);
  assert.equal((await act(a, birch, 'open')).status, 403);
  const pin = (await b.state()).invitation.code;
  const bad = pin === '00000000' ? '00000001' : '00000000';
  assert.equal((await act(a, birch, 'favorite', bad)).status, 401);
  assert.equal((await act(a, birch, 'favorite', pin)).status, 200);
  assert.equal((await act(a, cedar, 'once', (await c.state()).invitation.code)).status, 200);
  assert.equal((await peer(b, 'Atlas')).favorite, true);
  assert.equal((await peer(c, 'Atlas')).paired, true);
  assert.equal((await peer(c, 'Atlas')).favorite, false);
  const open = async (from, target) => {
    const response = await act(from, target, 'open');
    assert.equal(response.status, 200);
    const url = new URL((await response.json()).url);
    return () => fetch(url.origin + '/api/desktop/join', {
      method: 'POST', headers: { 'X-Voisin': '1', 'X-Voisin-Ticket': url.hash.slice(6) }
    });
  };
  assert.equal((await (await open(c, await peer(c, 'Atlas')))()).status, 200);
  await a.close(); await b.close();
  b = await launch('Birch'); a = await launch('Atlas'); broadcast();
  assert.equal((await peer(a, 'Birch')).id, birch.id);
  assert.equal((await peer(a, 'Birch')).mark, birch.mark);
  assert.equal((await peer(a, 'Birch')).favorite, true);
  assert.equal((await peer(a, 'Cedar')).paired, false);
  assert.equal((await peer(c, 'Atlas')).paired, false);
  const redeem = await open(a, birch);
  const joined = await redeem(); assert.equal(joined.status, 200);
  assert.equal((await redeem()).status, 403);
  const guest = { 'X-Voisin': '1', cookie: joined.headers.getSetCookie()[0].split(';')[0] };
  const guestState = await (await fetch(b.lanUrl + '/api/state', { headers: guest })).json();
  assert.equal(guestState.onPC, false); assert.equal(guestState.computers, undefined);
  assert.equal(guestState.computerName, undefined);
  assert.equal((await fetch(b.lanUrl + '/api/peers/' + cedar.id + '/open', { method: 'POST', headers: guest })).status, 403);
  const file = await fetch(b.lanUrl + '/api/files', {
    method: 'POST', body: 'from Atlas', headers: { ...guest, 'X-Voisin-Name': 'hello.txt' }
  });
  assert.equal(file.status, 200); assert.equal((await b.state()).files[0].name, 'hello.txt');
  assert.equal((await act(a, birch, 'forget')).status, 200);
  assert.equal((await peer(b, 'Atlas')).paired, false);
  assert.equal((await fetch(b.lanUrl + '/api/state', { headers: guest })).status, 401);
});
