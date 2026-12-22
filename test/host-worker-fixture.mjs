import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';

// Each test file runs in its own process. Set the socket before loading
// any application module that imports the host storage client.
export async function startHostWorker(t,dir) {
  process.env.RT2_HOST_SOCKET = path.join(dir,'worker.sock');
  const worker = spawn('python3',[new URL('../server/host-storage.py',import.meta.url).pathname], {
    env:{...process.env,RT2_HOST_ROOT:dir},stdio:['ignore','ignore','inherit'],
  });
  const closed = once(worker,'close');
  t.after(async () => {
    if (worker.exitCode === null && !worker.signalCode) worker.kill();
    await closed;
  });
  await once(worker,'spawn');
  const {hostBrowse} = await import('../server/storage/adapters/host.mjs');
  const deadline = Date.now()+15000;
  for (;;) {
    try { await hostBrowse('/Movies'); return; }
    catch (error) {
      if (worker.exitCode !== null || worker.signalCode || Date.now()>=deadline ||
          !['ENOENT','ECONNREFUSED'].includes(error.code)) throw error;
      await sleep(50);
    }
  }
}
