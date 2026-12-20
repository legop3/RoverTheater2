// Coordinate application writes by physical filesystem, not by configured folder.
// Reservations are conservative upper bounds on concurrent writes. A separate
// disk remains independent. This is not a system-wide filesystem quota.
import fs from 'node:fs/promises';

export const DISK_RESERVE = 1e9;

export class StoragePressure {
  constructor({ stat = fs.stat, statfs = fs.statfs } = {}) {
    Object.assign(this, { stat, statfs, reservations: new Map(), tail: Promise.resolve() });
  }

  async init(data) {
    this.dataDevice = (await this.stat(data)).dev;
  }

  async inspect(dir) {
    const [s, d] = await Promise.all([this.stat(dir), this.statfs(dir)]);
    const reserved = [...this.reservations.values()]
      .filter((r) => r.device === s.dev).reduce((sum, r) => sum + r.bytes-(r.measuredPhysical||0), 0);
    return { device: s.dev, physical: d.bavail * d.bsize, reserved,
      free: Math.max(0, d.bavail * d.bsize - reserved) };
  }

  async free(dir) {
    return (await this.inspect(dir)).free;
  }

  // Serialize admission, not the actual transfers. Release must be called
  // in finally, including cancellation and failed writes.
  reserve(dir, bytes, minimum = DISK_RESERVE) {
    if (!Number.isFinite(bytes) || bytes < 0 || !Number.isFinite(minimum) || minimum < 0)
      return Promise.reject(Error('Invalid storage reservation'));
    const job = this.tail.then(async () => {
      const disk = await this.inspect(dir);
      if (disk.free < bytes + minimum) throw Error('Insufficient disk space after active storage reservations');
      const token = Symbol();
      this.reservations.set(token, { device: disk.device, bytes });
      return () => { this.reservations.delete(token); };
    });
    this.tail = job.catch(() => {});
    return job;
  }
}
