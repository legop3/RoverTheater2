// Values the network's groups of methods share.

import { createHash } from 'node:crypto';

export const now = () => Date.now();

export const score = (cid, id) =>
  createHash('sha256')
    .update(cid + ':' + id)
    .digest('hex');

// Why a background copy stopped: a peer's file is playing.
export const PAUSED = Error('Paused while a shared file plays');

// An online peer still not connected after this long is a problem.
export const UNREACHABLE_AFTER = 90000;

// How many installations hold each shared file: every one with room, in
// practice. A copy takes turns with playback and gives way to it.
export const COPIES = 10;
