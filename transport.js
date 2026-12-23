import https from 'node:https';
import { X509Certificate } from 'node:crypto';
import { createSecureContext } from 'node:tls';
import { readFile } from 'node:fs/promises';

// All three absent keeps the original trusted-LAN mode. A partial or empty
// configuration must never silently open an unencrypted network listener.
export function tlsEnvironment(env = process.env) {
  const { VOISIN_TLS_CERT:cert, VOISIN_TLS_KEY:key, VOISIN_TLS_CA:ca } = env;
  if (cert !== undefined || key !== undefined || ca !== undefined) return { cert, key, ca };
}

export async function lanTransport(config) {
  if (config === undefined) return null;
  if (![config?.cert, config?.key].every(value => typeof value === 'string' && value.trim())) {
    throw new Error('TLS requires VOISIN_TLS_CERT and VOISIN_TLS_KEY.');
  }
  try {
    const [cert, key, ca] = await Promise.all([
      readFile(config.cert), readFile(config.key),
      config.ca === undefined ? undefined : readFile(config.ca),
    ]);
    const server = { cert, key, minVersion:'TLSv1.2' };
    createSecureContext(server); // Includes a check that the key matches the certificate.
    const leaf = new X509Certificate(cert);
    if (ca) new X509Certificate(ca);
    const from = Date.parse(leaf.validFrom);
    const until = Date.parse(leaf.validTo);
    const current = () => Date.now() >= from && Date.now() < until;
    if (!current()) throw new Error();
    return {
      server, expires:until, client: { minVersion:server.minVersion, rejectUnauthorized:true, ca },
      allows: address => current() && leaf.checkIP(address) === address,
    };
  } catch {
    // Surface configuration errors locally, without including paths or key material.
    throw new Error('TLS setup failed. Check PEM files, key match, certificate dates and optional peer CA.');
  }
}

// Discovery signatures identify a peer, not the owner of its network address.
// The HTTPS client also verifies its certificate against the chosen trust roots.
// No redirects and no HTTP retry. Never send this host’s private key to a peer.
export function securePost(url, options, { headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { ...options, agent:false, method:'POST', headers, signal },
      res => resolve({ ok:res.statusCode >= 200 && res.statusCode < 300, status:res.statusCode, body:res }));
    req.once('error', reject);
    req.end(body);
  });
}

export function browserCookies(secure) {
  const prefix = secure ? '__Host-' : '';
  const session = prefix + 'voisin', device = prefix + 'voisinDevice';
  const flags = '; Path=/; HttpOnly; SameSite=Strict' + (secure ? '; Secure' : '');
  function read(header, name) {
    return (header || '').split(';').map(field => field.trim())
      .find(field => field.startsWith(name + '='))?.slice(name.length + 1);
  }
  return {
    session: header => read(header, session),
    device: header => read(header, device),
    clear: () => [session, device].map(name => name + '=' + flags + '; Max-Age=0'),
    issue: (token, id) => [session + '=' + token + flags + '; Max-Age=86400',
      device + '=' + id + flags + '; Max-Age=31536000'],
  };
}
