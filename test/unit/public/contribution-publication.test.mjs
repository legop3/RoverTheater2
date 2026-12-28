import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, validateConfig } from '../../../server/app/config.mjs';
import { safePublicationName } from '../../../server/storage/library.mjs';

test('published filename is bounded and preserves extension and collision identity', () => {
  const name = safePublicationName(
    'a'.repeat(200) + '😀'.repeat(20) + '.mp4',
    'abcdef123456-aaaa-bbbb-cccc-dddddddddddd',
    true,
  );
  assert.ok(Buffer.byteLength(name) <= 240);
  assert.ok(name.endsWith(' [abcdef123456].mp4'));
  assert.equal(safePublicationName('CON.mp4', 'x'), '_CON.mp4');
});

test('a library has no write switch', () => {
  const config = defaultConfig();
  config.roots = [{ id: 'films', path: '/media/films', mount: '', enabled: true, writable: false }];
  assert.equal(
    'writable' in validateConfig(config).roots[0],
    false,
    'a writable setting is not kept',
  );
});
