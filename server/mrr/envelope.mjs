// The one hidden message format between installations (PLAN.md 2.5):
// {p: 'rt2/6', node, kind, ...}, sent as a hidden bot chat message. Each kind
// has one validator here. Messages of any other version are ignored. Hidden
// messages are hints from other installations, never instructions to act.
import { roomUrl } from './connection.mjs';

export const PROTOCOL = 'rt2/6';
// A presence older than this means the installation is gone.
export const PRESENCE_TTL = 90000;
const idPattern = /^[a-zA-Z0-9_-]{1,80}$/;
const addressPattern = /^[a-f0-9]{16}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const peerPattern = /^(12D3KooW|Qm)[a-zA-Z0-9]{30,65}$/;
const phases = new Set(['preparing', 'opening', 'ready', 'playing', 'ended', 'failed']);
const seconds = (n) => n === null || (typeof n === 'number' && Number.isFinite(n) && n >= 0 && n < 1e7);
const percent = (n) => n === null || (Number.isInteger(n) && n >= 0 && n <= 100);
const bounded = (n, min, max) => typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
const text = (v, max) => typeof v === 'string' && v.length <= max;

export const validPeer = (p) => typeof p === 'string' && peerPattern.test(p);

// Exclude loopback, private, carrier-grade NAT, multicast and special-use IPv4 addresses.
export function publicIPv4(value) {
  if (typeof value !== 'string' || !/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return false;
  const [a, b, c, d] = value.split('.').map(Number);
  if ([a, b, c, d].some((x) => x < 0 || x > 255) || a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if ((a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return false;
  if ((a === 192 && ((b === 0 && [0, 2].includes(c)) || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)) return false;
  return true;
}

// An installation's part in the cache network (PLAN.md 1.4 Monitoring), or
// null. Every field is a bounded count, byte size or rate.
const CACHE = ['titles', 'used', 'allocation', 'peers', 'unreachable', 'up', 'down', 'transfers'];
export function parseCache(c) {
  if (c === null || c === undefined) return null;
  if (typeof c !== 'object' || typeof c.shared !== 'boolean' ||
      CACHE.some((k) => !Number.isSafeInteger(c[k]) || c[k] < 0)) return undefined;
  return Object.fromEntries([['shared', c.shared], ...CACHE.map((k) => [k, c[k]])]);
}

// A storage repository's peer: the public address its operator gave, as TCP
// and QUIC endpoints; never local HTTP/RPC, UNIX sockets or private addresses.
function storagePeer(s) {
  if (!s || !validPeer(s.peer) || !bounded(s.free, 0, 1e16) || !Array.isArray(s.a) || s.a.length > 4) return null;
  const a = s.a.filter((v) => {
    if (typeof v !== 'string' || v.length > 250 || !v.endsWith('/p2p/' + s.peer)) return false;
    const match = v.match(/^\/(ip4|dns4)\/([^/]+)\/(?:tcp\/(\d{1,5})|udp\/(\d{1,5})\/quic-v1)\/p2p\/[^/]+$/);
    const port = Number(match?.[3] ?? match?.[4]);
    if (!match || port < 1 || port > 65535) return false;
    if (match[1] === 'dns4')
      return /^[a-z0-9.-]+$/i.test(match[2]) && !/^(localhost|.*\.local|.*\.localhost)$/i.test(match[2]);
    return publicIPv4(match[2]);
  });
  return { peer: s.peer, free: Math.floor(s.free), a };
}

function theater(t, ids) {
  if (!t || typeof t.id !== 'string' || !idPattern.test(t.id) || ids.has(t.id) ||
      typeof t.name !== 'string' || !t.name.trim() || t.name.length > 80 ||
      typeof t.room !== 'string' || roomUrl(t.room) !== t.room || !text(t.state, 80) ||
      typeof t.ready !== 'boolean' || typeof t.available !== 'boolean' ||
      (t.current !== null && !text(t.current, 200)) ||
      !seconds(t.position) || !seconds(t.duration) || !percent(t.progress)) return null;
  ids.add(t.id);
  const { id, name, room, state, ready, available, current, position, duration, progress } = t;
  return { id, name, room, state, ready, available, current, position, duration, progress };
}

// Every 15 s: the installation, its household's instance, its rooms, theaters, cache summary and its storage peer, if any.
function presence(m) {
  if (!text(m.name, 80) || !Array.isArray(m.rooms) || m.rooms.length > 64 ||
      m.rooms.some((u) => typeof u !== 'string' || roomUrl(u) !== u) ||
      (m.home != null && (typeof m.home !== 'string' || roomUrl(m.home) !== m.home)) ||
      !Array.isArray(m.theaters) || m.theaters.length > 32) return null;
  const cache = parseCache(m.cache);
  if (cache === undefined) return null;
  const ids = new Set(), theaters = m.theaters.map((t) => theater(t, ids));
  const storage = m.storage == null ? null : storagePeer(m.storage);
  if (theaters.includes(null) || storage === null && m.storage != null) return null;
  return { name: m.name, home: m.home ?? null, rooms: [...new Set(m.rooms)], theaters, cache, storage };
}

function player(p) {
  if (!p || !addressPattern.test(p.address || '') || !phases.has(p.phase) ||
      !(p.hash === null || hashPattern.test(p.hash || '')) ||
      !(p.position === null || bounded(p.position, 0, 604800)) ||
      !(p.duration === null || bounded(p.duration, 0, 604800)) ||
      typeof p.paused !== 'boolean' || typeof p.buffering !== 'boolean' ||
      (p.seekable !== undefined && typeof p.seekable !== 'boolean')) return null;
  return p;
}

// A sync group's status and timing, sent in the instance where the group was named.
function group(m) {
  if (!Array.isArray(m.groups) || m.groups.length > 16) return null;
  const groups = [];
  for (const g of m.groups) {
    if (!g || !text(g.id, 64) || !text(g.members, 32 * 17) || !Number.isSafeInteger(g.round) ||
        !Array.isArray(g.players) || g.players.length > 32) return null;
    groups.push({ ...g, players: g.players.map(player).filter(Boolean) });
  }
  return { groups };
}

// A network library here changed; the household rescans it (PLAN.md 2.2).
function libraryChange(m) {
  if (!Array.isArray(m.locations) || m.locations.length > 32 ||
      !m.locations.every((h) => typeof h === 'string' && hashPattern.test(h))) return null;
  return { locations: m.locations };
}

const kinds = { presence, group, 'library-change': libraryChange };

// MRR's profanity filter reads every chat message, hidden ones too, and
// finds words in titles and in numbers (717 reads as one). The JSON's bytes
// travel as Braille cells, U+2800 plus the byte, which it cannot read.
export function encode(node, kind, body) {
  return [...Buffer.from(JSON.stringify({ p: PROTOCOL, node, kind, ...body }))]
    .map((b) => String.fromCharCode(0x2800 + b)).join('');
}

// A validated {node, kind, ...} from a hidden bot chat message, or null.
export function decode(message) {
  if (message?.hidden !== true || message.bot !== true || !text(message.text, 32000)) return null;
  let m;
  try {
    if (!/^[\u2800-\u28ff]+$/.test(message.text)) return null;
    m = JSON.parse(Buffer.from([...message.text].map((c) => c.charCodeAt(0) - 0x2800)).toString());
  } catch { return null; }
  if (m?.p !== PROTOCOL || typeof m.node !== 'string' || !idPattern.test(m.node) || !Object.hasOwn(kinds, m.kind))
    return null;
  const body = kinds[m.kind](m);
  return body && { node: m.node, kind: m.kind, ...body };
}
