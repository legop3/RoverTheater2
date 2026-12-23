import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { YoutubeRuntime } from '../server/theater/youtube.mjs';
import { prepareRequest } from '../server/theater/player.mjs';

test('official updater is staged, periodic, persistent and failure-safe', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-youtube-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bundled = path.join(dir, 'bundled');
  await fs.writeFile(bundled, '2026.12.12');
  let now = 1000,
    version = '2026.12.16.123456',
    failed = false,
    checks = 0;
  const options = {
    bundled,
    now: () => now,
    statfs: async () => ({ bavail: 2e9, bsize: 1 }),
    run: async (file, args) => {
      if (args.includes('--version')) return { stdout: await fs.readFile(file, 'utf8') };
      if (args.includes('--update-to')) {
        checks++;
        assert.equal(args.at(-1), 'nightly');
        await fs.writeFile(file, version);
        if (failed) throw Error('Interrupted download');
      }
      return { stdout: '', stderr: '' };
    },
  };
  let runtime = new YoutubeRuntime(dir, options);
  await runtime.init();
  assert.equal(runtime.status().source, 'bundled');
  await runtime.tick();
  assert.equal(runtime.status().version, version);
  assert.equal(await fs.readFile(runtime.current, 'utf8'), version);
  await runtime.tick();
  assert.equal(checks, 1);
  await runtime.recheck();
  assert.equal(checks, 1, 'a playback failure checks again only after the retry interval');
  now += 10 * 60 * 1000;
  await runtime.recheck();
  assert.equal(checks, 2, 'a playback failure checks without waiting for the hour');
  now += 59 * 60 * 1000;
  await runtime.tick();
  assert.equal(checks, 2, 'checks at most hourly');
  now += 60 * 1000;
  version = '2026.12.17.123456';
  await runtime.tick();
  assert.equal(await fs.readFile(runtime.previous, 'utf8'), '2026.12.16.123456');
  now += 60 * 60 * 1000;
  version = '2026.12.18.123456';
  failed = true;
  await runtime.tick();
  assert.match(runtime.status().error, /Interrupted/);
  assert.equal(await fs.readFile(runtime.current, 'utf8'), '2026.12.17.123456');
  runtime.close();
  runtime = new YoutubeRuntime(dir, options);
  await runtime.init();
  assert.equal(runtime.status().version, '2026.12.17.123456');
  await fs.writeFile(runtime.current, 'invalid');
  await runtime.init();
  assert.equal(runtime.status().version, '2026.12.16.123456');
  runtime.close();
});

test('ordinary and group preparation use the same canonical YouTube identity contract', async () => {
  const item = { kind: 'youtube', relative: 'test', path: 'ytdl://ytsearch1:test' };
  const selected = await prepareRequest(item, {}, undefined, {
    resolveYoutube: async (query) => {
      assert.equal(query, item.path);
      return { id: 'abcdefghijk', live: false };
    },
  });
  assert.equal(selected.path, 'https://www.youtube.com/watch?v=abcdefghijk');
  assert.equal(selected.videoId, 'abcdefghijk');
  assert.equal(selected.live, false);
});
