// The updater sidecar: the only process with the Docker socket (PLAN 2.1).
// It has no network, media or database. The theater asks through a shared
// folder: request.json holds {id, mode}; status.json reports back.
//   check  pull the image and report whether it changed
//   apply  pull; if it changed, recreate this stack's containers on it
// It acts only on its own Compose project's containers that run its image.
import http from 'node:http';
import fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';

const DIR = process.env.RT2_UPDATE_DIR || '/run/rt-update';
const SOCKET = process.env.RT2_DOCKER_SOCKET || '/var/run/docker.sock';
const OLD = '-rt2-old';

export function docker(method, path, body, { socket = SOCKET, timeout = 600000 } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ socketPath: socket, method, path, timeout,
      headers: data ? { 'content-type': 'application/json', 'content-length': data.length } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        if (res.statusCode >= 400) return reject(Object.assign(Error(errorText(text) || method + ' ' + path + ': ' + res.statusCode), { status: res.statusCode }));
        try { resolve(text ? JSON.parse(text) : null); } catch { resolve(text); }
      });
    });
    req.on('timeout', () => req.destroy(Error('Docker did not answer')));
    req.on('error', reject);
    req.end(data);
  });
}
const errorText = (text) => { try { return JSON.parse(text).message; } catch { return text.slice(0, 300); } };

// Settings for a replacement container: everything the container was given,
// minus what came from the old image, so the new image's defaults apply.
// ids maps old container IDs and names to their replacements.
export function replacement(c, oldImage, image, ids) {
  const config = structuredClone(c.Config), base = oldImage?.Config || {};
  for (const key of ['Entrypoint', 'Cmd', 'WorkingDir', 'User', 'Healthcheck', 'StopSignal', 'ExposedPorts', 'Volumes', 'Shell', 'OnBuild'])
    if (isDeepStrictEqual(config[key] ?? null, base[key] ?? null)) delete config[key];
  config.Env = (config.Env || []).filter((e) => !(base.Env || []).includes(e));
  config.Labels = Object.fromEntries(Object.entries(config.Labels || {}).filter(([k, v]) => base.Labels?.[k] !== v));
  // Docker fills in the hostname; a shared or host network decides it.
  const shared = c.HostConfig.NetworkMode?.startsWith('container:') || c.HostConfig.NetworkMode === 'host';
  if (shared || config.Hostname === c.Id.slice(0, 12)) delete config.Hostname;
  if (shared) delete config.Domainname;
  config.Image = image;
  const swap = (ref) => ids.get(ref) ?? ref;
  const host = structuredClone(c.HostConfig);
  if (host.NetworkMode?.startsWith('container:')) host.NetworkMode = 'container:' + swap(host.NetworkMode.slice(10));
  host.VolumesFrom = host.VolumesFrom?.map((v) => { const [ref, ...mode] = v.split(':'); return [swap(ref), ...mode].join(':'); }) ?? null;
  const endpoints = host.NetworkMode?.startsWith('container:') || ['none', 'host'].includes(host.NetworkMode) ? {}
    : Object.fromEntries(Object.entries(c.NetworkSettings?.Networks || {}).map(([name, n]) => [name, {
      Aliases: (n.Aliases || []).filter((a) => a !== c.Id.slice(0, 12)), IPAMConfig: n.IPAMConfig, Links: n.Links, DriverOpts: n.DriverOpts }]));
  return { ...config, HostConfig: host, NetworkingConfig: { EndpointsConfig: endpoints } };
}

// Containers a container needs to exist first (shared network or volumes).
const needs = (c) => [c.HostConfig.NetworkMode?.startsWith('container:') ? c.HostConfig.NetworkMode.slice(10) : null,
  ...(c.HostConfig.VolumesFrom || []).map((v) => v.split(':')[0])].filter(Boolean);
const named = (c, ref) => c.Id === ref || c.Id.startsWith(ref) || c.Name === '/' + ref || c.Name === ref;
export function order(containers) {
  const done = [], left = [...containers];
  while (left.length) {
    const i = left.findIndex((c) => needs(c).every((ref) => !left.some((o) => o !== c && named(o, ref))));
    done.push(...left.splice(i < 0 ? 0 : i, 1));
  }
  return done;
}

