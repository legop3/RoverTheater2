// A group starts together on every screen and corrects drift.
import assert from 'node:assert/strict';
import { until } from './setup.mjs';

export async function start(g) {
  const { chat, messages, players, directories, room, spread } = g;
  // Several theaters and none named: the bot asks, and the answer starts the group.
  chat('play first');
  await until('which theater', () =>
    messages.some((m) => /^Which theater\? .+ or all$/.test(m.text)),
  );
  chat('all');
  await until('three real paused and seekable files', () =>
    players.every((p) => p.syncStatus()?.phase === 'ready' && p.syncStatus()?.paused),
  );
  assert.equal(new Set(players.map((p) => p.sync.hash)).size, 1);
  assert.ok(players.every((p) => p.status().state === 'Waiting for other theaters'));
  await until('all ready screens show status artwork', () =>
    players.every(
      (p) =>
        // Every member ready: no one left to wait for.
        p.status().view.line === 'Waiting for other theaters' &&
        / and /.test(p.status().view.sync) &&
        p.status().view.stages.at(-1).state === 'now',
    ),
  );
  await until('all started after common barrier', () =>
    players.every(
      (p) =>
        p.syncStatus()?.phase === 'playing' &&
        !p.props.pause &&
        Number.isFinite(p.props['time-pos']),
    ),
  );
  assert.ok(players.every((p) => p.status().view.playing && !p.status().view.stages));
  await until(
    'one actual now playing announcement',
    () =>
      messages.filter((m) => m.text.endsWith(': Now playing: first')).length === 1 &&
      messages.some((m) => m.text.endsWith(': Preparing: first')),
  );
  await until('initial positions aligned within 500 ms', () => spread() < 0.5, 8000);
  const leader = directories[0].groups.active(room)[0].members[0];
  const follower = players.find((p) => p.config.id !== leader.id);
  assert.ok(follower.syncSeek(follower.props['time-pos'] + 3));
  await until('deliberate drift observed', () => spread() > 1.5, 5000);
  await until('drift corrected within 500 ms', () => spread() < 0.5, 15000);
}
