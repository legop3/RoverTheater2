// The chat language (PLAN.md 1.7). One command table drives the parser and the
// help text, so help cannot drift from what the parser accepts.
//
// A message is a command only if all of it parses: it starts with a command,
// or a theater name, list or "all" followed by one, and every other word fills
// one of the command's slots: its argument, a theater, or a filler word.
// Slots are recognized by what the words are. Anything else is ordinary chat.

// arg: none | title | text | folders | time | topic | scope
// loose: the natural word is also recognized with one letter added, missing or swapped.
export const COMMANDS = [
  {
    id: 'play',
    cmd: 'play',
    natural: ['play'],
    short: 'p',
    arg: 'title',
    about: 'Play now',
    mutates: true,
  },
  {
    id: 'queue',
    cmd: 'q',
    natural: ['queue'],
    short: 'q',
    arg: 'title',
    about: 'Add to the queue',
    mutates: true,
  },
  {
    id: 'list',
    loose: true,
    cmd: 'q',
    natural: ['queue', "what's next", 'whats next'],
    short: 'q',
    arg: 'none',
    about: 'Show the queue',
  },
  {
    id: 'play-folder',
    cmd: 'play',
    natural: ['play folder', 'play folders'],
    short: 'pf',
    arg: 'folders',
    about: 'Shuffle folders and play',
    mutates: true,
  },
  {
    id: 'queue-folder',
    cmd: 'q',
    natural: ['queue folder', 'queue folders'],
    short: 'qf',
    arg: 'folders',
    about: 'Shuffle folders into the queue',
    mutates: true,
  },
  {
    id: 'skip',
    loose: true,
    cmd: 'skip',
    natural: ['skip'],
    short: 's',
    arg: 'none',
    about: 'Skip',
    mutates: true,
  },
  {
    id: 'pause',
    loose: true,
    cmd: 'pause',
    natural: ['pause'],
    short: 'pa',
    arg: 'none',
    about: 'Pause',
    mutates: true,
  },
  {
    id: 'resume',
    loose: true,
    cmd: 'resume',
    natural: ['resume'],
    short: 'r',
    arg: 'none',
    about: 'Resume',
    mutates: true,
  },
  {
    id: 'seek',
    loose: true,
    cmd: 'seek',
    natural: ['seek'],
    short: 'sk',
    arg: 'time',
    about: 'Jump to a position',
    mutates: true,
  },
  {
    id: 'shuffle',
    loose: true,
    cmd: 'shuffle',
    natural: ['shuffle'],
    short: 'sh',
    arg: 'none',
    about: 'Random autoplay; leaves a group',
    mutates: true,
  },
  {
    id: 'now',
    cmd: 'now',
    natural: ['now playing', "what's playing", 'whats playing'],
    short: 'n',
    arg: 'none',
    about: 'What is playing',
  },
  {
    id: 'find',
    cmd: 'find',
    natural: ['find'],
    short: 'f',
    arg: 'text',
    about: 'Search the library',
  },
  {
    id: 'youtube',
    cmd: 'youtube',
    natural: [],
    short: 'yt',
    arg: 'text',
    about: 'Play a YouTube search or link, skipping the library',
    mutates: true,
  },
  {
    id: 'streams',
    cmd: 'streams',
    natural: ['streams'],
    short: 'st',
    arg: 'none',
    about: 'List stream files',
  },
  {
    id: 'theaters',
    cmd: 'theaters',
    natural: ['theaters'],
    short: 'th',
    arg: 'scope',
    about: 'List theaters here, or everywhere with "all"',
  },
  {
    id: 'contribute',
    cmd: 'contribute',
    natural: ['contribute'],
    short: null,
    arg: 'none',
    about: 'Where to upload media',
  },
  {
    id: 'update',
    cmd: 'update',
    natural: ['update'],
    short: null,
    arg: 'none',
    about: 'Update this installation if a new version exists',
    mutates: true,
  },
  {
    id: 'help',
    cmd: 'help',
    natural: ['help'],
    short: 'h',
    arg: 'topic',
    about: 'Help, or help for one command',
  },
];

