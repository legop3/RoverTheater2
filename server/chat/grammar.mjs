// The chat language (PLAN.md 1.7). One command table drives the parser and the
// help text, so help cannot drift from what the parser accepts.
//
// A message is a command only if all of it parses: it starts with a command,
// a shortcut, a theater name or "all", and every other word belongs to the
// argument, a destination ("on bravo") or the filler words this, it and the.
// Anything else is ordinary chat and is ignored.

// arg: none | title | text | folders | time | topic | scope
export const COMMANDS = [
  { id: 'play', cmd: 'play', natural: ['play'], short: 'p', arg: 'title', about: 'Play now', mutates: true },
  { id: 'queue', cmd: 'q', natural: ['queue'], short: 'q', arg: 'title', about: 'Add to the queue', mutates: true },
  { id: 'list', cmd: 'q', natural: ['queue', "what's next", 'whats next'], short: 'q', arg: 'none', about: 'Show the queue' },
  { id: 'play-folder', cmd: 'play', natural: ['play folder', 'play folders'], short: 'pf', arg: 'folders',
    about: 'Shuffle folders and play', mutates: true },
  { id: 'queue-folder', cmd: 'q', natural: ['queue folder', 'queue folders'], short: 'qf', arg: 'folders',
    about: 'Shuffle folders into the queue', mutates: true },
  { id: 'skip', cmd: 'skip', natural: ['skip'], short: 's', arg: 'none', about: 'Skip', mutates: true },
  { id: 'pause', cmd: 'pause', natural: ['pause'], short: 'pa', arg: 'none', about: 'Pause', mutates: true },
  { id: 'resume', cmd: 'resume', natural: ['resume'], short: 'r', arg: 'none', about: 'Resume', mutates: true },
  { id: 'seek', cmd: 'seek', natural: ['seek'], short: 'sk', arg: 'time', about: 'Jump to a position', mutates: true },
  { id: 'shuffle', cmd: 'shuffle', natural: ['shuffle'], short: 'sh', arg: 'none',
    about: 'Random autoplay; leaves a group', mutates: true },
  { id: 'now', cmd: 'now', natural: ['now playing', "what's playing", 'whats playing'], short: 'n', arg: 'none',
    about: 'What is playing' },
  { id: 'find', cmd: 'find', natural: ['find'], short: 'f', arg: 'text', about: 'Search the library' },
  { id: 'youtube', cmd: 'youtube', natural: [], short: 'yt', arg: 'text', about: 'Play a YouTube search or link, skipping the library', mutates: true },
  { id: 'streams', cmd: 'streams', natural: ['streams'], short: 'st', arg: 'none', about: 'List live streams' },
  { id: 'theaters', cmd: 'theaters', natural: ['theaters'], short: 'th', arg: 'scope',
    about: 'List theaters here, or everywhere with "all"' },
  { id: 'contribute', cmd: 'contribute', natural: ['contribute'], short: null, arg: 'none', about: 'Where to upload media' },
  { id: 'help', cmd: 'help', natural: ['help'], short: 'h', arg: 'topic', about: 'Help, or help for one command' },
];

