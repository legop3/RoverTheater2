// The installation's configuration: reading it, and saving it validated and
// applied to every subsystem.
import { validateConfig } from '../app/config.mjs';
import { failure } from '../app/http.mjs';
import { storageLabel } from '../storage/remote.mjs';

export function settingsRoutes(installation) {
  const { store, library, players, network, theaterDirectory } = installation;
  // Save a validated configuration and apply it to every subsystem.
  async function saveConfig({ req, res, body }) {
    const next = validateConfig(await body());
    const revision = store.revision,
      previous = store.config();
    if (installation.closing || req.aborted || res.destroyed) return;
    if (store.revision !== revision) throw failure(409, 'Settings changed. Reload and try again.');
    const c = store.saveConfig(next);
    players.apply(c);
    network.changed();
    theaterDirectory.lastPublish = -Infinity;
    if (JSON.stringify(c.roots) !== JSON.stringify(previous.roots)) {
      library.invalidate();
      void library.scan();
    }
    return described(c);
  }
  // The configuration with each storage location's label and whether the
  // library is writable now, for the operator page. Saving drops both again.
  const described = (c) => ({
    ...c,
    cache: { ...c.cache, label: storageLabel(c.cache) },
    roots: c.roots.map((r) => ({ ...r, label: storageLabel(r) })),
  });
  return {
    'GET /api/config': () => described(store.config()),
    'PUT /api/config': saveConfig,
    'POST /api/rescan': async ({ body }) => {
      await body();
      void library.scan();
      return { ok: true };
    },
  };
}
