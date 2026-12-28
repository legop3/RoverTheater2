import { once } from 'node:events';
import { Duplicates } from '../library/duplicates.mjs';
import { ReplayCapture } from '../mrr/replays.mjs';
import { Store } from './store.mjs';
import { LibraryChanges } from '../library/changes.mjs';
import { Library } from '../library/library.mjs';
import { Players } from '../theater/player/players.mjs';
import { StorageNetwork } from '../network/index.mjs';
import { Contributions } from '../public/contributions.mjs';
import { TheaterDirectory } from '../mrr/directory/index.mjs';
import { Announcements } from '../mrr/announcements.mjs';
import { Rooms } from '../mrr/connection/rooms.mjs';
import { Mounts } from '../storage/mounts.mjs';
import { YoutubeRuntime } from '../theater/youtube.mjs';
import { SharedLibrary } from '../network/shared-library.mjs';
import { Updates } from './update.mjs';
import { Diagnostics, diagnosticsFile } from '../diagnostics/problems.mjs';
import { displayTitle } from '../theater/screen/text.mjs';
import { Recorder } from '../diagnostics/recorder.mjs';
import path from 'node:path';

// One service graph, database and heartbeat per installation.
export class Installation {
  constructor(data, playerOptions) {
    this.data = data;
    this.requests = new Set();
    this.diagnostics = new Diagnostics({ file: diagnosticsFile(data) });
    const store = (this.store = new Store(data));
    const mounts = (this.mounts = new Mounts(store));
    const library = (this.library = new Library(store, { mounts }));
    mounts.onMounted = () => {
      library.dirty = true;
    };
    const rooms = (this.rooms = new Rooms({ home: () => store.config().mrrUrl }));
    const network = (this.network = new StorageNetwork(store, library, data));
    this.youtubeRuntime = new YoutubeRuntime(data);
    const players = (this.players = new Players(library, store, {
      ...playerOptions,
      rooms,
      youtube: this.youtubeRuntime,
      snapshot: () => network.stallSnapshot(),
    }));
    // This document comes from the operator API (operator/).
    this.recorder = new Recorder(path.join(data, 'recordings'), {
      enabled: () => store.config().diagnostics.record,
      documents: async (seen) =>
        network.diagnostics
          ? [await network.diagnostics(), ...(await network.peerDiagnostics(seen))]
          : [],
    });
    this.changes = new LibraryChanges(library);
    this.duplicates = new Duplicates(library);
    this.contributions = new Contributions(store, data, { library, changes: this.changes });
    this.sharedLibrary = new SharedLibrary(network, library, store);
    this.replays = new ReplayCapture(store, library);
    this.theaterDirectory = new TheaterDirectory(network.id, players, store, { rooms });
    this.theaterDirectory.diagnostics = this.diagnostics;
    this.theaterDirectory.cache = () => {
      const n = network.status(),
        storage = network.storageStatus();
      const whole = (x) => (Number.isFinite(x) && x > 0 ? Math.round(x) : 0);
      return {
        shared: !!n.enabled,
        titles: n.localCount,
        used: whole(storage.cache.used),
        allocation: whole(storage.cache.maxBytes),
        peers: n.connectivity.connected,
        unreachable: n.connectivity.unreachable,
        up: whole(n.bandwidth?.uploadKbps),
        down: whole(n.bandwidth?.downloadKbps),
        links: n.links,
        // Titles arriving here now, for the status page's network drawing.
        receiving: storage.jobs
          .filter((j) => j.state === 'Transferring')
          .map((j) => ({
            title: displayTitle(j.name, 60),
            percent: j.total > 0 ? Math.floor((100 * j.bytes) / j.total) : null,
          })),
      };
    };
    // Storage peers travel in the directory's presence (mrr/envelope.mjs).
    this.theaterDirectory.storage = () => network.storagePresence();
    this.theaterDirectory.onStorage = (peer) => network.receive(peer);
    this.contributions.announcements = new Announcements((lines) =>
      this.theaterDirectory.announce(lines),
    );
    library.onChange = (locations) =>
      void this.theaterDirectory.libraryChanged(locations).catch(() => {});
    // A viewer request or a synchronized group playing holds back the daily update.
    this.updates = this.theaterDirectory.updates = new Updates(store, {
      busy: () =>
        [...players.items.values()].some(
          (t) => t.sync || (t.current && !t.current.autoplay && t.state === 'playing'),
        ),
    });
    rooms.on('replay', (room, event) => this.replays.receive(room.url, event, room.name));
    // Connect the callbacks that require both sides to have been constructed.
    Object.assign(library, {
      network,
      contributions: this.contributions,
      sharedLibrary: this.sharedLibrary,
    });
  }

  // Closing sockets does not stop asynchronous handlers using the store.
  operatorHandler(handle) {
    return async (req, res) => {
      if (this.closing) return res.writeHead(503).end();
      const task = handle(req, res);
      this.requests.add(task);
      try {
        await task;
      } finally {
        this.requests.delete(task);
      }
    };
  }

  async start(operator, port, publicPort, refreshDisplay) {
    if (this.startup || this.closing) throw Error('Installation already started or stopped');
    this.startup = this.initialize(operator, port, publicPort, refreshDisplay);
    return this.startup;
  }

  async initialize(operator, port, publicPort, refreshDisplay) {
    const check = () => {
      if (this.closing) throw Error('Installation is shutting down');
    };
    process.env.RT2_YTDLP_DIR = this.youtubeRuntime.dir;
    await this.youtubeRuntime.init();
    check();
    check();
    this.players.apply(this.store.config());
    this.network.changed();
    this.youtubeRuntime.tick();
    void this.library.scan();
    this.upload = this.contributions.listen(publicPort);
    await once(this.upload, 'listening');
    check();
    this.operator = operator;
    operator.listen(port, '0.0.0.0');
    await once(operator, 'listening');
    check();
    this.timer = setInterval(() => {
      refreshDisplay();
      this.players.tick();
      this.network.tick();
      this.youtubeRuntime.tick();
      this.theaterDirectory.tick();
      this.updates.tick();
      this.recorder.tick();
      void this.mounts.tick();
      if (
        !this.library.pending &&
        (this.library.dirty || Date.now() - this.library.lastScan > 60000)
      )
        void this.library.scan();
    }, 1000);
  }

  close() {
    return (this.closing ??= this.stop());
  }

  async stop() {
    // Initialization may still be opening a listener or using the store.
    // Wait for its next shutdown checkpoint before tearing down resources.
    if (this.startup) await Promise.allSettled([this.startup]);
    clearInterval(this.timer);
    clearInterval(this.diagnosticsTimer);
    this.diagnostics.save();
    for (const server of [this.operator, this.upload]) {
      server?.close();
      server?.closeAllConnections();
    }
    this.changes.close();
    this.theaterDirectory.close();
    this.contributions.announcements.close();
    this.players.close();
    this.youtubeRuntime.close();
    const networkStopped = this.network.close();
    this.rooms.close();
    await Promise.allSettled([
      ...this.requests,
      this.duplicates.close(),
      this.contributions.close(),
      this.youtubeRuntime.pending,
      this.library.pending,
    ]);
    await Promise.allSettled([networkStopped, this.library.pending]);
    this.store.close();
  }
}
