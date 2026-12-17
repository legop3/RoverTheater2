// Uses existing MRR spectator chat as the storage rendezvous channel. Hidden presence messages are discovery hints, not trusted identities or media data.

import { io } from 'socket.io-client';
// Existing MRR instance directory is the rendezvous entry point.
export const DIRECTORY =
  'https://raw.githubusercontent.com/legop3/multi-roomba-rover-instance-directory/refs/heads/main/directory.json';
export const PROTOCOL = 'rt2-storage/3';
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
  // Allow dependency injection for the isolated network acceptance tests.
  constructor(onPresence, { connect = io, fetcher = fetch } = {}) {
    this.onPresence = onPresence;
    this.connect = connect;
    this.fetcher = fetcher;
    this.sockets = new Map();
    this.last = 0;
    this.error = null;
    this.directory = [];
  }
  // Refresh known room URLs and connect missing spectators, retaining currently desired connections.
  async refresh(extra = []) {
    if (Date.now() - this.last > 300000 || !this.last) {
      this.last = Date.now();
      try {
        const r = await this.fetcher(DIRECTORY, { signal: AbortSignal.timeout(15000) });
        if (!r.ok) throw Error('Directory HTTP ' + r.status);
        const list = await r.json();
        if (!Array.isArray(list)) throw Error('Invalid directory');
        this.directory = list.map((x) => x.url);
        this.error = null;
      } catch (e) {
        this.error = e.message;
      }
    }
    const urls = new Set(
      [...this.directory, ...extra]
        .flatMap((v) => {
          try {
            const u = new URL(v);
            return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password
              ? [u.origin]
              : [];
          } catch {
            return [];
          }
        })
        .slice(0, 64),
    );
    for (const [url, s] of this.sockets)
      if (!urls.has(url)) {
        s.disconnect();
        this.sockets.delete(url);
      }
    for (const url of urls)
      if (!this.sockets.has(url)) {
        const s = this.connect(url, { transports: ['websocket', 'polling'], timeout: 10000 });
        this.sockets.set(url, s);
        s.rtReady = false;
        const ack = (event, data) =>
          new Promise((ok, no) =>
            s
              .timeout(8000)
              .emit(event, data, (e, r = {}) => (e || r.error ? no(e || Error(r.error)) : ok())),
          );
        s.on('connect', async () => {
          try {
            await ack('nickname:set', { nickname: 'RoverTheater2 storage' });
            await ack('session:setRole', { role: 'spectator' });
            s.rtReady = s.connected;
            s.rtError = null;
          } catch (e) {
            s.rtError = e.message;
          }
        });
        s.on('disconnect', () => {
          s.rtReady = false;
        });
        s.on('connect_error', (e) => {
          s.rtError = e.message;
        });
        // Process only live hidden bot messages that pass protocol validation.
        const receive = (m) => {
          if (m?.hidden !== true || m?.bot !== true) return;
          const p = parsePresence(m.text);
          if (p) this.onPresence(p, url);
        };
        s.on('chat:message', receive);
        // Old chat history is not proof that an installation is online. Only
        // live announcements are accepted, with periodic refresh from peers.
      }
  }
  // Publish a bounded sequence of presence messages to ready rooms, with spacing to avoid chat bursts.
  async publish(messages) {
    for (const s of this.sockets.values())
      if (s.rtReady) {
        for (const msg of messages) {
          const text = JSON.stringify(msg);
          try {
            await new Promise((ok, no) =>
              s
                .timeout(8000)
                .emit('chat:send', { text, hidden: true, bot: true }, (e, r = {}) =>
                  e || r.error ? no(e || Error(r.error)) : ok(),
                ),
            );
            s.rtError = null;
          } catch (e) {
            s.rtError = e.message;
            break;
          }
          // Avoid bursts against MRR chat rate limiting.
          await new Promise((r) => setTimeout(r, 300));
        }
      }
  }
  // Return room handshake and discovery errors for diagnostics.
  status() {
    return {
      error: this.error,
      instances: [...this.sockets].map(([url, s]) => ({
        url,
        connected: !!s.rtReady,
        error: s.rtError || null,
      })),
    };
  }
  // Disconnect all rendezvous spectators.
  close() {
    for (const s of this.sockets.values()) s.disconnect();
    this.sockets.clear();
    this.last = 0;
  }
}
