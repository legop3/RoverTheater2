// Restricted mode clears the screen; two real mpv players autoplay together.
import assert from 'node:assert/strict';
import { Theater } from '../../../server/theater/player/theater.mjs';
import { until } from './setup.mjs';

export async function parallel(run) {
  const { theater, io, config, library, store, rooms, spawnProcess } = run;
  run.mode = 'lockdown';
  io.emit('session:sync', { mode: run.mode }, 4);
  await until(
    'no slate in restricted mode',
    () => theater.state === 'waiting for MRR' && !theater.slate && !theater.current,
  );
  console.log(
    'PASS: automatic status screen, same mpv instance, queue transition and room restrictions',
  );
  // Real parallel mpv processes must both start automatically on mode recovery.
  theater.config.autoplay = true;
  const second = new Theater(
    { ...config, id: 'second-player', name: 'Second', autoplay: true },
    library,
    store,
    {
      headless: false,
      rooms,
      spawnProcess,
    },
  );
  run.second = second;
  await until('second spectator handshake', () => second.ready);
  const secondTimer = setInterval(() => second.tick(), 100);
  try {
    run.mode = 'open';
    io.emit('session:sync', { mode: run.mode }, 5);
    await until(
      'two concurrent autoplay players',
      () => theater.state === 'playing' && second.state === 'playing',
    );
    assert.notEqual(theater.proc.pid, second.proc.pid);
    console.log('PASS: two independent real mpv players autoplay concurrently');
  } finally {
    clearInterval(secondTimer);
    second.close();
  }
}
