// Pause, seek, queue, skip and resume on all theaters, and one theater split off.
import assert from 'node:assert/strict';
import { sleep, until } from './setup.mjs';

export async function control(g) {
  const { chat, messages, players, directories } = g;
  chat('pause on all theaters');
  await until('all paused', () => players.every((p) => p.props.pause === true));
  const before = players.map((p) => p.props['time-pos']);
  await sleep(400);
  assert.ok(players.every((p, i) => Math.abs(p.props['time-pos'] - before[i]) < 0.2));
  chat('seek 10 on all');
  await until(
    'paused coordinated seek',
    () => players.every((p) => Math.abs(p.props['time-pos'] - 10) < 0.25),
    8000,
  );
  chat('queue second on all theaters');
  await until('same group queue on both owners', () =>
    directories.every((d) => d.groups.status()[0]?.queue.includes('second')),
  );
  assert.ok(players.every((p) => p.status().queue[0] === 'second'));
  chat('queue on Side');
  await until('member queue uses the shared playlist', () =>
    messages.some((m) => m.text === '1. second'),
  );
  chat('skip all');
  await until('next round paused and loaded', () =>
    players.every((p) => p.sync?.round === 1 && p.syncStatus()?.phase === 'ready'),
  );
  await until('second round started in paused state', () =>
    players.every((p) => p.syncStatus()?.phase === 'playing' && p.props.pause === true),
  );
  chat('all resume');
  await until('all resume', () =>
    players.every((p) => p.syncStatus()?.phase === 'playing' && p.props.pause === false),
  );
  chat('play third on Side');
  const side = players.find((p) => p.config.name === 'Side');
  await until(
    'single screen split without interrupting the remaining group',
    () =>
      !side.sync &&
      side.current?.relative === 'third.mp4' &&
      players.filter((p) => p !== side).every((p) => p.syncStatus()?.phase === 'playing'),
  );
}
