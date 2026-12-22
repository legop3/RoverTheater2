import { once } from 'node:events';
import { DuplicateScan } from './library/duplicates.mjs';
import { ReplayCapture } from './jobs/kinds/replay.mjs';
import { Store } from './store.mjs';
import { LibraryOperations } from './jobs/kinds/library.mjs';
import { Jobs } from './jobs/runner.mjs';
import { Library } from './library/scan.mjs';
import { Players } from './theater/player.mjs';
import { StorageNetwork } from './cache/network.mjs';
import { Contributions } from './public/contributions.mjs';
import { TheaterDirectory } from './mrr/directory.mjs';
import { Announcements } from './mrr/announcements.mjs';
import { Rooms } from './mrr/connection.mjs';
import { Mounts } from './storage/mounts.mjs';
import { YoutubeRuntime } from './theater/youtube.mjs';
import { MediaStorage } from './cache/media-storage.mjs';
import { SharedLibrary } from './peer/library.mjs';
import { Progressive } from './peer/progressive.mjs';
import { Updates } from './update.mjs';
import { Diagnostics, diagnosticsFile } from './diagnostics.mjs';

// One service graph, database, cache scheduler and heartbeat per installation.
export class Installation {
  constructor(data, playerOptions) {
    this.data = data;
    this.requests = new Set();
    this.diagnostics = new Diagnostics({file:diagnosticsFile(data)});
    const store = this.store = new Store(data);
    const pressure = this.pressure = new MediaStorage(store,data);
    const mounts = this.mounts = new Mounts(store);
    const library = this.library = new Library(store,{storage:pressure,mounts});
    mounts.onMounted = () => { library.dirty = true; };
    const rooms = this.rooms = new Rooms({home: () => store.config().mrrUrl});
    const network = this.network = new StorageNetwork(store,library,data,{pressure});
    this.youtubeRuntime = new YoutubeRuntime(data,{reserve:pressure.reserve.bind(pressure)});
    const players = this.players = new Players(library,store,{...playerOptions,rooms,youtube:this.youtubeRuntime});
    const jobs = this.jobs = new Jobs(store.db);
    this.operations = new LibraryOperations(library,jobs);
    this.duplicates = new DuplicateScan(library);
    this.contributions = new Contributions(store,data,{library,storage:pressure,operations:this.operations});
    this.sharedLibrary = new SharedLibrary(network,library,store);
    library.progressive = this.progressive = new Progressive(network,this.sharedLibrary);
    this.replays = new ReplayCapture(store,library,pressure,jobs);
    this.theaterDirectory = new TheaterDirectory(network.id,players,store,{rooms});
    this.theaterDirectory.diagnostics = this.diagnostics;
    this.theaterDirectory.cache = () => {
      const n = network.status(), storage = pressure.operatorStatus(network.storageEstimates());
      const whole = (x) => Number.isFinite(x) && x > 0 ? Math.round(x) : 0;
      return { shared: !!n.enabled, titles: n.localCount, used: whole(storage.cache.used),
        allocation: whole(storage.cache.maxBytes), peers: n.connectivity.connected,
        unreachable: n.connectivity.unreachable, up: whole(n.bandwidth?.uploadKbps), down: whole(n.bandwidth?.downloadKbps),
        transfers: storage.jobs.filter((j) => j.state === 'Transferring').length };
    };
    // Storage peers travel in the directory's presence (mrr/envelope.mjs).
    this.theaterDirectory.storage = () => network.storagePresence();
    this.theaterDirectory.onStorage = (peer) => network.receive(peer);
    this.contributions.announcements = new Announcements((lines) => this.theaterDirectory.announce(lines));
    library.onChange = (locations) => void this.theaterDirectory.libraryChanged(locations).catch(() => {});
    // A viewer request or a synchronized group playing holds back the daily update.
    this.updates = this.theaterDirectory.updates = new Updates(store,{busy:() => [...players.items.values()]
      .some((t) => t.sync || (t.current && !t.current.autoplay && t.state === 'playing'))});
    rooms.on('replay',(room,event) => this.replays.receive(room.url,event,room.name));
    // Connect the callbacks that require both sides to have been constructed.
    Object.assign(library,{network,replays:this.replays,contributions:this.contributions,sharedLibrary:this.sharedLibrary});
    pressure.reclaimReplicas = async (loc,bytes,options) => {
      const repo = network.repos.get(loc.id);
      if (repo?.info) await network.reclaimPlaybackSpace(repo.config.path,bytes,{repo,...options});
    };
  }

  // Closing sockets does not stop asynchronous handlers using the store.
  operatorHandler(handle) {
    return async (req,res) => {
      if (this.closing) return res.writeHead(503).end();
      const task = handle(req,res);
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
    this.startup = this.initialize(operator,port,publicPort,refreshDisplay);
    return this.startup;
  }

  async initialize(operator, port, publicPort, refreshDisplay) {
    const check = () => { if (this.closing) throw Error('Installation is shutting down'); };
    await this.pressure.init(this.data);
    check();
    process.env.RT2_YTDLP_DIR = this.youtubeRuntime.dir;
    await this.youtubeRuntime.init();
    check();
    await this.sharedLibrary.listen();
    await this.progressive.listen();
    check();
    this.players.apply(this.store.config());
    this.network.changed();
    this.youtubeRuntime.tick();
    void this.library.scan();
    this.upload = this.contributions.listen(publicPort);
    await once(this.upload,'listening');
    check();
    this.operator = operator;
    operator.listen(port,'0.0.0.0');
    await once(operator,'listening');
    check();
    this.timer = setInterval(() => {
      refreshDisplay();
      this.players.tick();
      void this.jobs.recover();
      this.network.tick();
      this.pressure.tick();
      this.youtubeRuntime.tick();
      this.theaterDirectory.tick();
      this.updates.tick();
      void this.mounts.tick();
      if (!this.library.pending && (this.library.dirty || Date.now()-this.library.lastScan > this.store.config().scanSeconds*1000))
        void this.library.scan();
    },1000);
  }

  close() {
    return this.closing ??= this.stop();
  }

  async stop() {
    // Initialization may still be opening a listener or using the store.
    // Wait for its next shutdown checkpoint before tearing down resources.
    if (this.startup) await Promise.allSettled([this.startup]);
    clearInterval(this.timer);
    clearInterval(this.diagnosticsTimer);
    this.diagnostics.save();
    for (const server of [this.operator,this.upload]) {
      server?.close();
      server?.closeAllConnections();
    }
    const jobsStopped = this.jobs.close();
    this.theaterDirectory.close();
    this.contributions.announcements.close();
    this.players.close();
    this.youtubeRuntime.close();
    const networkStopped = this.network.close();
    this.sharedLibrary.close();
    this.progressive.close();
    this.rooms.close();
    await Promise.allSettled([...this.requests,jobsStopped,this.duplicates.close(),this.contributions.close(),
      this.youtubeRuntime.pending,this.library.pending,this.library.mutation]);
    await this.pressure.close();
    await Promise.allSettled([networkStopped,this.library.pending]);
    this.store.close();
  }
}
