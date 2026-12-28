// Live external smoke test. Run in a disposable production container with
// internet access. An upstream outage or blocked CI IP is not a unit-test failure.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { YoutubeRuntime } from '../../server/theater/youtube.mjs';
import { mpvArgs } from '../../server/theater/player/mpv.mjs';
import { prepareRequest } from '../../server/theater/player/prepare.mjs';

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

  // YouTube's first upload has stayed public for twenty years. Search and
  // direct-link preparation are both exercised.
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
      path: 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
    },
    {},
    AbortSignal.timeout(15000),
  );
  assert.equal(prepared.videoId, 'jNQXAC9IVRw');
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

  // A popular video usually comes with an ad, whose streams YouTube refuses
  // until the ad would have played: the wrapper waits for that. The theater's
  // format choice plays it at 720p or less.
  const format = mpvArgs({ volume: 100 }).find((a) => a.startsWith('--ytdl-format='));
  const popular = await exec(
    'mpv',
    [
      '--no-config',
      format,
      '--vo=null',
      '--ao=null',
      '--force-window=no',
      '--hwdec=no',
      '--end=3',
      '--term-playing-msg=RT2_PLAYING ${height}',
      '--terminal=yes',
      '--',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ],
    { timeout: 120000, maxBuffer: 2 * 1024 * 1024 },
  );
  const height = Number(/RT2_PLAYING (\d+)/.exec(popular.stdout + popular.stderr)?.[1]);
  assert.ok(height > 0 && height <= 720, popular.stdout + popular.stderr);
  console.log('A popular video played at ' + height + 'p after its ad wait.');
} finally {
  runtime.close();
  await fs.rm(dir, { recursive: true, force: true });
}
