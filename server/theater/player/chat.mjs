// A theater's chat commands.

import { folderPlaylist } from '../../library/catalog/folders.mjs';
import { parseSeekTime } from '../../chat/grammar/parse.mjs';
import { selectRequest } from '../../chat/resolve.mjs';
import { roomMode } from '../modes.mjs';
import { queueLines, displayTitle, playbackMessage } from '../screen/text.mjs';

export class TheaterChat {
  // Run one parsed chat command (see chat/grammar.mjs). Read-only commands
  // first, then playback availability before anything changes.
  run(cmd, q, reply) {
    if (cmd === 'q' && !q) return reply(queueLines(this.queueTitles()));
    if (cmd === 'now') {
      const time = (n) =>
        Number.isFinite(n)
          ? Math.floor(n / 60) + ':' + String(Math.floor(n % 60)).padStart(2, '0')
          : 'N/A';
      const title = displayTitle(this.title()) || 'nothing playing';
      const at = time(this.props['time-pos']) + ' / ' + time(this.props.duration);
      return reply(this.presentationState() + ' / ' + title + ' (' + at + ')');
    }
    if (!this.allowed() || this.headless) return reply('Theater unavailable: ' + this.state);
    if (cmd === 'shuffle')
      return reply(
        this.shuffle()
          ? 'Independent autoplay.'
          : 'Autoplay is off in ' + roomMode(this.session) + ' mode.',
      );
    const media = this.current && !this.stopping;
    if (cmd === 'seek') {
      const position = parseSeekTime(q);
      const { seekable, duration } = this.props;
      if (!media || seekable !== true || !Number.isFinite(duration) || position >= duration)
        return reply('No seekable media at that position.');
      if (!this.command(['seek', position, 'absolute+exact'])) return reply('Player unavailable.');
      return reply('Seeking to ' + position + ' seconds.');
    }
    if (cmd === 'pause' || cmd === 'resume') {
      if (!media || this.state !== 'playing') return reply('Nothing is playing.');
      if (!this.command(['set_property', 'pause', cmd === 'pause']))
        return reply('Player unavailable.');
      return reply(cmd === 'pause' ? 'Paused.' : 'Resumed.');
    }
    // Cancel the pending request and current media without removing unrelated queued requests.
    if (cmd === 'skip') {
      const had = this.current || this.preparing || this.queue.some((x) => x.immediate);
      this.stopSlate();
      if (this.preparing?.row) this.dequeue(this.preparing.row);
      if (!this.current && !this.preparing && this.nextRequest()?.immediate)
        this.dequeue(this.nextRequest());
      const title = displayTitle(this.title()) || 'the current item';
      this.cancelPrepare();
      this.stopCurrent('skipped');
      return reply(had ? 'Skipped ' + title + '.' : 'Nothing to skip.');
    }
    const playlist = cmd !== 'youtube' && folderPlaylist(q, this.library, this.discovery?.());
    // A folder is announced once, here; its files play without a message each.
    const items = playlist
      ? playlist.map((x) => ({ ...x, folder: true }))
      : [
          selectRequest(q, this.library, this.store.config().playback, {
            youtube: cmd === 'youtube',
          }),
        ];
    const immediate = cmd !== 'q';
    this.enqueue(items, immediate);
    if (immediate) {
      this.cancelPrepare();
      this.stopCurrent('replaced by a request');
    }
    reply(
      playbackMessage(
        immediate ? 'preparing' : 'queued',
        playlist ? items.length + ' shuffled files' : items[0].relative,
        !playlist && items[0].fallback,
      ),
    );
  }
}
