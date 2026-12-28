// Theater names and addresses, and the directory's question about naming.

import { createHash } from 'node:crypto';
import { resolveTheaters } from '../../chat/resolve.mjs';

export const HEARTBEAT = 15000,
  SETTLE = 18000;

const slug = (name) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 30) || 'theater';

// A short address that survives renames.
export function theaterAddress(node, id) {
  return createHash('sha256')
    .update(node + ':' + id)
    .digest('hex')
    .slice(0, 16);
}

export function theaterHandle(node, id, name) {
  return slug(name) + '-' + theaterAddress(node, id);
}

// Preparation progress as a whole percent, when a transfer reports bytes.
export const fold = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase();

export const groupCommands = new Set([
  'play',
  'q',
  'youtube',
  'pause',
  'resume',
  'skip',
  'seek',
  'shuffle',
]);

export const QUESTION = 120000;

// Complete an open question with a reply that is only an answer: a theater, a
// list or "all"; "yes" to a close title; one of the folders offered.
export function answer(asked, text, room, entries) {
  const value = text.trim().replace(/[?!.]+$/, '');
  if (asked.kind === 'theater') {
    const targets = resolveTheaters(value, room, entries, { spelling: true });
    return targets.length && !targets.ambiguous
      ? { ...asked.parsed, targets, named: true, destination: value }
      : null;
  }
  if (asked.kind === 'close')
    return /^(yes|y|yeah|yep)$/i.test(value) ? { ...asked.parsed, q: asked.choice } : null;
  const lower = value.toLowerCase(),
    choices = asked.choices || [];
  const exact = choices.filter((c) => c.toLowerCase() === lower);
  const picked = exact.length ? exact : choices.filter((c) => c.toLowerCase().includes(lower));
  if (!value || picked.length !== 1) return null;
  const names = asked.parsed.q
    .replace(/^folders /, '')
    .split(' and ')
    .map((n) => (n === asked.folder ? picked[0] : n));
  return { ...asked.parsed, q: 'folders ' + names.join(' and ') };
}

// The shortest name that identifies a theater from this room.
export function displayName(t, entries, room) {
  const unique =
    entries.filter((x) => x.room === t.room && fold(x.name) === fold(t.name)).length === 1;
  return (unique ? t.name : t.handle) + (t.room !== room ? ' at ' + new URL(t.room).host : '');
}
