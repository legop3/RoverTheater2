// rclone backend for SMB, WebDAV, SFTP, FTP(S) and S3. The connection is
// passed as RCLONE_CONFIG_RT2_* environment variables, never as raw flags.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validateRemote, remotePath } from './remote.mjs';
import { readProcess, writeProcess } from './process.mjs';

const flags = ['--config', '/dev/null', '--contimeout', '8s', '--timeout', '30s', '--retries', '1', '--low-level-retries', '2'];

async function obscure(secret) {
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

// Connection-specific options are allowlisted; never accept raw rclone flags
// or arbitrary configuration from a discovery announcement.
export async function remoteEnvironment(input, { encode = obscure } = {}) {
  const s = validateRemote(input);
  const env = { ...process.env };
  // Remove inherited values for this private remote before constructing it.
  for (const k of Object.keys(env)) if (k.startsWith('RCLONE_CONFIG_RT2_')) delete env[k];
  const put = (key, value) => { env['RCLONE_CONFIG_RT2_' + key] = String(value); };
  let temp = null, hidden = '';
  try {
    put('TYPE', s.protocol === 'ftps' ? 'ftp' : s.protocol);
    if (s.protocol === 's3') {
      put('PROVIDER', 'Other');
      put('ENDPOINT', s.url);
      put('REGION', s.region);
      put('ENV_AUTH', 'false');
      put('ACCESS_KEY_ID', s.user);
      put('SECRET_ACCESS_KEY', s.password);
      put('FORCE_PATH_STYLE', 'true');
    } else {
      hidden = await encode(s.password);
      put('USER', s.user || (['ftp', 'ftps'].includes(s.protocol) ? 'anonymous' : ''));
      put('PASS', hidden);
      if (s.protocol === 'smb') {
        put('HOST',s.host); put('USER',s.user || 'guest'); put('DOMAIN',s.domain || 'WORKGROUP');
      } else if (s.protocol === 'webdav') {
        put('URL', s.url);
        put('VENDOR', 'other');
      } else {
        put('HOST', s.host);
        put('PORT', s.port);
        if (s.protocol === 'ftps') put('TLS', 'true');
        if (s.protocol === 'sftp') {
          temp = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-ssh-'));
          const known = path.join(temp, 'known_hosts');
          await fs.writeFile(known, s.hostKey + '\n', { mode: 0o600 });
          put('KNOWN_HOSTS_FILE', known);
          put('DISABLE_HASHCHECK', 'true');
        }
      }
    }
    return { env, secrets: [s.password, hidden].filter(Boolean),
      close: async () => { if (temp) await fs.rm(temp, { recursive: true, force: true }); } };
  } catch (e) {
    if (temp) await fs.rm(temp, { recursive: true, force: true });
    throw e;
  }
}

export function rcloneStorage(s, { runner = promisify(execFile) } = {}) {
  const name = (relative = '') => 'rt2:' + [s.protocol === 's3' ? s.bucket : s.protocol === 'smb' ? s.share : '',
    s.folder, remotePath(relative)].filter(Boolean).join('/');
  const run = async (args, timeout = 30000) => {
    const connection = await remoteEnvironment(s);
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
  const open = async args => ({ bin: 'rclone', args: [...flags, ...args], ...(await remoteEnvironment(s)) });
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
