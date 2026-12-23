import { permitsMode } from '../theater/modes.mjs';
// Destination-owned approval for playback commands originating in another MRR room.
// Only ordinary viewer chat can create a request or cast a vote. Hidden messages
// are not execution instructions. Each theater owner enforces its own policy.
import { randomBytes } from 'node:crypto';

const VOTE_MS = 30000;
const MAX_PENDING = 16;
const allowed = (socket, modes) => socket?.ready && permitsMode(modes, socket.session?.mode);

// MRR exposes users with socketId, userId and role, but no reliable isBot flag.
// Keep unknown spectators in the electorate; never interpret a missing roster as empty.
export function electorate(session, bots = new Set()) {
  if (!Array.isArray(session?.users)) return null;
  return new Map(
    session.users
      .filter((u) => typeof u?.socketId === 'string' && u.socketId && !bots.has(u.socketId))
      .map((u) => [u.socketId, typeof u.userId === 'string' && u.userId ? u.userId : u.socketId]),
  );
}

export class ExternalRequests {
  constructor(directory, { clock = Date.now } = {}) {
    this.directory = directory;
    this.clock = clock;
    this.pending = new Map();
    this.observedBots = new Map();
  }

  observe(room, m) {
    if (!m?.bot || m.role !== 'spectator' || typeof m.socketId !== 'string') return;
    const bots = this.observedBots.get(room) || new Map();
    bots.set(m.socketId, this.clock());
    for (const [id, at] of bots) if (this.clock() - at > 300000) bots.delete(id);
    if (bots.size > 1024) bots.delete(bots.keys().next().value);
    this.observedBots.set(room, bots);
  }

  viewers(room) {
    const d = this.directory;
    const s = d.rooms.get(room);
    const bots = new Set(this.observedBots.get(room)?.keys() || []);
    if (s?.id) bots.add(s.id);
    return electorate(s?.session, bots);
  }

  send(room, text) {
    const s = this.directory.rooms.get(room);
    if (s?.ready) return s.send(String(text).slice(0, 2000));
    return Promise.resolve(false);
  }

  // Recheck both rooms and the exact destination player at the moment of execution.
  permitted(r) {
    const d = this.directory;
    const t = d.players.items.get(r.target.id);
    const policy = t?.config.externalRequests ?? 'ask';
    return (
      !!t &&
      t === r.player &&
      !t.headless &&
      !t.sync &&
      t.allowed() &&
      policy !== 'disabled' &&
      d.local().some((x) => x.id === r.target.id && x.room === r.target.room) &&
      allowed(d.rooms.get(r.origin)) &&
      allowed(d.rooms.get(r.target.room), t.config.requestModes)
    );
  }

  // `decline` receives every refusal; it defaults to answering the origin room.
  request(origin, route, message, execute, respond, decline = respond) {
    const t = this.directory.players.items.get(route.target.id);
    const policy = t?.config.externalRequests ?? 'ask';
    const r = {
      origin,
      target: route.target,
      player: t,
      cmd: route.cmd,
      q: route.q,
      execute,
      respond,
      decline,
    };
    if (policy === 'disabled')
      return decline('External requests are disabled for ' + route.target.name + '.');
    if (!this.permitted(r))
      return decline('External request unavailable in the current room mode or player state.');
    const voters = this.viewers(route.target.room);
    if (policy === 'allow' || voters?.size === 0) {
      // There is no destination vote to wait for. The normal player command
      // still checks its local configuration and playback policy.
      return execute();
    }
    if (
      this.pending.size >= MAX_PENDING ||
      [...this.pending.values()].some((x) => x.target.id === route.target.id)
    )
      return decline('That theater already has a pending request. Try again after it closes.');

    const id = randomBytes(4).toString('hex');
    Object.assign(r, {
      id,
      until: this.clock() + VOTE_MS,
      voters,
      votes: new Map(),
      requester: String(message?.nickname || 'A viewer')
        .replace(/[\r\n]/g, ' ')
        .slice(0, 80),
    });
    this.pending.set(id, r);
    const verb = route.cmd === 'q' ? 'queue' : route.cmd;
    const prompt =
      r.requester +
      ' from ' +
      new URL(origin).host +
      ' wants to ' +
      verb +
      (r.q ? ' "' + r.q.slice(0, 160) + '"' : '') +
      ' on ' +
      route.target.name +
      '.\nAccept? yes ' +
      id +
      ' / no ' +
      id +
      ' (30 seconds; no votes or a tie = keep current playback).';
    respond('Asked ' + new URL(route.target.room).host + ' to approve request ' + id + '.');
    void this.send(route.target.room, prompt).then((ok) => {
      if (!ok && this.pending.has(id))
        this.finish(r, false, 'could not deliver the approval prompt');
    });
  }

  vote(room, message) {
    const match = /^(yes|no)\s+([a-f0-9]{8})\s*$/i.exec(message?.text || '');
    if (!match) return false;
    const r = this.pending.get(match[2].toLowerCase());
    if (!r || r.target.room !== room) return true;
    if (this.clock() >= r.until || !this.permitted(r)) {
      this.finish(r, false, 'expired or unavailable');
      return true;
    }
    const voters = this.viewers(room);
    const identity = voters?.get(message.socketId);
    if (!identity || message.bot || message.hidden) return true;
    // One vote per MRR user identity (or connection for anonymous users).
    // Only a currently present viewer can vote, never the originating room.
    r.votes.set(identity, match[1].toLowerCase() === 'yes');
    void this.send(room, 'Vote recorded for ' + r.id + '.');
    // The whole voting window stays open even when the first user votes.
    return true;
  }

  finish(r, approved, reason) {
    if (!this.pending.delete(r.id)) return;
    if (approved && this.permitted(r)) {
      void this.send(r.target.room, 'Request ' + r.id + ' accepted.');
      r.execute();
    } else {
      const text = 'Request ' + r.id + ' declined' + (reason ? ': ' + reason : '.');
      void this.send(r.target.room, text);
      r.decline(text);
    }
  }

  tick() {
    for (const r of this.pending.values()) {
      if (!this.permitted(r)) {
        this.finish(r, false, 'room or player became unavailable');
        continue;
      }
      if (this.clock() < r.until) continue;
      const current = this.viewers(r.target.room);
      const identities = new Set(current?.values() || []);
      const votes = [...r.votes].filter(([id]) => identities.has(id)).map(([, yes]) => yes);
      const yes = votes.filter(Boolean).length;
      this.finish(r, yes > votes.length - yes, yes ? 'vote did not pass' : 'no approval received');
    }
  }

  status() {
    return [...this.pending.values()].map(({ id, origin, target, cmd, q, until }) => ({
      id,
      origin,
      theater: target.name,
      room: target.room,
      cmd,
      q,
      until,
    }));
  }

  close() {
    this.pending.clear();
    this.observedBots.clear();
  }
}
