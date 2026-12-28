// Sync groups: the room clock, seek times, fingerprints, reports and YouTube search.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { RoomClock, mediaFingerprint } from '../../../../server/mrr/groups/shared.mjs';
import { RoomGroups } from '../../../../server/mrr/groups/index.mjs';
import { decode, encode } from '../../../../server/mrr/envelope.mjs';
import { parseSeekTime } from '../../../../server/chat/grammar/parse.mjs';

test('room clock estimates a common server time despite differing local clocks', () => {
  let a = 10000,
    b = 70000;
  const x = new RoomClock(() => a),
    y = new RoomClock(() => b);
  x.observe('room', { ts: 5000 });
  y.observe('room', { ts: 5000 });
  a += 1000;
  b += 1000;
  assert.equal(x.time('room'), 6000);
  assert.equal(y.time('room'), 6000);
  assert.equal(x.time('unknown'), null);
});

test('seek parsing accepts conventional positions and rejects malformed inputs', () => {
  assert.equal(parseSeekTime('83'), 83);
  assert.equal(parseSeekTime('1:23'), 83);
  assert.equal(parseSeekTime('1:02:03'), 3723);
  for (const value of ['-1', '1:99', 'x', '1:2', '999999'])
    assert.throws(() => parseSeekTime(value));
});

test('fingerprints compare content identity: the CID played, or the one Kubo gives a file', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt2-fingerprint-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'clip.mp4');
  await fs.writeFile(file, 'media');
  const cid = 'b' + 'a'.repeat(24);
  const expected = createHash('sha256')
    .update('cid:' + cid)
    .digest('hex');
  const asked = [];
  const library = {
    network: {
      identify: async (f) => {
        asked.push(f);
        return cid;
      },
    },
  };
  assert.equal(await mediaFingerprint({ kind: 'local' }, { path: file }, library), expected);
  assert.deepEqual(asked, [file]);
  assert.equal(
    await mediaFingerprint(
      { kind: 'shared', cid },
      { path: 'http://127.0.0.1:17777/media/' + cid, cid },
      library,
    ),
    expected,
  );
  assert.equal(asked.length, 1, 'a played CID is not identified again');
  await assert.rejects(
    mediaFingerprint({ kind: 'stream' }, { path: 'https://example.test' }, {}),
    /library file/,
  );
});

test('a hidden report does not create a group', () => {
  const groups = new RoomGroups({ node: 'own', clock: () => 100, remote: new Map() });
  const message = {
    hidden: true,
    bot: true,
    text: encode('peer', 'group', { groups: [{ id: 'fake', members: '', round: 0, players: [] }] }),
  };
  groups.receive('room', { id: 'mine' }, decode(message), message);
  assert.equal(groups.groups.size, 0);
});

test('YouTube group search resolves one canonical ID and never passes raw options to yt-dlp', async () => {
  const { resolveGroupYoutube, youtubeVideoUrl, youtubeLink } =
    await import('../../../../server/theater/youtube.mjs');
  const video = await resolveGroupYoutube(
    'ytdl://ytsearch1:audience pilot',
    undefined,
    async (bin, args) => {
      assert.equal(bin, 'yt-dlp');
      assert.deepEqual(args.slice(-2), ['--', 'ytsearch1:audience pilot']);
      assert.ok(args.includes('--flat-playlist'));
      assert.ok(args.includes('--skip-download'));
      return { stdout: JSON.stringify({ entries: [{ id: 'abcdefghijk', ie_key: 'Youtube' }] }) };
    },
  );
  assert.equal(youtubeVideoUrl(video.id), 'https://www.youtube.com/watch?v=abcdefghijk');
  await assert.rejects(
    resolveGroupYoutube('ytdl://ytsearch1:missing', undefined, async () => ({
      stdout: '{"entries":[]}',
    })),
    /did not return/,
  );
  const neverRun = async () => {
    throw Error('direct links must not invoke yt-dlp');
  };
  for (const url of [
    'https://www.youtube.com/watch?v=abcdefghijk&list=foo',
    'https://youtu.be/abcdefghijk',
    'https://youtube.com/shorts/abcdefghijk',
  ]) {
    assert.equal((await resolveGroupYoutube(url, undefined, neverRun)).id, 'abcdefghijk');
  }
  assert.equal(youtubeLink('https://youtube.com.evil.example/watch?v=abcdefghijk'), null);
  await assert.rejects(
    resolveGroupYoutube('https://youtube.com/playlist?list=foo', undefined, neverRun),
    /channel or playlist/,
  );
});
