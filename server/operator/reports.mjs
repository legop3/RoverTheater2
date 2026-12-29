// This installation's status, and its diagnostics document: everything needed
// to improve it. Every installation it shares with can read the document
// (network/reports.mjs), so it says nothing about where the libraries are.
import { redact } from '../diagnostics/problems.mjs';
import { hostState, processes } from '../diagnostics/host.mjs';
import { withoutLocations } from '../diagnostics/locations.mjs';
import { storageLabel } from '../storage/remote.mjs';

// desktop: { status(), hardware() } describes the display side for this process.
export function reports(installation, desktop) {
  const {
    store,
    library,
    players,
    network,
    youtubeRuntime,
    contributions,
    sharedLibrary,
    replays,
    theaterDirectory,
  } = installation;

  async function status() {
    const storage = network.storageStatus();
    return {
      ...desktop.status(),
      uptime: Math.floor(process.uptime()),
      library: library.status(),
      cache: storage.cache,
      storageJobs: storage.jobs,
      recentTransfers: storage.recentTransfers,
      copiesWait: storage.copiesWait,
      bufferPauses: storage.bufferPauses,
      youtubeRuntime: youtubeRuntime.status(),
      updates: await installation.updates.status(),
      problems: installation.diagnostics.recent(5),
      recorder: await installation.recorder.status(),
      sharedLibrary: sharedLibrary.status(),
      network: network.status(),
      contributions: contributions.stats(),
      replays: replays.status(),
      theaters: players.status(),
      theaterDirectory: theaterDirectory.status(),
    };
  }

  async function diagnostics() {
    const c = store.config();
    return withoutLocations(
      {
        at: Date.now(),
        name: c.network.name,
        uptime: Math.floor(process.uptime()),
        version: (await installation.updates.status()).running ?? null,
        host: { ...hostState(), processes: processes() },
        kubo: await network.kuboState(),
        // Each play of the last three hours, and mpv's reads through Kubo.
        plays: players.plays(),
        reads: await network.reads(),
        problems: installation.diagnostics.problems.slice().reverse(),
        chat: installation.diagnostics.chat.slice().reverse(),
        status: await status(),
        config: redact({ ...c, roots: c.roots.map(({ id, enabled }) => ({ id, enabled })) }),
      },
      c.roots,
      storageLabel,
    );
  }
  return { status, diagnostics };
}