const FILLER = new Set(['this', 'it', 'the']);
const fold = (s) => s.toLowerCase().replace(/[’`]/g, "'");

// Phrases sorted longest first so "play folder" wins over "play".
const PHRASES = COMMANDS.flatMap((c) => [
  ...c.natural.map((p) => ({ words: p.split(' '), command: c })),
  ...(c.short ? [{ words: [c.short], command: c }] : []),
]).sort((a, b) => b.words.length - a.words.length);

function phraseAt(tokens, start) {
  const found = [];
  for (const p of PHRASES)
    if (p.words.every((w, i) => fold(tokens[start + i] ?? '') === w)) {
      if (found.length && found[0].words.length > p.words.length) break;
      found.push(p);
    }
  return found;
}

// Accept seconds or MM:SS / HH:MM:SS.
export function parseSeekTime(value) {
  if (typeof value !== 'string' || !/^\d{1,6}(?::\d{2}){0,2}$/.test(value.trim()))
    throw Error('Enter a playback position in seconds or MM:SS');
  const parts = value.trim().split(':').map(Number);
  if (parts.slice(1).some((n) => n >= 60)) throw Error('Invalid playback position');
  const seconds = parts.reduce((sum, n) => sum * 60 + n, 0);
  if (seconds > 604800) throw Error('Playback position is too large');
  return seconds;
}

export function topicCommand(topic) {
  const t = fold(topic.trim());
  return COMMANDS.find((c) => c.short === t || c.natural.includes(t) || c.id === t) ?? null;
}

// Validate the words after the command. Returns the argument text, or null if
// the message is not a command after all.
function argument(command, words) {
  const text = words.join(' ').trim();
  switch (command.arg) {
    case 'none': return words.every((w) => FILLER.has(fold(w))) ? '' : null;
    case 'title': case 'text': return text ? text.replace(/^"(.*)"$/s, '$1') : null;
    case 'folders': {
      const names = text.split(/\s*,\s*|\s+and\s+/i).filter(Boolean);
      return names.length ? 'folders ' + names.join(' and ') : null;
    }
    case 'time':
      try { parseSeekTime(text); return text; } catch { return null; }
    case 'topic': return !text || topicCommand(text) ? text : null;
    case 'scope': return !text || fold(text) === 'all' ? fold(text) : null;
  }
  return null;
}

// Parse one chat message. resolve(name, { spelling }) returns the theaters a
// name refers to (one, several for "all" or a list, or none). It is called only
// where the grammar expects a theater name.
//
// Returns null for ordinary chat, otherwise
//   { id, cmd, q, mutates, targets, named, destination }
// where targets is null when the message named no theater.
export function parse(text, resolve) {
  if (typeof text !== 'string' || text.length > 2000) return null;
  const tokens = text.trim().replace(/[?!.]+$/, '').split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;

  // Leading destination: "bravo play ocean", "br p ocean", "all skip".
  const starts = [{ at: 0, targets: null, destination: null }];
  for (let k = 1; k <= Math.min(4, tokens.length - 1); k++) {
    if (!phraseAt(tokens, k).length) continue;
    const name = tokens.slice(0, k).join(' ');
    const targets = resolve(name, { spelling: false });
    if (targets?.length) starts.push({ at: k, targets, destination: name });
  }

  for (const start of starts.reverse()) {
    const readings = phraseAt(tokens, start.at).map(({ command, words }) => ({
      rest: tokens.slice(start.at + words.length),
      read: (words, targets, destination) => {
        const q = argument(command, words);
        return q === null ? null : { id: command.id, cmd: command.cmd, q, mutates: !!command.mutates,
          targets, named: !!targets, destination };
      },
    }));
    // Trailing destination first, in every reading: "queue on bravo" shows
    // bravo's queue rather than queueing a title "on bravo". A suffix that is
    // not a theater stays part of the title.
    if (!start.targets) {
      for (const { rest, read } of readings)
        for (let i = rest.length - 2; i >= 0; i--) {
          if (fold(rest[i]) !== 'on') continue;
          const name = rest.slice(i + 1).join(' ');
          const targets = resolve(name, { spelling: true });
          const found = targets?.length && read(rest.slice(0, i), targets, name);
          if (found) return found;
        }
    }
    for (const { rest, read } of readings) {
      const found = read(rest, start.targets, start.destination);
      if (found) return found;
    }
  }
  return null;
}

const name = (c) => c.natural[0] ?? c.short;
const usage = (c) => name(c) + ({ title: ' <title or link>', text: ' <text>', folders: ' <folder>, <folder>',
  time: ' <mm:ss>', topic: ' <command>', scope: ' [all]', none: '' })[c.arg];
const shortUsage = (c) => c.short && c.short + ({ title: ' <title>', text: ' <text>', folders: ' <a>, <b>',
  time: ' <mm:ss>', topic: ' <cmd>', scope: ' [all]', none: '' })[c.arg];

// examples: { theater, other, title, folder } built from real names in the room.
export function help(topic = '', examples = {}) {
  const theater = examples.theater || 'bravo', title = examples.title || 'ocean';
  const short = theater.split(/\s+/)[0].slice(0, 2).toLowerCase();
  if (topic) {
    const c = topicCommand(topic);
    if (!c) return null;
    const arg = { title, text: title, folders: examples.folder || 'Movies', time: '1:30', topic: 'play', scope: 'all', none: '' }[c.arg];
    const tail = arg ? ' ' + arg : '';
    const lines = [name(c) + ': ' + c.about + (c.arg === 'title'
      ? '. A link plays as given. A title not in the library plays the top YouTube result.' : '')];
    if (c.natural.length) lines.push('Say: ' + c.natural.map((n) => n + (c.arg === 'none' ? '' : ' ' + (arg || '')).trimEnd()).join(' | '));
    if (c.short && c.natural.length) lines.push('Short: ' + c.short + tail);
    if (c.mutates) lines.push('On one theater: ' + name(c) + tail + ' on ' + theater +
      (c.short ? ' | ' + short + ' ' + c.short + tail : ''), 'On every theater here, in sync: all ' + name(c) + tail);
    return lines.join('\n');
  }
  const seen = new Set();
  const rows = COMMANDS.filter((c) => !seen.has(c.id) && seen.add(c.id))
    .map((c) => usage(c) + (c.short && c.natural.length ? ' (' + shortUsage(c) + ')' : '') + ': ' + c.about);
  return ['Theater commands, natural or short:', ...rows,
    'Pick a theater: ' + 'play ' + title + ' on ' + theater + ' | ' + theater + ' play ' + title + ' | ' + short + ' p ' + title,
    'Every theater here: all play ' + title + ' | Details: help <command>'].join('\n');
}
