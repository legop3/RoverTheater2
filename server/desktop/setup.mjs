// Read-only setup helpers for display/audio detection, folder browsing and MRR instance suggestions.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DIRECTORY } from '../mrr/connection.mjs';
const exec = promisify(execFile);
// Convert mpv's audio-device list into stable selectable IDs and friendly labels.
export function parseAudio(text) {
  return [...text.matchAll(/^\s*'([^'\r\n]+)'\s*\((.+)\)\s*$/gm)].map((m) => ({
    id: m[1],
    name: m[2],
  }));
}
// Extract unique output names from wayland-info.
export function parseWayland(text) {
  return [
    ...new Set(
      [...text.matchAll(/^\s*name:\s*['"]?([a-zA-Z0-9_.-]+)['"]?\s*$/gm)].map((m) => m[1]),
    ),
  ].map((id) => ({ id, name: id }));
}
// Extract connected displays from xrandr.
export function parseX11(text) {
  return [...text.matchAll(/^(\S+)\s+connected(?:\s+primary)?\b/gm)].map((m) => ({
    id: m[1],
    name: m[1],
  }));
}
// Run hardware probes concurrently with deadlines and report individual errors without aborting the UI.
export async function hardware(display) {
  const errors = [],
    run = async (bin, args) => {
      try {
        const r = await exec(bin, args, { timeout: 5000, maxBuffer: 1024 * 1024 });
        return r.stdout + '\n' + r.stderr;
      } catch (e) {
        errors.push(bin + ': ' + String(e.stderr || e.message).slice(-300));
        return '';
      }
    };
  const [outputs, audio] = await Promise.all([
    display.wayland ? run('wayland-info', []) : display.x11 ? run('xrandr', ['--query']) : '',
    display.audio ? run('mpv', ['--no-config', '--audio-device=help']) : '',
  ]);
  return {
    headless: display.headless,
    outputs: display.wayland ? parseWayland(outputs) : parseX11(outputs),
    audio: parseAudio(audio),
    errors,
  };
}
// Browse only directories under the real /media boundary and report mount identity hints and write access.
export async function mountedFolders(value = '/media') {
  const root = await fs.realpath('/media'),
    actual = await fs.realpath(path.resolve(value));
  if (actual !== root && !actual.startsWith(root + '/'))
    throw Error('Select a folder inside /media');
  const entries = (await fs.readdir(actual, { withFileTypes: true }))
    .filter((x) => x.isDirectory() && !x.isSymbolicLink() && !x.name.startsWith('.'))
    .map((x) => ({ name: x.name, path: path.join(value, x.name) }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 2000);
  const stat = await fs.statfs(actual);
  let writable = false;
  try {
    await fs.access(actual, 2);
    writable = true;
  } catch {}
  const mounts = await fs.readFile('/proc/self/mountinfo', 'utf8');
  const mounted = mounts.split('\n').some((l) => l.split(' ')[4]?.replace(/\\040/g, ' ') === value);
  return {
    path: value,
    entries,
    free: stat.bavail * stat.bsize,
    capacity: stat.blocks * stat.bsize,
    writable,
    mounted,
  };
}
// Read and validate the existing MRR instance directory for setup suggestions.
export async function instances() {
  const r = await fetch(DIRECTORY, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw Error('MRR directory HTTP ' + r.status);
  const list = await r.json();
  if (!Array.isArray(list)) throw Error('Invalid MRR directory');
  return list
    .flatMap((x) => {
      try {
        const u = new URL(x.url);
        if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return [];
        return [{ url: u.origin, name: String(x.name || u.host).slice(0, 100) }];
      } catch {
        return [];
      }
    })
    .slice(0, 64);
}