export class Updater {
  constructor({ api = docker, dir = DIR, self = process.env.HOSTNAME, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), healthWait = 180000 } = {}) {
    Object.assign(this, { api, dir, self, sleep, healthWait });
  }
  async write(status) {
    this.status = { ...this.status, ...status, heartbeat: Date.now() };
    const tmp = this.dir + '/status.json.tmp';
    await fs.writeFile(tmp, JSON.stringify(this.status), { mode: 0o644 });
    await fs.rename(tmp, this.dir + '/status.json');
  }
  // This container, its image reference and the stack's containers on that image.
  async stack() {
    const me = await this.api('GET', '/containers/' + this.self + '/json');
    const project = me.Config.Labels?.['com.docker.compose.project'];
    if (!project) throw Error('The updater must run in the Compose stack');
    const image = me.Config.Image;
    if (image.includes('@')) throw Error('The image is pinned to a digest; nothing to update');
    const list = await this.api('GET', '/containers/json?all=1&filters=' +
      encodeURIComponent(JSON.stringify({ label: ['com.docker.compose.project=' + project] })));
    const all = await Promise.all(list.map((x) => this.api('GET', '/containers/' + x.Id + '/json')));
    const containers = all.filter((c) => c.Config.Image === image && !c.Name.endsWith(OLD));
    return { me, image, containers };
  }
  async pull(image) {
    const at = image.lastIndexOf(':'), tagged = at > image.lastIndexOf('/');
    const query = new URLSearchParams({ fromImage: tagged ? image.slice(0, at) : image, tag: tagged ? image.slice(at + 1) : 'latest' });
    const out = await this.api('POST', '/images/create?' + query);
    const failed = (typeof out === 'string' ? out : JSON.stringify(out ?? '')).split('\n').map((l) => { try { return JSON.parse(l).error; } catch { return null; } }).find(Boolean);
    if (failed) throw Error(failed);
    return this.api('GET', '/images/' + encodeURIComponent(image) + '/json');
  }
  version(img) {
    const digest = img.RepoDigests?.[0]?.split('@')[1] || img.Id;
    return { digest, created: img.Created };
  }
  async run(request) {
    const { me, image, containers } = await this.stack();
    await this.write({ state: 'checking', request: request.id, error: null });
    // Read the running images before the pull: with the containerd image store
    // an image whose tag moves away can no longer be looked up by ID.
    const before = new Map();
    for (const c of containers)
      if (!before.has(c.Image)) before.set(c.Image, await this.api('GET', '/images/' + c.Image + '/json').catch(() => null));
    const running = before.get(me.Image) ? this.version(before.get(me.Image)) : this.status?.running ?? null;
    const img = await this.pull(image);
    const stale = containers.filter((c) => c.Image !== img.Id);
    const checked = Date.now();
    if (!stale.length) return this.write({ state: 'current', checked, running, latest: this.version(img) });
    if (request.mode !== 'apply') return this.write({ state: 'available', checked, running, latest: this.version(img) });
    // Report first: the theater answers chat before it is stopped.
    await this.write({ state: 'updating', checked, latest: this.version(img) });
    await this.sleep(3000);
    await this.recreate(order(stale.filter((c) => c.Id !== me.Id)), image, img.Id, true, before);
    await this.write({ state: 'updated', running: this.version(img) });
    if (stale.some((c) => c.Id === me.Id)) await this.replaceSelf(me, image);
  }
  // Replace containers in dependency order; restore the old ones on any failure.
  async recreate(list, image, imageId, waitHealthy, images = new Map()) {
    const ids = new Map(), done = [];
    try {
      for (const c of list) {
        if (!images.has(c.Image)) images.set(c.Image, await this.api('GET', '/images/' + c.Image + '/json').catch(() => null));
        const name = c.Name.replace(/^\//, '');
        await this.api('POST', '/containers/' + c.Id + '/stop?t=30').catch((e) => { if (e.status !== 304) throw e; });
        await this.api('POST', '/containers/' + c.Id + '/rename?name=' + encodeURIComponent(name + OLD));
        done.push({ old: c, name });
        const made = await this.api('POST', '/containers/create?name=' + encodeURIComponent(name), replacement(c, images.get(c.Image), image, ids));
        done.at(-1).id = made.Id;
        for (const ref of [c.Id, c.Id.slice(0, 12), name]) ids.set(ref, made.Id);
        await this.api('POST', '/containers/' + made.Id + '/start');
      }
      if (waitHealthy) await this.healthy(done.map((d) => d.id));
    } catch (e) {
      for (const d of [...done].reverse()) {
        if (d.id) await this.api('DELETE', '/containers/' + d.id + '?force=1').catch(() => {});
        await this.api('POST', '/containers/' + d.old.Id + '/rename?name=' + encodeURIComponent(d.name)).catch(() => {});
      }
      for (const d of done) await this.api('POST', '/containers/' + d.old.Id + '/start').catch(() => {});
      throw Error('Update failed and the previous version was restored: ' + e.message);
    }
    for (const d of done) await this.api('DELETE', '/containers/' + d.old.Id + '?force=1').catch(() => {});
    for (const id of images.keys()) if (id !== imageId) await this.api('DELETE', '/images/' + id).catch(() => {});
  }
  // Wait until every new container with a healthcheck reports healthy.
  async healthy(ids) {
    const until = Date.now() + this.healthWait;
    for (;;) {
      const states = await Promise.all(ids.map((id) => this.api('GET', '/containers/' + id + '/json').then((c) => c.State)));
      if (states.some((s) => !s.Running)) throw Error('A new container stopped');
      if (states.every((s) => !s.Health || s.Health.Status === 'healthy')) return;
      if (Date.now() > until) throw Error('The new theater did not become healthy');
      await this.sleep(2000);
    }
  }
  // A container cannot recreate itself: a one-shot helper from the new image does it.
  async replaceSelf(me, image) {
    // Requests from now on wait for the replacement; this container is about to go.
    this.replacing = true;
    const socket = me.Mounts.find((m) => m.Destination === SOCKET)?.Source || SOCKET;
    const helper = await this.api('POST', '/containers/create', {
      Image: image, User: '0:0', Entrypoint: ['node', '/app/server/updater.mjs'], Cmd: ['--replace', me.Id],
      HostConfig: { Binds: [socket + ':' + SOCKET], AutoRemove: true, NetworkMode: 'none', CapDrop: ['ALL'],
        SecurityOpt: ['label=disable', 'no-new-privileges:true'], ReadonlyRootfs: true },
    });
    await this.api('POST', '/containers/' + helper.Id + '/start');
  }
  async serve() {
    // Keep the last result across a restart, such as the replacement after an update.
    try { this.status = JSON.parse(await fs.readFile(this.dir + '/status.json', 'utf8')); } catch {}
    const me = await this.api('GET', '/containers/' + this.self + '/json').catch(() => null);
    const img = me && await this.api('GET', '/images/' + me.Image + '/json').catch(() => null);
    await this.write({ ...(this.status?.state ? {} : { state: 'idle' }), ...(img ? { running: this.version(img) } : {}) });
    for (;;) {
      let request = null;
      if (!this.replacing) try { request = JSON.parse(await fs.readFile(this.dir + '/request.json', 'utf8')); } catch {}
      if (request) {
        await fs.rm(this.dir + '/request.json', { force: true });
        if (typeof request.id === 'string' && request.id.length <= 64 && ['check', 'apply'].includes(request.mode))
          await this.run(request).catch((e) => this.write({ state: 'failed', request: request.id, error: String(e.message).slice(0, 500) }));
      } else if (Date.now() - this.status.heartbeat > 30000) await this.write({});
      await this.sleep(2000);
    }
  }
}

if (import.meta.url === 'file://' + process.argv[1]) {
  const at = process.argv.indexOf('--replace');
  if (at > 0) {
    const updater = new Updater();
    const old = await docker('GET', '/containers/' + process.argv[at + 1] + '/json');
    await new Promise((r) => setTimeout(r, 2000));
    await updater.recreate([old], old.Config.Image, null, false);
  } else await new Updater().serve();
}
