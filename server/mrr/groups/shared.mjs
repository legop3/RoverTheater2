// Timing, member identity and the room clock, shared by a group's methods.

import { createHash } from 'node:crypto';
import { roomModes, roomMode } from '../../theater/modes.mjs';

export const REPORT_MS = 4000;

// MRR permits five chat sends per eight seconds per socket.
// A member that has not reported for this long has left the group.
export const SILENT_MS = 25000;

export const START_LEAD = 5000;

export const digest = (s) => createHash('sha256').update(s).digest('hex');

export const modeAllows = (s) => s?.ready && roomModes.includes(roomMode(s.session));

// What a member that is not taking part reports.
export const ABSENT = {
  hash: null,
  position: null,
  paused: false,
  duration: null,
  buffering: false,
  seekable: false,
};

export const memberKey = (members) =>
  members
    .map((t) => t.address)
    .sort()
    .join(',');

// Members agree they have the same media by its CID; a local file not yet in
// Kubo gets its CID now.
export async function mediaFingerprint(item, resolved, library, signal) {
  const cid =
    resolved.cid ||
    (resolved.path?.startsWith('/')
      ? await library.network?.identify(resolved.path, signal)
      : null);
  if (!cid) throw Error('Synchronized playback requires a library file');
  return digest('cid:' + cid);
}

// The room's clock, from MRR's chat timestamps: the smallest offset seen in the
// last minute, which is the one least delayed in transit.
export class RoomClock {
  constructor(now = Date.now) {
    this.now = now;
    this.samples = new Map();
  }

  observe(room, message) {
    if (!Number.isFinite(message?.ts)) return;
    const now = this.now();
    const samples = (this.samples.get(room) || []).filter((x) => now - x.at < 60000);
    samples.push({ at: now, offset: now - message.ts });
    this.samples.set(room, samples.slice(-64));
  }

  time(room) {
    const now = this.now();
    const samples = (this.samples.get(room) || []).filter((x) => now - x.at < 60000);
    return samples.length ? now - Math.min(...samples.map((x) => x.offset)) : null;
  }
}
