import { PHRASES, fold, LOOSE, COMMANDS, FILLER } from './commands.mjs';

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
  if (typeof text !== 'string') return null;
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
