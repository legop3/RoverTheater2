// Common native file-service connection descriptor. Secrets are kept in
// environment variables or a private temporary known_hosts file, never in URLs.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

export const remoteProtocols = ['sftp', 'webdav', 'ftp', 'ftps', 's3'];
const text = (v, max = 1000) => {
  if (typeof v !== 'string' || v.length > max || /[\x00-\x1f\x7f]/.test(v))
    throw Error('Invalid storage connection field');
  return v;
};
export function remotePath(v = '') {
  const value = text(v, 2000);
  if (value.includes('\\') || value.split('/').some((x) => x === '..' || x === '.'))
    throw Error('Invalid storage folder');
  return value.split('/').filter(Boolean).join('/');
}

export function validateRemote(input) {
  const protocol = input.protocol;
  if (!remoteProtocols.includes(protocol)) throw Error('Unsupported native storage protocol');
  const remote = { protocol, folder: remotePath(input.folder || ''),
    user: text(input.user ?? '', 200), password: text(input.password ?? '') };
  if (['webdav', 's3'].includes(protocol)) {
    const u = new URL(text(input.url || '', 2000));
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash)
      throw Error('Enter an HTTP(S) storage endpoint without embedded credentials');
    remote.url = u.href;
    if (protocol === 's3') {
      remote.bucket = remotePath(input.bucket || '');
      if (remote.bucket.includes('/')) throw Error('Choose one S3 bucket');
      remote.region = text(input.region || 'us-east-1', 100);
    }
  } else {
    remote.host = text(input.host || '', 253).trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(remote.host)) throw Error('Enter a hostname or IPv4 address');
    remote.port = Number(input.port || (protocol === 'sftp' ? 22 : protocol === 'ftps' ? 990 : 21));
    if (!Number.isInteger(remote.port) || remote.port < 1 || remote.port > 65535)
      throw Error('Invalid storage port');
    if (protocol === 'sftp') {
      // No silent downgrade to unverified SSH connections. Accept the public
      // known_hosts entry obtained from the server administrator.
      remote.hostKey = String(input.hostKey || '').trim();
      if (remote.hostKey.length > 16000 || !/^(?:[^\s]+) (?:ssh-|ecdsa-)[^\s]+ [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(remote.hostKey))
        throw Error('Enter the trusted server SSH known_hosts line');
    }
  }
  return remote;
}

export function remoteIdentity(s) {
  const { password, ...identity } = validateRemote(s);
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 16);
}

export function remoteName(s, relative = '') {
  return 'rt2:' + [s.protocol === 's3' ? s.bucket : '', s.folder, remotePath(relative)].filter(Boolean).join('/');
}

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
      if (s.protocol === 'webdav') {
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

export async function runRemote(input, args, runner, { timeout = 30000 } = {}) {
  const connection = await remoteEnvironment(input);
  try {
    return (await runner('rclone', [
      '--config', '/dev/null', '--contimeout', '8s', '--timeout', '30s',
      '--retries', '1', '--low-level-retries', '2', ...args,
    ], { env: connection.env, timeout, maxBuffer: 32 * 1024 * 1024 })).stdout;
  } catch (e) {
    let message = String(e.stderr || e.message).slice(-1500);
    for (const secret of connection.secrets) message = message.replaceAll(secret, '[redacted]');
    throw Error(message);
  } finally {
    await connection.close();
  }
}

export function remoteLabel(s) {
  return s.protocol + '://' + (s.host || new URL(s.url).host) + '/' +
    [s.bucket, s.folder].filter(Boolean).join('/');
}
