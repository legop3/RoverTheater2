// Main-process side of the private desktop-worker connection. The worker alone has host desktop access.

import net from 'node:net';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
// Substitute a Node proxy for mpv while retaining the same spawn/IPC interface.
export const desktopSpawn = (_bin, args, opts) =>
  spawn(
    process.execPath,
    [fileURLToPath(new URL('./desktop-client.mjs', import.meta.url)), ...args],
    opts,
  );
// Generate a fresh private authentication token and publish it atomically with restrictive permissions.
export async function initDesktop() {
  await fs.mkdir('/data', { recursive: true });
  const token = randomBytes(32).toString('hex');
  const temp = '/data/desktop-token.tmp';
  await fs.writeFile(temp, token, { mode: 0o600 });
  await fs.chmod(temp, 0o600);
  await fs.rename(temp, '/data/desktop-token');
}
// Query the worker's hardware probe, bounding response size and time; failures become headless diagnostics.
export async function desktopHardware() {
  const token = await fs.readFile('/data/desktop-token', 'utf8');
  return new Promise((resolve) => {
    let data = '',
      done = false;
    const s = net.createConnection({ host: '127.0.0.1', port: 17880 });
    const finish = (x) => {
      if (done) return;
      done = true;
      s.destroy();
      resolve(x);
    };
    const fail = (e) =>
      finish({
        headless: true,
        wayland: false,
        x11: false,
        audioMapped: false,
        outputs: [],
        audio: [],
        errors: ['Desktop service: ' + String(e.message || e)],
      });
    s.setTimeout(12000, () => fail('Timed out'));
    s.setEncoding('utf8');
    s.on('connect', () =>
      s.write(JSON.stringify({ type: 'hardware', token: token.trim() }) + '\n'),
    );
    s.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1048576) return fail('Response too large');
      if (data.includes('\n')) {
        try {
          const x = JSON.parse(data.split('\n')[0]);
          if (!Array.isArray(x.outputs) || !Array.isArray(x.audio)) throw Error('Invalid response');
          finish(x);
        } catch (e) {
          fail(e);
        }
      }
    });
    s.on('error', fail);
    s.on('close', () => fail('Disconnected'));
  });
}
