// What the repository's groups of methods share: content IDs, paths, Kubo's
// command line and whole-file writes.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

export const CID = /^b[a-z2-7]{20,120}$/;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const repoPath = (s) => path.join(s.path, '.rovertheater2-ipfs');

// Kubo adds a file by reference (--nocopy) only below the folder that holds
// its repository. The image links /rt2-ipfs to /tmp/rt2-ipfs, which points at
// the repository, so that folder is / and any library path can be added.
// The cache leaves this much of its drive free for everything else.
export const RESERVE = 1e9;

export const HOME = '/rt2-ipfs',
  LINK = '/tmp/rt2-ipfs';

// Write a file whole: a temporary file of its own, renamed into place.
let writes = 0;

export async function atomic(file, data) {
  const tmp = file + '.' + process.pid + '-' + ++writes + '.tmp';
  try {
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

// Run a Kubo command with a deadline.
export function command(
  args,
  env,
  { timeout = 30000, limit = 4 * 1024 * 1024, input, signal, stderr = () => {} } = {},
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const p = spawn('ipfs', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const abort = () => {
      failure = signal.reason;
      p.kill('SIGKILL');
    };
    signal?.addEventListener('abort', abort, { once: true });
    let size = 0,
      err = '',
      out = [],
      failure = null;
    const timer = setTimeout(() => {
      failure = Error('IPFS command timed out');
      p.kill('SIGKILL');
    }, timeout);
    timer.unref();
    p.stdout.on('data', (v) => {
      size += v.length;
      if (size > limit) {
        failure = Error('IPFS response too large');
        p.kill('SIGKILL');
      } else out.push(v);
    });
    p.stderr.on('data', (v) => {
      err = (err + v).slice(-4000);
      stderr(String(v));
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (failure || code !== 0) reject(failure || Error(err.trim() || 'IPFS exited ' + code));
      else resolve(Buffer.concat(out).toString().trim());
    });
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  });
}