const FILLER = new Set(['this', 'it', 'the', 'on']);
const fold = (s) => s.toLowerCase().replace(/[’`]/g, "'");

// Phrases sorted longest first so "play folder" wins over "play".
const PHRASES = COMMANDS.flatMap((c) => [
  ...c.natural.map((p) => ({ words: p.split(' '), command: c, natural: true })),
  ...(c.short ? [{ words: [c.short], command: c }] : []),
]).sort((a, b) => b.words.length - a.words.length);
const LOOSE = COMMANDS.filter((c) => c.loose).flatMap((c) =>
  c.natural.filter((w) => !w.includes(' ')).map((w) => ({ w, command: c })),
);

// One letter added, missing or swapped with its neighbour; never one changed,
// so "ship it" stays chat.
function nearly(a, b) {
  if (a.length === b.length) {
    let i = 0;
    while (a[i] === b[i]) i++;
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  }
  if (Math.abs(a.length - b.length) !== 1) return false;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  return short.slice(i) === long.slice(i + 1);
}

// The command phrases at a position: exact phrases, else a loose command word,
// misspelled or joined to the word after it ("skipall" reads as "skip all").
function phraseAt(tokens, start) {
  const found = [];
  for (const p of PHRASES)
    if (p.words.every((w, i) => fold(tokens[start + i] ?? '') === w)) {
      if (found.length && found[0].words.length > p.words.length) break;
      found.push({ ...p, extra: [] });
    }
  if (found.length) return found;
  const token = fold(tokens[start] ?? '');
  for (const { w, command } of LOOSE) {
    if (nearly(token, w)) found.push({ words: [w], command, extra: [] });
    else if (token.length > w.length && token.startsWith(w))
      found.push({ words: [w], command, extra: [token.slice(w.length)] });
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
    case 'title':
    case 'text':
      return text ? text.replace(/^"(.*)"$/s, '$1') : null;
    case 'folders': {
      const names = text.split(/\s*,\s*|\s+and\s+/i).filter(Boolean);
      return names.length ? 'folders ' + names.join(' and ') : null;
    }
    case 'topic':
      return !text || fold(text) === 'more' || topicCommand(text) ? fold(text) : null;
    case 'scope':
      return !text || fold(text) === 'all' ? fold(text) : null;
  }
  return null;
}

// Read the words after a command. Returns a command, a usage request (the
// command was started but its argument is missing or invalid), or null.
function read(phrase, rest, start, alone, resolve) {
  const { command } = phrase;
  const result = (q, targets, destination) => ({
    id: command.id,
    cmd: command.cmd,
    q,
    mutates: !!command.mutates,
    targets,
    named: !!targets,
    destination,
  });
  const usage = (targets, destination) =>
    targets || alone ? { ...result('', targets, destination), mutates: false, usage: true } : null;
  if (['none', 'time'].includes(command.arg)) {
    // A theater may stand anywhere after the command, with or without "on".
    const times =
      command.arg === 'time'
        ? rest.filter((w) => {
            try {
              parseSeekTime(w);
              return true;
            } catch {
              return false;
            }
          })
        : [];
    const words = rest.filter(
      (w) => !FILLER.has(fold(w)) && !(times.length === 1 && w === times[0]),
    );
    let { targets, destination } = start;
    if (words.length) {
      const found = !targets && resolve(words.join(' '), { spelling: true });
      if (!found?.length)
        return command.arg === 'time' && targets ? usage(targets, destination) : null;
      [targets, destination] = [found, words.join(' ')];
    }
    if (command.arg === 'time' && times.length !== 1) return usage(targets, destination);
    return result(times[0] ?? '', targets, destination);
  }
  if (['title', 'text', 'folders'].includes(command.arg)) {
    // A title can contain any word, so a theater must come first or after a final "on".
    if (!start.targets)
      for (let i = rest.length - 2; i >= 0; i--) {
        if (fold(rest[i]) !== 'on') continue;
        const name = rest.slice(i + 1).join(' ');
        const targets = resolve(name, { spelling: true });
        if (!targets?.length) continue;
        const q = argument(command, rest.slice(0, i));
        if (q !== null) return result(q, targets, name);
        if (!i) return usage(targets, name);
      }
    const q = argument(command, rest);
    if (q !== null) return result(q, start.targets, start.destination);
    return rest.length ? null : usage(start.targets, start.destination);
  }
  const q = argument(command, rest);
  return q === null ? null : result(q, start.targets, start.destination);
}

// Parse one chat message. resolve(name, { spelling }) returns the theaters a
// name refers to (one, several for "all" or a list, or none). It is called only
// where the grammar expects a theater name.
//
// Returns null for ordinary chat, otherwise
//   { id, cmd, q, mutates, targets, named, destination, usage? }
// where targets is null when the message named no theater, and usage is set
// when the command's argument is missing or invalid.
export function parse(text, resolve) {
  if (typeof text !== 'string' || text.length > 2000) return null;
  const tokens = text
    .trim()
    .replace(/[?!.]+$/, '')
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return null;

  // Leading destination: "bravo play ocean", "br p ocean", "all skip".
  const starts = [{ at: 0, targets: null, destination: null }];
  for (let k = 1; k <= Math.min(4, tokens.length - 1); k++) {
    if (!phraseAt(tokens, k).length) continue;
    const name = tokens.slice(0, k).join(' ');
    const targets = resolve(name, { spelling: false });
    if (targets?.length) starts.push({ at: k, targets, destination: name });
  }
  let usage = null;
  for (const start of starts.reverse()) {
    // Commands without a title first: "queue on bravo" shows bravo's queue.
    const phrases = phraseAt(tokens, start.at).sort(
      (a, b) =>
        ['title', 'text', 'folders'].includes(a.command.arg) -
        ['title', 'text', 'folders'].includes(b.command.arg),
    );
    for (const phrase of phrases) {
      const rest = [...phrase.extra, ...tokens.slice(start.at + phrase.words.length)];
      const alone = !start.at && phrase.natural && tokens.length === phrase.words.length;
      const found = read(phrase, rest, start, alone, resolve);
      if (found?.usage) usage ??= found;
      else if (found) return found;
    }
  }
  return usage;
}

// The reply to a started command with a missing or invalid argument.
export function usage(id, theater) {
  const c = COMMANDS.find((x) => x.id === id);
  const [needs, example] = {
    title: ['a title', 'ocean'],
    text: ['search text', 'ocean'],
    folders: ['a folder', 'Movies'],
    time: ['a time', '1:30'],
  }[c.arg];
  return (
    name(c) + ' needs ' + needs + ': ' + (theater ? theater + ' ' : '') + name(c) + ' ' + example
  );
}

const name = (c) => c.natural[0] ?? c.short;

// examples: { theater, other, title, folder } built from real names in the room.
export function help(topic = '', examples = {}) {
  const theater = examples.theater || 'bravo';
  const title = examples.title?.length <= 24 ? examples.title : 'ocean';
  if (topic && topic !== 'more') {
    const c = topicCommand(topic);
    if (!c) return null;
    const arg = {
      title,
      text: title,
      folders: examples.folder || 'Movies',
      time: '1:30',
      topic: 'play',
      scope: 'all',
      none: '',
    }[c.arg];
    const tail = arg ? ' ' + arg : '',
      cmd = c.short ?? name(c);
    const lines = [screen([[c.id]])[0] + ': ' + c.about];
    if (c.arg === 'title')
      lines.push('Links play as given. Not in the library: the top YouTube result.');
    lines.push(
      '',
      [...c.natural.slice(0, 2), c.short]
        .filter(Boolean)
        .map((n) => n + tail)
        .join(' · '),
    );
    if (c.mutates)
      lines.push(
        'One theater: ' + theater + ' ' + cmd + tail,
        'Every theater here: all ' + cmd + tail,
      );
    return lines.join('\n');
  }
  return screen(topic === 'more' ? MORE : MAIN)
    .concat(
      topic === 'more'
        ? []
        : ['', 'One theater: ' + theater + ' skip', 'More: help more · help play'],
    )
    .join('\n');
}

// Help screens for a narrow chat box: a few short lines, by command id.
const MAIN = [['play'], ['queue'], ['skip', 'pause', 'resume'], ['now', 'find']];
const MORE = [
  ['play-folder'],
  ['queue-folder'],
  ['seek', 'shuffle'],
  ['youtube'],
  ['streams', 'theaters'],
  ['contribute', 'update'],
];
export const HELP_SCREENS = [MAIN, MORE];
const ARG = { title: ' <title>', text: ' <text>', folders: ' <folder>', time: ' <mm:ss>' };
const screen = (lines) =>
  lines.map((ids) =>
    ids
      .map((id) => {
        const c = COMMANDS.find((x) => x.id === id);
        return (
          name(c) + (ARG[c.arg] ?? '') + (c.short && c.natural.length ? ' (' + c.short + ')' : '')
        );
      })
      .join(' · '),
  );
