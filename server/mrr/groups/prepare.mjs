// Preparing a group's media on each member, and its playback controls.

import { selectRequest } from '../../chat/resolve.mjs';
import { prepareRequest } from '../../theater/player/prepare.mjs';
import { playbackMessage } from '../../theater/screen/text.mjs';
import { stageFor } from '../../theater/view.mjs';
import { digest, mediaFingerprint, modeAllows, REPORT_MS } from './shared.mjs';

export class GroupPreparation {
  // Start the current round: every member resolves the same title.
  prepare(g) {
    this.stopWork(g);
    g.reports.clear();
    Object.assign(g, { created: this.now(), startAt: null, contentHash: null, started: false });
    Object.assign(g, { youtubeId: null, youtubeTitle: null, youtubeLive: false, timeline: true });
    Object.assign(g, { announced: false, selectedItem: null, failure: null });
    g.progress = { stage: 'Resolving media' };
    g.seen = new Set(['resolve']);
    const owned = this.owned(g);
    // Installations with no member only keep the group for status.
    if (!owned.length) return;
    const controller = new AbortController();
    g.controller = controller;
    for (const t of owned) {
      const p = this.player(t);
      if (!p || !p.allowed() || p.headless) {
        g.failure = 'A local theater is unavailable';
        break;
      }
      p.joinSync(g.id, g.round, {
        title: g.playlist[g.round]?.q,
        queueTitles: () => g.playlist.slice(g.round + 1).map((r) => r.q),
        progress: () => g.progress,
        readiness: () => this.readiness(g),
        preparation: () => ({ item: g.selectedItem, seen: g.seen }),
      });
    }
    if (g.failure) return;
    const first = this.player(owned[0]);
    if (!first) return;
    const round = g.round;
    const progress = (value) => {
      if (g.controller === controller && !controller.signal.aborted) {
        g.progress = value;
        g.seen.add(stageFor(value.stage));
      }
    };
    void (async () => {
      const request = g.playlist[round];
      const item =
        request.item ??
        selectRequest(request.q, first.library, this.directory.store.config().playback, {
          youtube: request.cmd === 'youtube',
        });
      g.selectedItem = item;
      // A folder is announced once, when its first file starts.
      const folder = request.manifest && g.playlist.filter((r) => r.manifest === request.manifest);
      if (!folder) this.say(g, playbackMessage('preparing', item.relative, item.fallback));
      else if (folder[0] === request)
        this.say(g, 'Preparing: ' + folder.length + ' shuffled files');
      let resolved, hash;
      if (item.kind === 'youtube') {
        // Only the leader searches; every member opens the video it chose.
        while (!g.youtubeId) {
          controller.signal.throwIfAborted();
          if (this.leader(g)) {
            const video = await prepareRequest(item, first.library, controller.signal, {
              resolveYoutube: this.resolveYoutube,
              progress,
            });
            controller.signal.throwIfAborted();
            if (!video.videoId) throw Error('YouTube search did not return a video');
            // The leader may have left while the search ran.
            if (this.leader(g) && !g.youtubeId) {
              g.youtubeId = video.videoId;
              g.youtubeTitle = video.resolvedTitle;
              g.youtubeLive = video.live === true;
            }
          } else {
            // The leader's report carries the chosen video.
            progress({ stage: 'Waiting for YouTube selection' });
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
        }
        resolved = await prepareRequest(item, first.library, controller.signal, {
          resolveYoutube: async () => ({
            id: g.youtubeId,
            title: g.youtubeTitle,
            live: g.youtubeLive,
          }),
          progress,
        });
        hash = digest('youtube:' + g.youtubeId);
      } else {
        resolved = await prepareRequest(item, first.library, controller.signal, { progress });
        if (controller.signal.aborted) {
          resolved.release?.();
          controller.signal.throwIfAborted();
        }
        g.prepared = resolved;
        if (['stream', 'url'].includes(resolved.kind)) {
          // Links and stream files are the same when their URL is.
          hash = digest('url:' + new URL(resolved.path).href);
        } else {
          progress({ stage: 'Checking media identity' });
          hash = await mediaFingerprint(item, resolved, first.library, controller.signal);
          if (request.manifest) hash = digest(request.manifest + hash);
        }
      }
      controller.signal.throwIfAborted();
      g.prepared = resolved;
      progress({ stage: 'Media ready' });
      controller.signal.throwIfAborted();
      if (g.done || g.round !== round || g.controller !== controller) return;
      for (const t of this.owned(g)) {
        const p = this.player(t);
        if (p?.sync?.id !== g.id || p.sync.round !== round)
          throw Error('Player changed while preparing');
        p.stageSync(resolved, hash);
      }
    })().catch((e) => {
      if (!controller.signal.aborted && !g.done && g.controller === controller) {
        g.failure = e.message;
        g.prepared?.release?.();
        g.prepared = null;
      }
    });
  }
  transport(g, cmd, message, position) {
    if (cmd === 'skip') {
      this.advance(g);
      return;
    }
    if (cmd !== 'seek') g.paused = cmd === 'pause';
    if (!g.started) return;
    clearTimeout(g.transportTimer);
    const at = Number(message.ts) + 1500;
    const delay = Math.max(0, at - (this.clock.time(g.room) ?? at));
    g.transportTimer = setTimeout(
      () => {
        g.transportTimer = null;
        if (g.done || !modeAllows(this.directory.rooms.get(g.room))) return;
        for (const t of this.owned(g)) {
          if (cmd === 'seek') this.player(t)?.syncSeek(position);
          else this.player(t)?.syncPause(g.paused);
        }
        if (cmd === 'seek') g.lastCorrection = this.now() + REPORT_MS;
      },
      Math.min(3000, delay),
    );
    g.transportTimer.unref?.();
  }
}
