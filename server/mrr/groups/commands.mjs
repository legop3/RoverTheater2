// Viewer commands that make, change and stop a group.

import { roomMode } from '../../theater/modes.mjs';
import { parseSeekTime } from '../../chat/grammar/parse.mjs';
import { queueLines, playbackMessage } from '../../theater/screen/text.mjs';
import { modeAllows, digest, memberKey } from './shared.mjs';

export class GroupCommands {
  // Every member installation sees the same viewer command and makes the same
  // group from it. A group lives in the room where it was named; another
  // household's theaters wait for their own room's vote.
  command(room, socket, route, message, respond) {
    if (!modeAllows(socket))
      return this.respond(room, respond, 'Playback is unavailable in this room mode.');
    const targets = [...route.targets].sort((a, b) => a.address.localeCompare(b.address));
    if (
      targets.some((t) => t.room !== room) &&
      !['open', 'turns'].includes(roomMode(socket.session))
    )
      return this.respond(
        room,
        respond,
        'Requests to other households are unavailable in this room’s current mode.',
      );
    if (!targets.length) return this.respond(room, respond, 'No theaters selected in this room.');
    if (!message?.id || this.clock.time(room) === null)
      return this.respond(
        room,
        respond,
        'The room has not provided a timing reference yet; try again shortly.',
      );
    const eventKey = room + '\n' + message.id;
    if (this.seen.has(eventKey)) return;
    this.seen.set(eventKey, this.now());
    const { cmd, q } = route;
    if ((cmd !== 'q' || q) && targets.some((t) => !t.available))
      return this.respond(
        room,
        respond,
        'A selected theater is unavailable. Say theaters to check, or choose fewer theaters.',
      );
    if (cmd === 'shuffle') {
      this.detach(room, targets);
      targets.forEach((t) => {
        const p = this.player(t);
        if (p?.allowed() && !p.headless) p.shuffle();
      });
      return this.respond(
        room,
        respond,
        'Independent playback on ' +
          targets.length +
          ' theater(s). Existing individual queues are preserved.',
      );
    }

    const existing = this.find(room, targets);
    if (cmd === 'q' && !q) {
      return this.respond(
        room,
        respond,
        existing
          ? queueLines(existing.playlist.slice(existing.round + 1).map((r) => r.q))
          : 'No synchronized group for these theaters. Say all play <title> to start one.',
      );
    }
    if (cmd === 'q' && existing) {
      let additions;
      try {
        additions = this.playlist(cmd, q, eventKey);
      } catch (error) {
        return this.respond(room, respond, error.message);
      }
      existing.playlist.push(...additions);
      return this.respond(room, respond, playbackMessage('queued', q));
    }
    if (['pause', 'resume', 'skip', 'seek'].includes(cmd)) {
      let position;
      if (cmd === 'seek') {
        try {
          position = parseSeekTime(q);
        } catch (e) {
          return this.respond(room, respond, e.message);
        }
      }
      // A member's transport controls its group; independent screens remain independent.
      const affected = this.active(room).filter((g) =>
        g.members.some((m) => targets.some((t) => t.address === m.address)),
      );
      const grouped = new Set(affected.flatMap((g) => g.members.map((t) => t.address)));
      if (
        cmd === 'seek' &&
        affected.some(
          (g) =>
            !g.started ||
            !g.timeline ||
            this.allReports(g).some((p) => p?.duration && position >= p.duration),
        )
      )
        return this.respond(room, respond, 'Group is not seekable at that position.');
      for (const g of affected) this.transport(g, cmd, message, position);
      for (const t of targets) {
        if (grouped.has(t.address)) continue;
        const player = this.player(t);
        if (player?.allowed() && !player.headless) player.run(cmd, q, () => {});
      }
      const verb = { skip: 'Skipping', pause: 'Pausing', seek: 'Seeking', resume: 'Resuming' };
      return this.respond(
        room,
        respond,
        verb[cmd] +
          ' selected theaters' +
          (affected.length ? ' and their synchronized groups.' : '.'),
      );
    }
    if (!['play', 'q', 'youtube'].includes(cmd))
      return this.respond(
        room,
        respond,
        'Use play, yt, queue, pause, resume, seek, skip or shuffle with a local group.',
      );
    if (!q) return this.respond(room, respond, 'Enter a media title, YouTube search or URL.');

    // The same ID on every member, from the chat event and the membership.
    const id = digest(room + '\n' + message.id + '\n' + memberKey(targets)).slice(0, 32);
    let playlist;
    try {
      playlist = this.playlist(cmd, q, eventKey);
    } catch (error) {
      return this.respond(room, respond, error.message);
    }
    this.detach(room, targets);
    // prepare() sets the round's fields.
    const g = { id, room, members: targets, playlist, round: 0, paused: false };
    Object.assign(g, { reports: new Map(), created: this.now(), timeline: true });
    Object.assign(g, { done: false, reason: '', lastCorrection: 0 });
    this.groups.set(id, g);
    const owned = this.owned(g);
    if (owned.length && owned[0].room !== room) this.ask(g, cmd, q, message, respond);
    else this.prepare(g);
  }
  // This installation's theaters are in another household than the group's
  // room: they join after their own room's vote.
  ask(g, cmd, q, message, respond) {
    const owned = this.owned(g);
    g.voting = true;
    const target = { ...owned[0], name: owned.map((t) => t.name).join(' + ') };
    this.directory.external.request(
      g.room,
      { cmd, q, target },
      message,
      () => {
        if (g.done || !g.voting) return;
        g.voting = false;
        this.prepare(g);
      },
      respond,
      (text) => {
        if (!g.done) g.failure = text;
      },
    );
  }
  // Play on one member takes it out of its group; pause, resume, skip and
  // queue on a member control the whole group.
  targetCommand(room, socket, route, message, respond) {
    const group = [...this.groups.values()].find(
      (g) => !g.done && g.members.some((t) => t.address === route.target.address),
    );
    if (!group) return false;
    if (!['play', 'youtube', 'shuffle', 'q', 'pause', 'resume', 'skip', 'seek'].includes(route.cmd))
      return false;
    if (group.room !== room) {
      // A theater in sync from another household's room is controlled there.
      // Its own household can take it back, which ends that group.
      if (route.target.node !== this.directory.node) return true;
      if (['play', 'youtube', 'shuffle'].includes(route.cmd)) {
        this.finish(group, route.target.name + ' left the synchronized group.');
        return false;
      }
      respond(
        route.target.name +
          ': in sync from ' +
          this.directory.rooms.household(group.room) +
          '. Control it there, or say shuffle on ' +
          route.target.name +
          ' to leave.',
      );
      return true;
    }
    if (route.cmd === 'q' && !route.q) {
      this.respond(
        room,
        respond,
        queueLines(group.playlist.slice(group.round + 1).map((r) => r.q)),
      );
      return true;
    }
    if (!modeAllows(socket) || !route.target.available) {
      this.respond(room, respond, 'Playback is unavailable in this room mode.');
      return true;
    }
    if (['play', 'youtube', 'shuffle'].includes(route.cmd)) {
      this.detach(room, [route.target]);
      return false;
    }
    this.command(room, socket, { ...route, targets: group.members }, message, respond);
    return true;
  }
}
