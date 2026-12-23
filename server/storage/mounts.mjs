// The theater's side of the mount helper (server/mounts.py, PLAN.md 2.4).
// Every library and the cache location is a folder: a container folder, or
// /media/mounts/<id>, where the helper mounts network storage and host folders.
import http from 'node:http';
import fs from 'node:fs/promises';
import { adapter } from './remote.mjs';
import { MEDIA } from './local.mjs';

export const MOUNTS = MEDIA + '/mounts';
const SOCKET = process.env.RT2_MOUNTS_SOCKET || '/run/rt-mounts/mounts.sock';

function request(method, url, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        socketPath: SOCKET,
        method,
        path: url,
        timeout: 30000,
        headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const out = JSON.parse(Buffer.concat(chunks).toString() || '{}');
            res.statusCode === 200
              ? resolve(out)
              : reject(Error(out.error || 'The mount helper refused'));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(Error('The mount helper did not answer')));
    req.on('error', () =>
      reject(Error('The mount helper is not running: add the mounts service from compose.yaml')),
    );
    req.end(data);
  });
}

// Folders and drives on this computer, for the folder picker.
export const hostBrowse = (path = '/') =>
  request('GET', '/browse?path=' + encodeURIComponent(path));

// Whether a folder is a mount of its own rather than the empty folder below it.
export async function isMounted(folder) {
  const [a, b] = await Promise.all([fs.stat(folder), fs.stat(MOUNTS)]);
  return a.dev !== b.dev;
}

export class Mounts {
  constructor(store) {
    Object.assign(this, { store, state: {}, sent: null, at: 0, error: null });
  }
  // What to mount: every enabled library and the cache when they are remote.
  async wanted() {
    const c = this.store.config();
    const locations = [
      ...c.roots.filter((r) => r.enabled && r.remote),
      ...(c.cache.remote ? [{ id: 'cache', ...c.cache }] : []),
    ];
    return Promise.all(
      locations.map(async (l) => ({
        id: l.id,
        ...(await adapter(l.remote.protocol).mount(l.remote)),
      })),
    );
  }
  // Send the wanted mounts when they change, and read the state every few seconds.
  async tick(now = Date.now()) {
    if (this.busy || now - this.at < 3000) return;
    this.busy = true;
    try {
      const signature = JSON.stringify(
        this.store
          .config()
          .roots.map((r) => [r.id, r.enabled, r.remote])
          .concat([this.store.config().cache]),
      );
      const before = this.state;
      if (signature !== this.sent) {
        this.state = await request('PUT', '/mounts', { mounts: await this.wanted() });
        this.sent = signature;
      } else this.state = await request('GET', '/mounts');
      this.error = null;
      // A library mounted since the last look is scanned at once.
      if (
        Object.entries(this.state).some(
          ([id, s]) => s.state === 'mounted' && before[id]?.state !== 'mounted',
        )
      )
        this.onMounted?.();
    } catch (e) {
      this.error = e.message;
      this.sent = null;
    } finally {
      this.at = now;
      this.busy = false;
    }
  }
  // Throw unless a remote location is mounted now, with the helper's reason.
  async ready(location) {
    if (!location.remote) return;
    if (await isMounted(location.path).catch(() => false)) return;
    const s = this.state[location.id];
    throw Error(this.error || (s?.state === 'error' ? 'Cannot mount: ' + s.error : 'Mounting…'));
  }
}
