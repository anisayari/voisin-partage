// All certificates and private keys are created per run and never installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { start } from '../server.js';

const ip = '127.0.0.2';
const requiresOpenSSL = spawnSync('openssl', ['version'], { windowsHide: true }).error?.code === 'ENOENT'
  ? 'OpenSSL is needed to generate disposable test certificates.' : false;
const options = { timeout: 45000, skip: requiresOpenSSL };
const post = (url, headers = {}) => fetch(url, { method: 'POST', headers: { ...headers, 'X-Voisin': '1' } });

async function lab(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'voisin-tls-'));
  const apps = new Set(), announcements = new Set();
  t.after(async () => {
    await Promise.all([...apps].map(app => app.close()));
    await fs.rm(root, {recursive: true, force: true});
  });
  async function generate(name, address = ip) {
    const cert = path.join(root, name + '.crt'), key = path.join(root, name + '.pem');
    const config = path.join(root, name + '.cnf');
    await fs.writeFile(config, [
      '[req]', 'distinguished_name=subject', 'prompt=no', 'x509_extensions=ext',
      '[subject]', 'CN=Voisin local test', '[ext]', 'basicConstraints=critical,CA:FALSE',
      'subjectAltName=IP:' + address, 'extendedKeyUsage=serverAuth',
    ].join('\n') + '\n');
    execFileSync('openssl', ['req','-newkey','rsa:2048','-x509','-days','1','-nodes',
      '-config',config,'-keyout',key,'-out',cert], {stdio:'ignore', windowsHide:true});
    return { cert, key, ca:cert };
  }
  async function launch(name, tls, extra = {}) {
    const app = await start({
      computerName:name, port:0, tls, directory:path.join(root, name, 'files'),
      pairingDirectory:path.join(root, name, 'settings'),
      selectInterface: () => ({ address:ip, netmask:'255.0.0.0' }),
      monitor: report => {
        const tick = () => report([ip], 'Private network');
        tick();
        const timer = setInterval(tick, 1000);
        return () => clearInterval(timer);
      },
      discoverPeers: peer => {
        announcements.add(peer);
        return () => announcements.delete(peer);
      },
      ...extra,
    });
    apps.add(app);
    for (const a of announcements) for (const b of announcements) b.receive(a.beacon(), ip);
    const response = await post(app.pcUrl + '/api/pair');
    const cookie = response.headers.getSetCookie()[0].split(';')[0];
    const state = async () => (await fetch(app.pcUrl + '/api/state', {headers:{cookie}})).json();
    const act = (peer, action, code = '') => post(app.pcUrl + '/api/peers/' + peer + '/' + action, {
      cookie, 'X-Voisin-Code':code,
    });
    return {app, state, act, cookie};
  }
  return {generate, launch};
}

function request(host, ca, suffix, headers = {}, body) {
  const url = host.app.lanUrl + suffix;
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      agent:false, rejectUnauthorized:true, ca, signal:AbortSignal.timeout(6000),
      headers:body === undefined ? headers : { 'X-Voisin':'1', ...headers },
      method:body === undefined ? 'GET' : 'POST',
    }, res => {
      const blocks = [];
      res.on('data', part => blocks.push(part));
      res.once('error', reject);
      res.once('end', () => resolve({
        status:res.statusCode, headers:res.headers, bytes:Buffer.concat(blocks),
        json:() => JSON.parse(Buffer.concat(blocks)),
      }));
    });
    req.once('error', reject);
    req.end(body);
  });
}

test('invalid TLS configuration is rejected before the sharing folder is opened', options, async t => {
  const {launch, generate} = await lab(t);
  const a = await generate('first'), b = await generate('other');
  for (const cfg of [{}, {cert:a.cert}, {ca:a.ca}, {key:b.key}, {...a, key:b.key},
    {...a, cert:''}, {...a, ca:''}, {...a, ca:b.key}, {...a, cert:a.key}]) {
    await assert.rejects(launch('wrong', cfg), /TLS/);
  }
});

test('a certificate for another address keeps control local without a LAN fallback', options, async t => {
  const {launch, generate} = await lab(t);
  const host = await launch('away', await generate('different', '127.0.0.3'));
  assert.equal(host.app.lanUrl, undefined);
  const snapshot = await host.state();
  assert.equal(snapshot.invitation, null);
  assert.equal(snapshot.discovery, 'paused');
  assert.match(snapshot.networkMessage, /certificate/i);
});

