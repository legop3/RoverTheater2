// Playing a file by CID: a copy here or another installation's file.

import { repoPath, CID } from './repository/shared.mjs';
import { cacheLocation } from '../app/config.mjs';
import { PAUSED, now } from './shared.mjs';

// Background copies run while every stream has at least ENOUGH seconds
// buffered (or a full cache, or the whole rest of the file), and stop when
// one falls below LOW. A stream counts as starting for OPENING ms.
const ENOUGH = 60,
  LOW = 20,
  OPENING = 30000;
// Each play's reads carry its number: the plugin ends a play's read when the
// player starts another, so only the blocks it now waits for are fetched.
let plays = 0;

export class NetworkPlay {
  // Pinned cache copies here as loopback URLs usable by mpv.
  playable() {
    if (this.closed || !this.cfg().enabled || !this.shaped) return [];
    const r = this.ready();
    return this.localRows()
      .filter((x) => !this.removing.has(r.url(x.cid)))
      .map((x) => ({
        relative: x.name,
        path: r.url(x.cid),
        size: x.size,
        root_id: r.config.id,
        cid: x.cid,
      }));
  }
  // Cache copies reachable now, here or on an online peer, once per CID and name.
  availableItems() {
    if (this.closed || !this.cfg().enabled || !this.shaped) return [];
    const all = [...this.copies(), ...(this.library.sharedLibrary?.copies() ?? [])].map(
      ({ cid, size, name }) => ({ cid, size, name }),
    );
    return [...new Map(all.map((x) => [x.cid + '\n' + x.name, x])).values()];
  }
  // The CID of a library file, also when sharing is off.
  identify(file, signal) {
    const loc = cacheLocation(this.store.config());
    if (this.identifier?.dir !== repoPath(loc)) this.identifier = new this.repository(loc);
    return (this.repo ?? this.identifier).identify(file, signal);
  }
  // Play a CID from Kubo: a copy here, or a peer's file, whose blocks the
  // plugin fetches in order as playback reads them. A playing copy is never
  // reclaimed. A background copy asks a peer for many blocks at once, and a
  // peer answers each installation's requests in order: a peer's file
  // starting stops background copies (they resume where they were), and they
  // run again once every stream has buffered enough (buffering). A file
  // played to the end is kept here once playback ends (keepPlayed).
  async play(cid, { signal, progress = () => {} } = {}) {
    if (!CID.test(cid)) throw Error('Invalid media CID');
    signal?.throwIfAborted();
    if (this.closed || !this.cfg().enabled || !this.shaped)
      throw Error('Shared storage is unavailable');
    const r = this.ready();
    if (!r) throw Error('The cache repository is not running');
    const url = r.url(cid),
      here = this.playable().some((x) => x.cid === cid);
    let keep = null,
      from = null,
      stream = null;
    if (!here) {
      // Every installation holding the file can send blocks of it.
      const holders = (this.library.sharedLibrary?.files() ?? []).filter((x) => x.cid === cid);
      const item = holders[0] ?? this.availableItems().find((x) => x.cid === cid);
      if (!item) throw Error('No online copy of this file');
      from = [...new Set(holders.map((x) => x.installation))].join(', ');
      progress({ stage: 'Fetching from ' + (from || 'the network') });
      stream = { opened: now(), reported: false, healthy: false };
      this.streams.add(stream);
      try {
        await this.transfers.cancelMatching((key) => key.startsWith('ipfs:'), PAUSED);
        // A slow uplink sends the first block in seconds; nothing at all for
        // a minute means no connected installation can send it.
        const response = await fetch(url, {
          headers: { Range: 'bytes=0-0' },
          signal: AbortSignal.any([AbortSignal.timeout(60000), ...(signal ? [signal] : [])]),
        }).catch((e) => {
          signal?.throwIfAborted();
          throw Error('No connected installation sent this file: ' + e.message);
        });
        await response.body?.cancel();
        if (response.status !== 206 && response.status !== 200)
          throw Error('The file could not be fetched (HTTP ' + response.status + ')');
      } catch (e) {
        this.streams.delete(stream);
        throw e;
      }
      keep = () => {
        this.streams.delete(stream);
        if (!this.closed)
          this.keepPlayed(item).catch((e) => {
            this.error = e.message;
          });
      };
    }
    progress({ stage: 'Playing from the cache' });
    if (this.removing.has(url)) throw Error('This cache copy is being removed. Try again.');
    this.playing.set(url, (this.playing.get(url) || 0) + 1);
    this.played.set(url, now());
    let released = false;
    return {
      path: url + '?play=' + ++plays,
      cid,
      from: keep ? 'Streaming from ' + (from || 'another installation') : 'Cache copy here',
      release: () => {
        if (released) return;
        released = true;
        const left = this.playing.get(url) - 1;
        if (left) this.playing.set(url, left);
        else this.playing.delete(url);
        if (keep) keep();
      },
      // How much the player has buffered ahead: seconds, whether its cache
      // is as full as it gets, and whether it holds the rest of the file.
      buffered: ({ seconds, full, eof }) => {
        if (!stream || released) return;
        stream.reported = true;
        if (eof || full || seconds >= ENOUGH) {
          stream.healthy = true;
          stream.low = false;
        } else if (seconds < LOW && !stream.low) {
          // Also a stream prepared early that starts short: copies ran while it waited.
          stream.healthy = false;
          stream.low = true;
          this.bufferPauses++;
          this.transfers.cancelMatching((key) => key.startsWith('ipfs:'), PAUSED).catch(() => {});
        }
      },
    };
  }
  // Whether a stream from a peer needs the link: one just starting, or one
  // whose buffer ran low. Background copies wait meanwhile. A stream opened
  // ahead of playback (the next file, prepared early) waits for its turn.
  buffering() {
    for (const s of this.streams)
      if (!s.healthy && (s.reported || now() - s.opened < OPENING)) return true;
    return false;
  }
}
