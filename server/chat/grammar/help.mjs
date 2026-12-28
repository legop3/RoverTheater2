// Usage lines and the help screens.

import { COMMANDS } from './commands.mjs';
import { topicCommand } from './parse.mjs';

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
