// Live external smoke test. Run in a disposable production container with
// internet access. An upstream outage or blocked CI IP is not a unit-test failure.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { YoutubeRuntime } from '../server/theater/youtube.mjs';
import { prepareRequest } from '../server/theater/player.mjs';

const exec = promisify(execFile);
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-youtube-live-'));
const runtime = new YoutubeRuntime(dir);
try {
  process.env.RT2_YTDLP_DIR = runtime.dir;
  await runtime.init();
  assert.ok(runtime.status().version, JSON.stringify(runtime.status()));
  await runtime.tick();
  assert.equal(runtime.status().error, null, JSON.stringify(runtime.status()));
  assert.equal(runtime.status().source, 'managed');
  const { stdout } = await exec('yt-dlp', ['--version'], { timeout: 15000 });
  assert.equal(stdout.trim(), runtime.status().version);
  console.log('Official nightly updater and shared wrapper:', stdout.trim());

  // The original youtube-dl project test video is publicly available for
  // extractor testing. Search and direct-link preparation are both exercised.
  const searched = await prepareRequest(
    {
      kind: 'youtube',
      relative: 'youtube-dl test video',
      path: 'ytdl://ytsearch1:youtube-dl test video',
    },
    {},
    AbortSignal.timeout(100000),
  );
  assert.match(searched.videoId, /^[A-Za-z0-9_-]{11}$/);
  const prepared = await prepareRequest(
    {
      kind: 'youtube',
      relative: 'Extractor test video',
      path: 'https://www.youtube.com/watch?v=BaW_jenozKc',
    },
    {},
    AbortSignal.timeout(15000),
  );
  assert.equal(prepared.videoId, 'BaW_jenozKc');
  const result = await exec(
    'mpv',
    [
      '--no-config',
      '--no-terminal',
      '--vo=null',
      '--ao=null',
      '--force-window=no',
      '--hwdec=no',
      '--end=3',
      '--term-playing-msg=RT2_PLAYING',
      '--terminal=yes',
      '--',
      prepared.path,
    ],
    { timeout: 90000, maxBuffer: 2 * 1024 * 1024 },
  );
  assert.match(result.stdout + result.stderr, /RT2_PLAYING/);
  console.log('Real YouTube media opened and played.');
} finally {
  runtime.close();
  await fs.rm(dir, { recursive: true, force: true });
}
