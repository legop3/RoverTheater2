// Replies the directory gives itself: help, what plays, the theater list.

import { displayTitle } from '../../theater/screen/text.mjs';
import { help } from '../../chat/grammar/help.mjs';
import { catalogEntries } from '../../library/catalog/entries.mjs';
import { searchCatalog } from '../../library/catalog/search.mjs';
import { isStreamName } from '../../storage/paths.mjs';
import { displayName } from './names.mjs';

export class DirectoryReplies {
  help(topic, room, entries) {
    const local = entries.filter((t) => t.room === room);
    const title = catalogEntries(this.players.library)[0]?.name;
    const folder = title?.includes('/') ? title.split('/')[0] : undefined;
    return (
      help(topic, {
        theater: local[0] ? displayName(local[0], entries, room) : undefined,
        title: title ? displayTitle(title) : undefined,
        folder,
      }) + (local.length ? '' : '\nNo theaters in this room. Say theaters all to find others.')
    );
  }
  nowPlaying(theaters, entries, room) {
    if (!theaters.length) return 'No theaters in this room. Say theaters all to find others.';
    return (
      theaters
        .slice(0, 8)
        .map(
          (t) =>
            displayName(t, entries, room).slice(0, 100) +
            ': ' +
            (t.current
              ? displayTitle(t.current) + (t.state === 'playing' ? '' : ' (' + t.state + ')')
              : t.state) +
            (t.available ? '' : ' / unavailable'),
        )
        .join('\n') + (theaters.length > 8 ? '\nMore: theaters' : '')
    );
  }
  list(all, room, entries) {
    const shown = entries.filter((t) => all || t.room === room);
    if (!shown.length)
      return 'No theaters found' + (all ? '.' : ' here. Say theaters all to find others.');
    const groups = this.groups.active(room);
    return (
      shown
        .slice(0, 12)
        .map(
          (t) =>
            displayName(t, entries, room).slice(0, 130) +
            ': ' +
            (t.available ? t.state : 'unavailable'),
        )
        .join('\n') +
      (shown.length > 12 ? '\n' + (shown.length - 12) + ' more' : '') +
      (groups.length
        ? '\nIn sync here: ' +
          groups
            .map((g) => g.members.map((t) => t.name).join(' + '))
            .join(' · ')
            .slice(0, 350)
        : '') +
      '\nTry: play <title> on ' +
      displayName(shown[0], entries, room) +
      ' | help'
    );
  }
  // Questions about the shared library, answered from this installation's view.
  answer(cmd, q, respond, named) {
    const c = this.store.config(),
      library = this.players.library;
    if (cmd === 'contribute')
      return respond(
        c.contributions.publicUrl
          ? 'Contribute media: ' + c.contributions.publicUrl
          : 'Public contributions are not available here.',
      );
    if (cmd === 'streams')
      return respond(
        catalogEntries(library)
          .filter((x) => isStreamName(x.name))
          .map((x) => displayTitle(x.name))
          .join(' · ') || 'No streams in the library.',
      );
    const matches = searchCatalog(library, q);
    if (!matches.length) return named && respond('No matching media.');
    respond(
      (matches.close ? 'Not found. Closest:\n' : '') +
        matches
          .slice(0, 8)
          .map((x) => displayTitle(x.relative) + (isStreamName(x.relative) ? ' [stream]' : ''))
          .join('\n') +
        (matches.length > 8 ? '\n' + matches.length + ' matches; be more specific.' : ''),
    );
  }
}
