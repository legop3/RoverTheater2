// rclone backend shared by the SMB, WebDAV, SFTP and FTP adapters. Each
// adapter gives its rclone settings; the connection is passed as
// RCLONE_CONFIG_RT2_* environment variables, never as raw flags.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { remotePath } from './common.mjs';
import { readProcess, writeProcess } from '../process.mjs';

const flags = ['--config', '/dev/null', '--contimeout', '8s', '--timeout', '30s', '--retries', '1', '--low-level-retries', '2'];

export async function obscure(secret) {
  if (!secret) return '';
  return new Promise((resolve, reject) => {
    const child = spawn('rclone', ['obscure', '-'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(out.trim()) : reject(Error('Cannot encode storage credential')));
    child.stdin.on('error', () => {});
    child.stdin.end(secret + '\n');
  });
}

// settings(s, encode) gives the rclone options for the remote, as
// {values: {TYPE, HOST, ...}, secrets: [...], close}. Only adapters choose
// options; never accept raw rclone flags or configuration from discovery.
export async function remoteEnvironment(s, settings, { encode = obscure } = {}) {
  const env = { ...process.env };
  // Remove inherited values for this private remote before constructing it.
  for (const k of Object.keys(env)) if (k.startsWith('RCLONE_CONFIG_RT2_')) delete env[k];
  const { values, secrets = [], close = async () => {} } = await settings(s, encode);
  for (const [key, value] of Object.entries(values)) env['RCLONE_CONFIG_RT2_' + key] = String(value);
  return { env, secrets: secrets.filter(Boolean), close };
}

// root(s): the path below the rclone remote where the configured folder starts.
export function rcloneStorage(s, { settings, root = () => '' }, { runner = promisify(execFile) } = {}) {
  const name = (relative = '') => 'rt2:' + [root(s), s.folder, remotePath(relative)].filter(Boolean).join('/');
  const run = async (args, timeout = 30000) => {
    const connection = await remoteEnvironment(s, settings);
    try {
      return (await runner('rclone', [...flags, ...args],
        { env: connection.env, timeout, maxBuffer: 32 * 1024 * 1024 })).stdout;
    } catch (e) {
      let message = String(e.stderr || e.message).slice(-1500);
      for (const secret of connection.secrets) message = message.replaceAll(secret, '[redacted]');
      throw Error(message);
    } finally {
      await connection.close();
    }
  };
  const open = async args => ({ bin: 'rclone', args: [...flags, ...args], ...(await remoteEnvironment(s, settings)) });
  return {
    list: async (relative, { recursive, only } = {}, { timeout } = {}) => JSON.parse(await run(['lsjson',
      ...(recursive ? ['--recursive'] : []), ...(only ? ['--' + only + '-only'] : []), name(relative)], timeout)),
    stat: async (relative, { timeout } = {}) => JSON.parse(await run(['lsjson', '--stat', name(relative)], timeout)),
    about: async ({ timeout } = {}) => JSON.parse(await run(['about', '--json', name()], timeout)),
    mkdir: (relative, { timeout } = {}) => run(['mkdir', name(relative)], timeout),
    remove: (relative, { timeout } = {}) => run(['deletefile', name(relative)], timeout),
    read: async (relative, { offset = 0, count = null, signal } = {}) => readProcess(await open(['cat', name(relative),
      '--offset', String(offset), ...(count === null ? [] : ['--count', String(count)])]), signal),
    write: async (relative, source, size, signal) =>
      writeProcess(await open(['rcat', name(relative), '--size', String(size)]), source, signal),
  };
}
