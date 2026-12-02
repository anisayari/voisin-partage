import dgram from 'node:dgram';
import { isIPv4 } from 'node:net';

const group = '239.255.47.83';
const discoveryPort = 47831;
const number = address => address.split('.').reduce((n, octet) => (n << 8) | Number(octet), 0);

export function discover({ lan, beacon, receive, allowed, unavailable }) {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const sender = dgram.createSocket('udp4');
  let closed = false, timer;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    try { socket.close(); } catch { /* The socket may have failed to bind. */ }
    try { sender.close(); } catch { /* The sender may not have bound yet. */ }
  };
  const fail = () => { if (!closed) { close(); unavailable(); } };
  socket.on('error', fail);
  sender.on('error', fail);
  socket.on('message', (data, source) => {
    if (closed || !allowed() || data.length > 1024 || !isIPv4(source.address)) return;
    const mask = number(lan.netmask);
    if ((number(source.address) & mask) !== (number(lan.address) & mask)) return;
    try { receive(JSON.parse(data), source.address); } catch { /* Ignore unrelated LAN traffic. */ }
  });
  socket.bind(discoveryPort, '0.0.0.0', () => {
    if (closed) return;
    try {
      socket.addMembership(group, lan.address);
      sender.bind(0, lan.address, () => {
        if (closed) return;
        try {
          sender.setMulticastInterface(lan.address);
          sender.setMulticastTTL(1);
          const announce = () => {
            if (allowed()) sender.send(Buffer.from(JSON.stringify(beacon())), discoveryPort, group, error => { if (error) fail(); });
          };
          announce();
          timer = setInterval(announce, 3000);
        } catch { fail(); }
      });
    } catch { fail(); }
  });
  return close;
}
