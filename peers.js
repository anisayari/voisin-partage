import * as fs from 'node:fs/promises';
import { securePost } from './transport.js';
import path from 'node:path';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, createHash, createHmac, timingSafeEqual } from 'node:crypto';

// Visual disambiguation only. Both hosts see the same pair of public keys;
// this mark is neither the numeric invitation nor a transfer-session number.
function pairMark(self, peer) {
  const hex = createHash('sha256').update('voisin-display-v1|' + [self, peer].sort().join('|')).digest('hex');
  const letters = [...hex.slice(0, 8)].map(digit => 'ABCDEFGHJKLMNPRT'[parseInt(digit, 16)]).join('');
  return letters.slice(0, 4) + '-' + letters.slice(4);
}

const fail = (status, message) => Object.assign(new Error(message), { status });
const keyPattern = /^[A-Za-z0-9_-]{59}$/;
const cleanName = name => typeof name === 'string' && name.trim().length > 0 && name.length <= 80 && !/[\x00-\x1f\x7f]/.test(name);
const nonce = () => randomBytes(32).toString('hex');
const encode = fields => Buffer.from(JSON.stringify(fields));
function valid(key, fields, signature) {
  if (!keyPattern.test(key) || typeof signature !== 'string' || signature.length !== 86) return false;
  try {
    const pub = createPublicKey({ key: Buffer.from(key, 'base64url'), format: 'der', type: 'spki' });
    return pub.asymmetricKeyType === 'ed25519' && verify(null, encode(fields), pub, Buffer.from(signature, 'base64url'));
  } catch { return false; }
}
async function atomic(file, data) {
  const temp = file + '.' + nonce() + '.tmp';
  try { await fs.writeFile(temp, data, { mode: 0o600 }); await fs.rename(temp, file); }
  finally { await fs.rm(temp, { force: true }); }
}
async function readIdentity(folder) {
  const filename = path.join(folder, 'identity.pem');
  try { return createPrivateKey(await fs.readFile(filename)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const { privateKey } = generateKeyPairSync('ed25519');
  const temp = filename + '.' + nonce();
  try {
    await fs.writeFile(temp, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    try { await fs.link(temp, filename); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally { await fs.rm(temp, { force: true }); }
  return createPrivateKey(await fs.readFile(filename));
}
async function readMessage(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > 4096) throw fail(413, 'Pairing message too large.');
    chunks.push(Buffer.from(chunk));
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw fail(400, 'Invalid pairing message.');
}
const pinProof = (pin, fields) => createHmac('sha256', pin).update(encode(fields)).digest('hex');
const expiring = (map, lifetime) => {
  const now = Date.now();
  for (const [key, record] of map) if (record.until <= now) map.delete(key);
  return now + lifetime;
};

export async function createPeers({ folder, name, tls, allowed, checkAttempts, checkCode, revoke }) {
  // A signed HTTPS beacon is deliberately not a legacy HTTP advertisement.
  const protocolId = tls ? 'voisin-lan-https-v1' : 'voisin-lan-v1';
  const transcript = c => [tls ? 'voisin-peer-https-v1' : 'voisin-peer-v1', c.host, c.client, c.name, c.action, c.nonce];
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  const identity = await readIdentity(folder);
  const id = createPublicKey(identity).export({ type: 'spki', format: 'der' }).toString('base64url');
  const signed = fields => sign(null, encode(fields), identity).toString('base64url');
  // A favorite enrolled over the legacy unencrypted channel is not an
  // authorization to join a subsequently configured HTTPS room (or vice versa).
  const filename = path.join(folder, tls ? 'favorites-https.json' : 'favorites.json');
  let favorites;
  try { favorites = new Map(JSON.parse(await fs.readFile(filename, 'utf8'))); }
  catch (error) { if (error.code !== 'ENOENT') throw error; favorites = new Map(); }
  const temporary = new Map(), nearby = new Map(), challenges = new Map(), tickets = new Map();
  const boots = new Map();
  let writes = Promise.resolve(), generation = 0, boot = nonce();
  const trusted = key => favorites.has(key) || temporary.has(key);
  function remember(key, label, action, epoch) {
    const task = writes.then(async () => {
      if (epoch !== generation || (action !== 'forget' && !allowed())) throw fail(409, 'The local network changed.');
      const next = new Map(favorites);
      if (action === 'favorite') next.set(key, label); else next.delete(key);
      if (favorites.has(key) || action === 'favorite') await atomic(filename, JSON.stringify([...next]));
      favorites = next;
      temporary.delete(key);
      if (action === 'once' && epoch === generation) temporary.set(key, label);
      if (action === 'forget') {
        boots.delete(key);
        revoke(key);
        for (const [ticket, record] of tickets) if (record.key === key) tickets.delete(ticket);
      }
    });
    writes = task.catch(() => {});
    return task;
  }
  function beacon(port) {
    const fields = [protocolId, id, name, port, boot, Date.now()];
    return { fields, sig: signed(fields) };
  }
  function receive(packet, address) {
    if (!allowed() || !Array.isArray(packet?.fields) || packet.fields.length !== 6) return;
    const [protocol, key, label, port, incarnation, stamp] = packet.fields;
    if (protocol !== protocolId || key === id || !cleanName(label) ||
        !Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-f0-9]{64}$/.test(incarnation) || !Number.isSafeInteger(stamp) ||
        !valid(key, packet.fields, packet.sig)) return;
    // Measure presence with our own clock; peer clocks need not agree.
    const until = expiring(nearby, 11000);
    const prev = nearby.get(key);
    if (prev && prev.stamp === stamp) return;
    const previousBoot = boots.get(key) || prev?.boot;
    if (temporary.has(key) && previousBoot && previousBoot !== incarnation) {
      temporary.delete(key); revoke(key); boots.delete(key);
    }
    if (temporary.has(key)) boots.set(key, incarnation);
    nearby.set(key, { name: label, url: (tls ? 'https://' : 'http://') + address + ':' + port, boot: incarnation, stamp, until });
  }
  function list() {
    expiring(nearby, 0);
    const visible = allowed() ? nearby : new Map();
    return [...new Set([...favorites.keys(), ...temporary.keys(), ...visible.keys()])].map(key => ({
      id: key, name: visible.get(key)?.name || favorites.get(key) || temporary.get(key), mark: pairMark(id, key),
      address: visible.has(key) ? new URL(visible.get(key).url).host : undefined, online: visible.has(key), paired: trusted(key), favorite: favorites.has(key)
    })).sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }
  async function remote(peer, endpoint, body) {
    let response;
    try {
      const url = peer.url + '/api/desktop/' + endpoint;
      const options = { headers: { 'X-Voisin': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(4500) };
      response = tls ? await securePost(url, tls, options)
        : await fetch(url, { ...options, method: 'POST', redirect: 'error' });
      const result = await readMessage(response.body);
      if (response.ok) return result;
    } catch {
      throw fail(503, tls ? 'Could not verify or reach this HTTPS computer. Check the address, certificate and peer CA.'
        : 'This computer is unreachable. Check its network and firewall.');
    }
    if (response.status === 429) throw fail(429, 'Too many attempts. Try again in a minute.');
    if (response.status === 401) throw fail(401, 'Incorrect pairing code.');
    if (response.status === 403) throw fail(403, 'Pair again using the code on the other computer.');
    throw fail(409, 'The pairing request expired. Please try again.');
  }
  async function contact(key, action, pin) {
    expiring(nearby, 0);
    const peer = nearby.get(key), epoch = generation;
    if (!allowed() || !peer) throw fail(409, 'This computer is offline.');
    if ((action === 'open' || action === 'forget') && !trusted(key)) throw fail(403, 'Pair this computer first.');
    const c = { client: id, host: key, name, action };
    const challenge = await remote(peer, 'challenge', c);
    c.nonce = challenge.nonce;
    const fields = transcript(c);
    if (!/^[0-9a-f]{64}$/.test(c.nonce) || !valid(key, fields, challenge.signature))
      throw fail(403, 'The computer identity could not be verified.');
    if (epoch !== generation || !allowed()) throw fail(409, 'The local network changed.');
    const result = await remote(peer, 'confirm', { nonce: c.nonce, signature: signed(fields),
      proof: pin ? pinProof(pin, fields) : undefined });
    if (!valid(key, [...fields, result.ticket || ''], result.signature)) throw fail(403, 'Invalid pairing response.');
    if (epoch !== generation || !allowed()) throw fail(409, 'The local network changed.');
    if (action === 'open') return { url: peer.url + '/#join=' + result.ticket };
    await remember(key, peer.name, action, epoch);
    return { ok: true };
  }
  async function handshake(route, req) {
    const epoch = generation;
    const msg = await readMessage(req);
    if (!allowed() || epoch !== generation) throw fail(403, 'Network sharing is paused.');
    const ip = req.socket.remoteAddress;
    if (route === 'challenge') {
      if (msg.host !== id || !keyPattern.test(msg.client) || msg.client === id || !cleanName(msg.name) ||
          !['once', 'favorite', 'open', 'forget'].includes(msg.action)) throw fail(400, 'Invalid pairing request.');
      checkAttempts(ip);
      const until = expiring(challenges, 15000);
      if (challenges.size >= 1024) throw fail(429, 'Please try again shortly.');
      const c = { host: id, client: msg.client, name: msg.name, action: msg.action, nonce: nonce(), ip, until };
      challenges.set(c.nonce, c);
      return { nonce: c.nonce, signature: signed(transcript(c)) };
    }
    expiring(challenges, 0);
    const c = challenges.get(msg.nonce);
    if (!c || c.ip !== ip) throw fail(409, 'Pairing request expired.');
    challenges.delete(msg.nonce);
    const fields = transcript(c);
    if (!valid(c.client, fields, msg.signature)) throw fail(403, 'Invalid computer identity.');
    let ticket = '';
    if (c.action === 'favorite' || c.action === 'once') {
      checkCode(ip, code => typeof msg.proof === 'string' && /^[a-f0-9]{64}$/.test(msg.proof) &&
        timingSafeEqual(Buffer.from(msg.proof), Buffer.from(pinProof(code, fields))));
      await remember(c.client, c.name, c.action, epoch);
    } else {
      if (!trusted(c.client)) throw fail(403, 'Pair this computer first.');
      if (c.action === 'forget') await remember(c.client, c.name, 'forget', epoch);
      else {
        ticket = nonce();
        tickets.set(ticket, { key: c.client, until: expiring(tickets, 30000) });
      }
    }
    return { ticket, signature: signed([...fields, ticket]) };
  }
  return { id, beacon, receive, list, handshake,
    async action(key, action, pin) {
      if (!keyPattern.test(key)) throw fail(400, 'Invalid computer ID.');
      if (action === 'forget') {
        try { await contact(key, action); }
        catch { await remember(key, '', 'forget', generation); }
        return { ok: true };
      }
      if ((action === 'favorite' || action === 'once') && !/^\d{8}$/.test(pin || '')) throw fail(400, 'Enter the eight-digit pairing code.');
      return contact(key, action, pin);
    },
    redeem(ticket) {
      expiring(tickets, 0);
      const record = tickets.get(ticket);
      if (!allowed() || !record || !trusted(record.key)) throw fail(403, 'Invitation expired. Open this computer again from Pair devices.');
      tickets.delete(ticket);
      return record.key;
    },
    reset() { generation++; boot = nonce(); nearby.clear(); temporary.clear(); boots.clear(); challenges.clear(); tickets.clear(); },
    settled() { return writes; }
  };
}
