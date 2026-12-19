import { once } from 'node:events';
import { DuplicateScan } from './duplicate-scan.mjs';
import { ReplayCapture } from './replay-capture.mjs';
import { Store } from './store.mjs';
import { LibraryOperations } from './library-operations.mjs';
import { Library } from './library.mjs';
import { Players } from './player.mjs';
import { StorageNetwork } from './network.mjs';
import { Contributions } from './contributions.mjs';
import { TheaterDirectory } from './theater-directory.mjs';
import { Nas } from './nas.mjs';
import { YoutubeRuntime } from './youtube-runtime.mjs';
import { MediaStorage } from './media-storage.mjs';
import { SharedLibrary } from './shared-library.mjs';

// One service graph, database, cache scheduler and heartbeat per installation.
export class Installation {
  constructor(data, playerOptions) {
    this.data = data;
    this.requests = new Set();
    const store = this.store = new Store(data);
    const pressure = this.pressure = new MediaStorage(store,data);
    const nas = this.nas = new Nas(store,data,{storage:pressure});
    const library = this.library = new Library(store,{storage:pressure,nas});
    const network = this.network = new StorageNetwork(store,library,data,{pressure});
    const players = this.players = new Players(library,store,playerOptions);
    this.operations = new LibraryOperations(library);
    this.duplicates = new DuplicateScan(library);
    this.contributions = new Contributions(store,data,{library,storage:pressure});
    this.sharedLibrary = new SharedLibrary(network,library,store,nas);
    this.replays = new ReplayCapture(store,library,pressure);
    this.theaterDirectory = new TheaterDirectory(network.id,players,store,{replays:this.replays});
    this.youtubeRuntime = new YoutubeRuntime(data,{reserve:pressure.reserve.bind(pressure)});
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
    await this.pressure.listen();
    check();
    process.env.RT2_YTDLP_DIR = this.youtubeRuntime.dir;
    await this.youtubeRuntime.init();
    check();
    await this.sharedLibrary.listen();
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
      if (!this.library.pending && this.library.lastScan) void this.operations.recover();
      void this.contributions.recover();
      void this.replays.tick();
      this.network.tick();
      this.pressure.tick();
      this.youtubeRuntime.tick();
      this.theaterDirectory.tick();
      if (!this.library.pending && Date.now()-this.library.lastScan > this.store.config().scanSeconds*1000)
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
    for (const server of [this.operator,this.upload]) {
      server?.close();
      server?.closeAllConnections();
    }
    this.operations.controller.abort();
    this.theaterDirectory.close();
    this.players.close();
    this.youtubeRuntime.close();
    const networkStopped = this.network.close();
    this.sharedLibrary.close();
    await Promise.allSettled([...this.requests,this.duplicates.close(),this.replays.close(),this.contributions.close(),
      this.youtubeRuntime.pending,this.library.pending,this.library.mutation]);
    await this.pressure.close();
    await Promise.allSettled([networkStopped,this.library.pending]);
    this.store.close();
  }
}
