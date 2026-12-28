// Every chat command: its phrases, arguments and help text.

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

export const FILLER = new Set(['this', 'it', 'the', 'on']);

export const fold = (s) => s.toLowerCase().replace(/[’`]/g, "'");

// Phrases sorted longest first so "play folder" wins over "play".
export const PHRASES = COMMANDS.flatMap((c) => [
  ...c.natural.map((p) => ({ words: p.split(' '), command: c, natural: true })),
  ...(c.short ? [{ words: [c.short], command: c }] : []),
]).sort((a, b) => b.words.length - a.words.length);

export const LOOSE = COMMANDS.filter((c) => c.loose).flatMap((c) =>
  c.natural.filter((w) => !w.includes(' ')).map((w) => ({ w, command: c })),
);
