// An HTTP source, a shuffled folder, independent shuffle and Restricted mode.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sleep, until } from './setup.mjs';

export async function sources(g) {
  const { chat, messages, players, root, files, mediaUrl, mediaServer, io, spread } = g;
  chat('play HTTP feature on all theaters');
  await until(
    'HTTP source loaded and synchronized across owners',
    () =>
      players.every(
        (p) =>
          p.current?.path === mediaUrl &&
          p.syncStatus()?.phase === 'playing' &&
          p.syncStatus()?.seekable,
      ),
    60000,
  );
  await until('HTTP source positions aligned', () => spread() < 0.5, 10000);
  await fs.mkdir(path.join(root, 'Replays'));
  for (const [index, name] of ['a.mp4', 'b.mp4'].entries()) {
    const relative = 'Replays/' + name;
    await fs.link(path.join(root, files[index]), path.join(root, relative));
    files.push(relative);
  }
  const folderStart = messages.length;
  chat('play folder Replays on all theaters');
  await until(
    'synchronized shuffled folder playback',
    () =>
      players.every(
        (p) => p.current?.relative?.startsWith('Replays/') && p.syncStatus()?.phase === 'playing',
      ),
    60000,
  );
  assert.equal(new Set(players.map((p) => p.current.relative)).size, 1);
  const next = players[0].queueTitles()[0];
  assert.ok(players.every((p) => p.queueTitles()[0] === next));
  assert.ok(next.startsWith('Replays/') && next !== players[0].current.relative);
  chat('all skip');
  await until(
    'same next folder item on all screens',
    () => players.every((p) => p.current?.relative === next && p.syncStatus()?.phase === 'playing'),
    60000,
  );
  await sleep(1000);
  const folderSays = messages
    .slice(folderStart)
    .map((m) => m.text)
    .filter((t) => /Preparing|Now playing/.test(t));
  assert.equal(folderSays.length, 1, 'a folder is announced once: ' + JSON.stringify(folderSays));
  assert.match(folderSays[0], /Preparing: \d+ shuffled files$/);
  chat('shuffle on all');
  await until('all return to independent autoplay', () =>
    players.every((p) => !p.sync && p.autoplayOverride && p.current),
  );
  g.mode = 'lockdown';
  io.emit('session:sync', { mode: g.mode, users: [] }, ++g.revision);
  await until('restricted mode stops all playback', () =>
    players.every((p) => !p.current && p.state === 'waiting for MRR'),
  );
  mediaServer.close();
}
