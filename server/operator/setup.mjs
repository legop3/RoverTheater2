// Setup: this machine's hardware and folders, and finding and browsing network storage.
import {
  adapterList,
  discoveryServices,
  discover,
  browse as browseRemote,
} from '../storage/remote.mjs';
import { hostBrowse } from '../storage/mounts.mjs';

export const setupRoutes = (desktop) => ({
  'GET /api/setup/lan-request': () => ({ services: discoveryServices() }),
  'GET /api/setup/hardware': () => desktop.hardware(),
  'GET /api/setup/host-folders': ({ query }) => hostBrowse(query.get('path') || '/'),
  'GET /api/storage/adapters': () => adapterList(),
  'GET /api/nas/discover': () => discover(),
  'POST /api/nas/browse': async ({ body }) => browseRemote(await body()),
});