test('trusted HTTPS, specific origin and cookie, file, range and host revocation', options, async t => {
  const {launch, generate} = await lab(t);
  const config = await generate('correct');
  const host = await launch('Atlas', config);
  const ca = await fs.readFile(config.cert);
  const pc = host.app.pcUrl, lan = host.app.lanUrl;
  assert.ok(pc.startsWith('http://127.0.0.1:'));
  assert.ok(lan.startsWith('https://' + ip + ':'));
  const state = await host.state();
  assert.equal(state.transport, 'https');
  assert.ok(state.tlsExpires > Date.now());
  assert.equal(state.invitation.url, lan);
  await assert.rejects(request(host, undefined, '/'));
  await assert.rejects(fetch(lan.replace('https:', 'http:') + '/', {signal:AbortSignal.timeout(4000)}));
  const code = { 'X-Voisin-Code':state.invitation.code };
  assert.equal((await request(host, ca, '/api/pair', {...code, origin:lan.replace('https:', 'http:')}, '')).status, 403);
  const paired = await request(host, ca, '/api/pair', {...code, origin:lan}, '');
  assert.equal(paired.status, 200);
  const cookies = paired.headers['set-cookie'];
  assert.equal(cookies.length, 2);
  for (const cookie of cookies) {
    assert.match(cookie, /^__Host-/);
    for (const option of ['Secure','HttpOnly','Path=/','SameSite=Strict']) assert.ok(cookie.split('; ').includes(option));
    assert.doesNotMatch(cookie, /Domain=/i);
  }
  const cookie = cookies[0].split(';')[0];
  const renamed = cookie.replace('__Host-', '');
  assert.equal((await request(host, ca, '/api/state', {cookie:renamed})).status, 401);
  const read = () => request(host, ca, '/api/state', {cookie});
  const guest = (await read()).json();
  assert.equal(guest.onPC, false);
  assert.equal(guest.transport, 'https');
  assert.equal(guest.tlsExpires, undefined);
  const data = Buffer.from('sent through the test connection');
  const put = await request(host, ca, '/api/files', {
    cookie, origin:lan, 'X-Voisin-Name':'note.txt', 'X-Voisin-Recipient':guest.sessionId,
  }, data);
  assert.equal(put.status, 200);
  const route = '/f/' + put.json().id;
  assert.deepEqual((await request(host, ca, route, {cookie, range:'bytes=3-9'})).bytes, data.subarray(3,10));
  assert.deepEqual((await request(host, ca, route, {cookie})).bytes, data);
  assert.equal((await post(pc + '/api/disconnect/' + guest.sessionId, {cookie:host.cookie})).status, 200);
  assert.equal((await read()).status, 401);
  const again = await request(host, ca, '/api/pair', { 'X-Voisin-Code':(await host.state()).invitation.code }, '');
  const second = again.headers['set-cookie'][0].split(';')[0];
  const info = (await request(host, ca, '/api/state', {cookie:second})).json();
  const leave = await request(host, ca, '/api/leave', {cookie:second, 'X-Voisin-Session':info.sessionId}, '');
  assert.equal(leave.status, 200);
  for (const header of leave.headers['set-cookie']) {
    assert.match(header, /^__Host-/);
    assert.ok(header.includes('Secure') && header.includes('Max-Age=0'));
  }
  assert.equal((await request(host, ca, '/api/state', {cookie:second})).status, 401);
});

test('TLS discovery never offers an HTTP peer or sends its pairing proof to an untrusted certificate', options, async t => {
  const {launch, generate} = await lab(t);
  const left = await generate('atlas'), right = await generate('birch');
  const a = await launch('Atlas', { ...left, ca:right.cert });
  const b = await launch('Birch', { ...right, ca:left.cert });
  const c = await launch('Cedar', await generate('other-house'));
  const plain = await launch('Plain', undefined);
  const peers = (await a.state()).computers;
  assert.deepEqual(peers.map(p => p.name), ['Birch','Cedar']);
  assert.deepEqual((await plain.state()).computers, []);
  assert.equal(peers[0].address, new URL(b.app.lanUrl).host);
  const key = peers[0].id;
  assert.equal((await a.act(peers[1].id, 'once', (await c.state()).invitation.code)).status, 503);
  assert.equal((await c.state()).computers.find(p => p.name === 'Atlas').paired, false);
  assert.equal((await a.act(key, 'once', (await b.state()).invitation.code)).status, 200);
  const opened = new URL((await (await a.act(key, 'open')).json()).url);
  assert.equal(opened.origin, b.app.lanUrl);
  const ca = await fs.readFile(right.cert);
  const redeem = () => request(b, ca, '/api/desktop/join', {'X-Voisin-Ticket':opened.hash.slice(6)}, '');
  const guest = await redeem();
  assert.equal(guest.status, 200);
  assert.equal((await redeem()).status, 403);
  const cookie = guest.headers['set-cookie'][0].split(';')[0];
  assert.equal((await request(b, ca, '/api/state', {cookie})).status, 200);
  assert.equal((await a.act(key, 'forget')).status, 200);
  assert.equal((await request(b, ca, '/api/state', {cookie})).status, 401);
});

test('certificate settings are all-or-nothing, including empty environment values', async () => {
  const {tlsEnvironment, lanTransport} = await import('../transport.js');
  assert.equal(await lanTransport(tlsEnvironment({})), null);
  for (const env of [{ VOISIN_TLS_CERT:'' },{ VOISIN_TLS_CA:'root' },{ VOISIN_TLS_KEY:'' }]) {
    await assert.rejects(lanTransport(tlsEnvironment(env)), /TLS requires/);
  }
  assert.deepEqual(tlsEnvironment({ VOISIN_TLS_CERT:'leaf', VOISIN_TLS_KEY:'host', VOISIN_TLS_CA:'root' }),
    { cert:'leaf', key:'host', ca:'root' });
});

test('an HTTP favorite must be explicitly paired again before its first HTTPS exchange', options, async t => {
  const {launch, generate} = await lab(t);
  let a = await launch('Host', undefined);
  let b = await launch('Guest', undefined);
  const old = (await a.state()).computers[0].id;
  assert.equal((await a.act(old, 'favorite', (await b.state()).invitation.code)).status, 200);
  await a.app.close();
  await b.app.close();
  const tls = await generate('private');
  a = await launch('Host', tls);
  b = await launch('Guest', tls);
  const peer = (await a.state()).computers[0];
  assert.equal(peer.id, old);
  assert.equal(peer.paired, false);
  assert.equal((await a.act(old, 'open')).status, 403);
  assert.equal((await a.act(old, 'favorite', (await b.state()).invitation.code)).status, 200);
  assert.equal((await b.state()).computers[0].favorite, true);
  await a.app.close();
  a = await launch('Host', tls);
  assert.equal((await a.state()).computers[0].favorite, true);
  assert.equal((await a.act(old, 'forget')).status, 200);
  assert.equal((await b.state()).computers[0].favorite, false);
});
