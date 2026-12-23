// rclone for the WebDAV, SFTP and FTP adapters: listing folders for the picker
// here, and the settings the mount helper gives `rclone mount`. Each adapter
// gives its rclone settings; the connection is passed as RCLONE_CONFIG_RT2_*
// environment variables, never as raw flags.
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { remotePath } from './common.mjs';

const flags = [
  '--config',
  '/dev/null',
  '--contimeout',
  '8s',
  '--timeout',
  '30s',
  '--retries',
  '1',
  '--low-level-retries',
  '2',
];

export async function obscure(secret) {
  if (!secret) return '';
  return new Promise((resolve, reject) => {
    const child = spawn('rclone', ['obscure', '-'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (c) => {
      out += c;
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve(out.trim()) : reject(Error('Cannot encode storage credential')),
    );
    child.stdin.on('error', () => {});
    child.stdin.end(secret + '\n');
  });
}

// settings(s, encode) gives {values: {TYPE, HOST, ...}, secrets, knownHosts?}.
// Only adapters choose options; never raw rclone flags or discovered values.
export async function rcloneEnvironment(s, settings, encode = obscure) {
  const { values, secrets = [], knownHosts } = await settings(s, encode);
  const env = Object.fromEntries(
    Object.entries(values).map(([k, v]) => ['RCLONE_CONFIG_RT2_' + k, String(v)]),
  );
  return { env, secrets: secrets.filter(Boolean), knownHosts };
}

// What the mount helper needs to run `rclone mount` read-only.
export async function rcloneMount(s, settings) {
  const { env, knownHosts } = await rcloneEnvironment(s, settings);
  return { type: 'rclone', env, path: s.folder, ...(knownHosts ? { knownHosts } : {}) };
}

// Folders below the connection's folder, for the picker.
export function rcloneList(s, settings, { runner = promisify(execFile) } = {}) {
  return async (relative = '', { timeout = 30000 } = {}) => {
    const { env, secrets, knownHosts } = await rcloneEnvironment(s, settings);
    const temp = knownHosts ? await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-ssh-')) : null;
    try {
      if (temp) {
        env.RCLONE_CONFIG_RT2_KNOWN_HOSTS_FILE = path.join(temp, 'known_hosts');
        await fs.writeFile(env.RCLONE_CONFIG_RT2_KNOWN_HOSTS_FILE, knownHosts + '\n', {
          mode: 0o600,
        });
      }
      const target = 'rt2:' + [s.folder, remotePath(relative)].filter(Boolean).join('/');
      const { stdout } = await runner('rclone', [...flags, 'lsjson', '--dirs-only', target], {
        env: { ...process.env, ...env },
        timeout,
        maxBuffer: 32 * 1024 * 1024,
      });
      return JSON.parse(stdout);
    } catch (e) {
      let message = String(e.stderr || e.message).slice(-1500);
      for (const secret of secrets) message = message.replaceAll(secret, '[redacted]');
      throw Error(message);
    } finally {
      if (temp) await fs.rm(temp, { recursive: true, force: true });
    }
  };
}
