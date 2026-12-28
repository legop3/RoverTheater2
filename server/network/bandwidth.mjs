// The upload limit: asking the shaper for it and checking it is installed.

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomic } from './repository/shared.mjs';
import { now } from './shared.mjs';

const run = promisify(execFile);

export class NetworkBandwidth {
  // The upload limit as installed: the bandwidth helper's class for
  // internet-bound traffic (shaper.sh), read with tc, which needs no privilege.
  async limiter() {
    const names = (await fs.readdir('/sys/class/net')).filter((x) => x !== 'lo');
    if (names.length !== 1) return null;
    const dev = names[0];
    const { stdout } = await run('tc', [
      '-j',
      '-s',
      'class',
      'show',
      'dev',
      dev,
      'classid',
      '1:20',
    ]);
    const [x] = JSON.parse(stdout || '[]');
    const rx = Number(await fs.readFile('/sys/class/net/' + dev + '/statistics/rx_bytes', 'utf8'));
    return x && { kbps: Math.round((x.rate * 8) / 1000), sent: x.stats.bytes, rx, at: now() };
  }
  // Sharing stops when it is off or the upload limit is not installed.
  // Sending counts internet-bound bytes; receiving, everything received.
  async guard() {
    const c = this.cfg();
    await atomic(path.join(this.dir, 'bandwidth-request'), String(c.uploadKbps));
    const s = await this.limiter().catch(() => null),
      last = this.lastSample;
    this.shaped = s?.kbps === c.uploadKbps;
    const rate = (a, b) => Math.max(0, Math.round(((a - b) * 8) / (s.at - last.at)));
    this.bandwidthStats =
      s && last && s.at > last.at
        ? { uploadKbps: rate(s.sent, last.sent), downloadKbps: rate(s.rx, last.rx) }
        : null;
    this.lastSample = s;
    // The host's LAN addresses, from the host-network discovery container.
    try {
      const d = JSON.parse(await fs.readFile('/run/rt-discovery/servers.json', 'utf8'));
      this.lanAddresses =
        Date.now() - d.updated < 120000 && Array.isArray(d.addresses) ? d.addresses : [];
    } catch {
      this.lanAddresses = [];
    }
    if (!c.enabled || !this.shaped) {
      const drained = this.cancelTransfers('Shared storage paused');
      this.repo?.stop();
      await drained;
    }
  }
}
