// Viewer chat: which installation's theater a command names, and handing it on.

import { parse } from '../../chat/grammar/parse.mjs';
import { usage } from '../../chat/grammar/help.mjs';
import { resolveTheaters, selectRequest } from '../../chat/resolve.mjs';
import { roomMode } from '../../theater/modes.mjs';
import { QUESTION, answer, groupCommands, SETTLE, displayName } from './names.mjs';

export class DirectoryRouting {
  // Parse viewer chat and act on it. Room-wide answers come from one leader;
  // a command for one theater runs only on the installation that owns it.
  handle(room, s, text, message = {}) {
    if (this.external.vote(room, { ...message, text })) return;
    const entries = this.entries(),
      local = entries.filter((t) => t.room === room);
    // Bridged chat users share a connection and differ by nickname.
    const key =
      message.socketId == null && message.nickname == null
        ? null
        : [room, message.socketId, message.nickname].join('\n');
    for (const [k, asked] of this.questions)
      if (this.clock() - asked.at > QUESTION) this.questions.delete(k);
    const asked = key && this.questions.get(key);
    const parsed =
      parse(text, (name, options) => resolveTheaters(name, room, entries, options)) ??
      (asked ? answer(asked, text, room, entries) : null);
    if (!parsed) return;
    this.questions.delete(key);
    this.diagnostics?.log({ room, from: message.nickname || null, text });
    const respond = (msg) => {
      this.diagnostics?.log({ room, reply: String(msg) });
      void s.send(msg);
    };
    const { cmd, q, targets } = parsed;
    const lead = this.leader(room);
    // Every installation records a question it would act on; only the leader asks it.
    const ask = (theaters) => {
      if (key) this.questions.set(key, { at: this.clock(), kind: 'theater', parsed });
      return lead && respond(this.which(parsed, theaters, entries, room));
    };
    if (parsed.usage) return lead && respond(usage(parsed.id, parsed.destination));
    if (targets?.ambiguous) return ask(targets);
    if (cmd === 'help') return lead && respond(this.help(q, room, entries));
    if (cmd === 'theaters') return lead && respond(this.list(q === 'all', room, entries));
    if (cmd === 'now' && (!targets || targets.length > 1))
      return lead && respond(this.nowPlaying(targets || local, entries, room));
    if (['find', 'streams', 'contribute'].includes(cmd))
      return lead && this.answer(cmd, q, respond, parsed.named);
    // Each installation updates itself, answering once for its theaters here.
    if (cmd === 'update') {
      const mine = (targets || local).filter((t) => t.node === this.node && t.room === room);
      if (mine.length && this.updates)
        void this.updates
          .command()
          .then((msg) => respond(mine.map((t) => t.name).join(' + ') + ': ' + msg));
      return;
    }
    if (!targets) {
      if (local.length === 1) return this.target(room, s, parsed, local[0], message, respond, key);
      // Several theaters and none named: ask which, but only about something playable.
      if (!local.length) return;
      if (['play', 'q'].includes(cmd) && q && !q.startsWith('folders ')) {
        try {
          selectRequest(q, this.players.library, this.store.config().playback);
        } catch (e) {
          if (e.code !== 'CLOSE') return;
          if (key)
            this.questions.set(key, { at: this.clock(), kind: 'close', parsed, choice: e.closest });
          return lead && respond(e.message + ' Play it?');
        }
      }
      return ask(local);
    }
    if (targets.length > 1) {
      if (!groupCommands.has(cmd) || (cmd === 'q' && !q)) return ask(targets);
      if (this.clock() - s.since < SETTLE) {
        if (lead) respond('Theater discovery is starting. Try again shortly.');
        return;
      }
      return this.groups.command(room, s, { cmd, q, targets }, message, respond);
    }
    return this.target(room, s, parsed, targets[0], message, respond, key);
  }
  target(room, s, parsed, t, message, respond, key) {
    const { cmd, q, mutates } = parsed;
    const route = { cmd, q, target: t };
    // Wait for membership to converge so two installations cannot both act.
    // The owner says so; the others may already be settled and stay silent.
    if (mutates && this.clock() - s.since < SETTLE) {
      if (t.node === this.node)
        respond(t.name + ': Theater discovery is starting. Try again shortly.');
      return;
    }
    // A command for a grouped screen controls its group.
    if (this.groups.targetCommand(room, s, route, message, respond)) return;
    if (t.node !== this.node) return;
    const player = this.players.items.get(t.id);
    if (!player) return;
    if (t.room !== room && mutates && !['open', 'turns'].includes(roomMode(s.session)))
      return respond('Requests to other rooms are unavailable in this room’s current mode.');
    const reply = (msg) => respond(player.config.name + ': ' + msg);
    const execute = () => {
      if (this.players.items.get(t.id) !== player)
        return reply('Theater configuration changed; try again.');
      if (player.sync && mutates)
        return reply(
          'This theater is in a synchronized group. Say shuffle on it to split it first.',
        );
      try {
        player.run(cmd, q, reply);
      } catch (e) {
        // A close title or several folders become a question this person can answer.
        const kind = { CLOSE: 'close', FOLDER: 'folder' }[e.code];
        if (kind && key)
          this.questions.set(key, {
            at: this.clock(),
            kind,
            parsed: { ...parsed, targets: [t], named: true },
            choice: e.closest,
            choices: e.choices,
            folder: e.folder,
          });
        // An unrecognized title is ordinary chat unless a theater was named.
        if (e.code !== 'NO_MATCH' || parsed.named)
          reply(e.message + (kind === 'close' ? ' Play it?' : ''));
      }
    };
    // Requests from another room need the destination room's consent.
    if (t.room !== room && mutates)
      return this.external.request(room, route, message, execute, respond);
    execute();
  }
  which(parsed, theaters, entries, room) {
    const local = entries.filter((t) => t.room === room);
    const names = theaters.slice(0, 5).map((t) => displayName(t, entries, room));
    if (groupCommands.has(parsed.cmd) && local.length > 1) names.push('all');
    return (
      'Which theater? ' +
      (names.length > 1 ? names.slice(0, -1).join(', ') + ' or ' + names.at(-1) : names[0]) +
      (theaters.length > 5 ? ' (more: theaters)' : '')
    );
  }
}
