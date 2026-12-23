// Hidden messages between installations (PLAN.md 2.5): {p, node, kind, ...}
// as JSON in a hidden bot chat message. Other versions are ignored.

export const PROTOCOL = 'rt2/6';
// A presence older than this means the installation is gone.
export const PRESENCE_TTL = 90000;
const KINDS = ['presence', 'group', 'library-change'];

export function encode(node, kind, body) {
  return JSON.stringify({ p: PROTOCOL, node, kind, ...body });
}

// {node, kind, ...} from a hidden bot chat message of this version, or null.
export function decode(message) {
  if (!message?.hidden || !message.bot) return null;
  try {
    const m = JSON.parse(message.text);
    return m?.p === PROTOCOL && typeof m.node === 'string' && KINDS.includes(m.kind) ? m : null;
  } catch {
    return null;
  }
}
