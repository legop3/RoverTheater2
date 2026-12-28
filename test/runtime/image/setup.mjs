// A disposable data folder and mounted library folder, and the closing of
// everything the steps start.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Store } from '../../../server/app/store.mjs';

export const exec = promisify(execFile),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Wait for a real asynchronous condition with a bounded deadline.
export async function until(label, test, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const x = test();
    if (x) return x;
    await sleep(100);
  }
  throw Error('Timed out: ' + label);
}

// Isolate persistent state and ensure it can be cleaned up after the test.
export async function createRun() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-runtime-'));
  const run = {
    dir,
    store: new Store(dir),
    folder: await fs.mkdtemp('/media/rt2-contribution-'),
  };
  run.close = async () => {
    clearInterval(run.timer);
    run.theater?.close();
    run.second?.close();
    run.directory?.close();
    run.rooms?.close();
    if (run.io) await new Promise((r) => run.io.close(r));
    if (run.upload) {
      run.upload.closeAllConnections();
      await new Promise((r) => run.upload.close(r));
    }
    run.store.close();
    await fs.rm(run.folder, { recursive: true, force: true });
    await fs.rm(run.dir, { recursive: true, force: true });
  };
  return run;
}
