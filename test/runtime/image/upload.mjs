// A generated file uploaded to a mounted folder, marked pending and approved in place.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { submitFixture } from '../../fixtures/submit-fixture.mjs';
import { Library } from '../../../server/library/library.mjs';
import { Contributions } from '../../../server/public/contributions.mjs';
import { exec } from './setup.mjs';

export async function upload(run) {
  const { dir, store, folder } = run;
  const media = path.join(dir, 'generated.mp4');
  await exec(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=160x120:rate=10',
      '-t',
      '8',
      '-c:v',
      'mpeg4',
      '-y',
      media,
    ],
    { timeout: 20000 },
  );
  await exec('yt-dlp', ['--version'], { timeout: 10000 });
  const c = store.config();
  c.roots = [{ id: 'mounted', path: folder, enabled: true }];
  c.playback.youtube = false;
  store.saveConfig(c);
  // Upload actual generated media and verify the approval boundary.
  const contributions = new Contributions(store, dir);
  const upload = (run.upload = contributions.listen(0));
  await new Promise((r) => upload.once('listening', r));
  const u = 'http://127.0.0.1:' + upload.address().port;
  // Check the built public bundle and its asset routes without exposing management endpoints.
  const page = await fetch(u + '/');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Contribute media/);
  const asset = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  assert.ok(asset, html);
  assert.equal((await fetch(u + asset)).status, 200);
  assert.equal((await fetch(u + '/api/config')).status, 404);
  const library = new Library(store);
  library.contributions = contributions;
  contributions.library = library;
  // The first scan finds the folder writable; uploads need that.
  await library.scan();
  const payload = await fs.readFile(media);
  await submitFixture(u, 'generated.mp4', payload);
  await library.scan();
  assert.deepEqual(library.local(), []);
  assert.deepEqual(
    contributions.pending().map((x) => x.name),
    ['generated.mp4'],
  );
  assert.deepEqual(
    await contributions.review([{ root: 'mounted', path: 'generated.mp4.rt2-pending' }], 'approve'),
    [{ id: 'mounted:generated.mp4.rt2-pending', ok: true }],
  );
  assert.deepEqual(await fs.readFile(path.join(folder, 'generated.mp4')), payload);
  assert.deepEqual(
    library.local().map((row) => row.relative),
    ['generated.mp4'],
  );
  assert.deepEqual(contributions.pending(), []);
  assert.deepEqual(
    (await fs.readdir(folder, { recursive: true })).filter((n) => n.endsWith('.part')),
    [],
  );
  console.log('PASS: mounted library upload, marker in its folder, approval in place');
  Object.assign(run, { media, u, library, contributions });
}
