// Uses existing MRR spectator chat as the storage rendezvous channel. Hidden presence messages are discovery hints, not trusted identities or media data.

export const PROTOCOL = 'rt2-storage/4';
const peerPattern = /^(12D3KooW|Qm)[a-zA-Z0-9]{30,65}$/;
export const validPeer = (p) => typeof p === 'string' && peerPattern.test(p);
// Exclude loopback, private, carrier-grade NAT, multicast and special-use IPv4 addresses from public announcements.
export function publicIPv4(value) {
  if (typeof value !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return false;
  const [a, b, c, d] = value.split('.').map(Number);
  if ([a, b, c, d].some((x) => x < 0 || x > 255) || a === 0 || a === 10 || a === 127 || a >= 224)
    return false;
  if (
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  )
    return false;
  if (
    (a === 192 && ((b === 0 && [0, 2].includes(c)) || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  )
    return false;
  return true;
}
// Validate bounded versioned announcements and restrict peer addresses to expected libp2p transports.
export function parsePresence(text) {
  if (typeof text !== 'string' || text.length > 4000) return null;
  let m;
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    m?.p !== PROTOCOL ||
    !validPeer(m.peer) ||
    typeof m.node !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,80}$/.test(m.node) ||
    !Array.isArray(m.a) ||
    m.a.length > 4
  )
    return null;
  if (
    !Number.isFinite(m.free) ||
    m.free < 0 ||
    m.free > 1e16 ||
    typeof m.name !== 'string' ||
    m.name.length > 80
  )
    return null;
  const a = m.a.filter((v) => {
    if (typeof v !== 'string' || v.length > 250 || !v.endsWith('/p2p/' + m.peer)) return false;
    // Permit only the transports and public endpoints we actually advertise.
    // Never allow a chat message to point at local HTTP/RPC or UNIX sockets.
    const match = v.match(
      /^\/(ip4|dns4)\/([^/]+)\/(?:tcp\/(400[1-8])|udp\/(400[1-8])\/quic-v1)\/p2p\/([^/]+)(?:\/p2p-circuit\/p2p\/([^/]+))?$/,
    );
    if (!match || !validPeer(match[5]) || (match[6] && !validPeer(match[6]))) return false;
    if (match[1] === 'dns4')
      return (
        /^[a-z0-9.-]+$/i.test(match[2]) && !/^(localhost|.*\.local|.*\.localhost)$/i.test(match[2])
      );
    return publicIPv4(match[2]);
  });
  return { ...m, a, relay: m.relay === true, free: Math.floor(m.free) };
}
export class Discovery {
  constructor(onPresence, { rooms }) {
    Object.assign(this, { onPresence, rooms });
    // Old chat history is not proof that an installation is online. Only live
    // hidden bot announcements that pass validation are accepted.
    this.unsubscribe = rooms.on('chat', (room, m) => {
      if (m.hidden !== true || m.bot !== true) return;
      const p = parsePresence(m.text);
      if (p) this.onPresence(p, room.name);
    });
  }
  // Join every public MRR instance plus the rooms theaters are configured for.
  async refresh(extra = []) {
    this.rooms.want('storage', [...(await this.rooms.directory()), ...extra]);
  }
  // Publish a bounded sequence of presence messages, spaced to avoid chat rate limits.
  async publish(messages) {
    for (const room of this.rooms.ready())
      for (const msg of messages) {
        if (!(await room.send(JSON.stringify(msg), true))) break;
        await new Promise((r) => setTimeout(r, 300));
      }
  }
  status() {
    return this.rooms.status();
  }
  close() {
    this.rooms.want('storage', []);
  }
}
