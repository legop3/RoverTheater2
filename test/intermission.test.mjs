// Regression tests for per-theater slate settings, generated ASS artwork and the desktop IPC allowlist.

import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultConfig, validateConfig, defaultIntermission } from '../server/config.mjs';
import {
  slateOverlay,
  clearSlate,
  isSlateCommand,
  SLATE_PATH,
  SLATE_OPTIONS,
} from '../server/intermission.mjs';
// Older configurations must remain valid and opt out by default.
test('existing theaters default to disabled intermissions; style and duration are validated', () => {
  const c = defaultConfig();
  delete c.theaters[0].intermission;
  assert.deepEqual(validateConfig(c).theaters[0].intermission, defaultIntermission());
  c.theaters[0].intermission = { enabled: true, style: 'countdown', seconds: 12 };
  assert.equal(validateConfig(c).theaters[0].intermission.seconds, 12);
  c.theaters[0].intermission.style = 'bad';
  assert.throws(() => validateConfig(c), /style/);
  c.theaters[0].intermission.style = 'cinema';
  c.theaters[0].intermission.seconds = 61;
  assert.throws(() => validateConfig(c));
});
// Check bounded overlay commands and prevent media titles from becoming ASS override tags.
test('styles render bounded artwork and untrusted titles cannot insert ASS tags', () => {
  for (const style of ['cinema', 'minimal', 'countdown']) {
    const cmd = slateOverlay({
      config: { ...defaultIntermission(), style, message: '{\\pos(0,0)}' },
      name: 'A\nB',
      next: 'movie {\\p1}',
      remaining: 3,
    });
    assert.ok(isSlateCommand(cmd));
    assert.match(cmd[3], /movie/);
    assert.ok(!cmd[3].includes('movie {\\p1}'));
    assert.ok(!cmd[3].includes('A\nB'));
  }
  assert.ok(isSlateCommand(clearSlate()));
  assert.ok(isSlateCommand(['loadfile', SLATE_PATH, 'replace', -1, SLATE_OPTIONS]));
  assert.equal(isSlateCommand(['loadfile', '/etc/passwd', 'replace', -1, SLATE_OPTIONS]), false);
  assert.equal(
    isSlateCommand(['osd-overlay', 710, 'ass-events', 'x'.repeat(12001), 1280, 720, 0]),
    false,
  );
});

// Verify the displayed title and optional metadata remain suitable for an intermission.
test('programme titles omit folder and extension, and optional metadata is respected', () => {
  const config = { ...defaultIntermission(), message: '' };
  for (const style of ['cinema', 'minimal', 'countdown']) {
    const args = slateOverlay({
      config: { ...config, style },
      name: 'Test',
      next: 'Shows/Example film.mkv',
      remaining: 5,
    });
    assert.match(args[3], /Example film/);
    assert.doesNotMatch(args[3], /Shows\/|\.mkv/);
    const hidden = slateOverlay({
      config: { ...config, style, showNext: false },
      name: 'Test',
      next: 'Secret title.mp4',
      remaining: 5,
    });
    assert.doesNotMatch(hidden[3], /Secret title/);
    assert.ok(
      isSlateCommand(
        slateOverlay({
          config: { ...config, style, message: 'W'.repeat(120) },
          name: 'Test',
          next: '長'.repeat(180),
          remaining: 5,
        }),
      ),
    );
  }
});

test('the status overlay uses actual group readiness', () => {
  const cmd = slateOverlay({ config: defaultIntermission(), name: 'Test',
    next: 'Shows/Example film.mkv', preparing: true, status: 'Waiting for other theaters' });
  assert.ok(isSlateCommand(cmd));
  assert.match(cmd[3], /Waiting for other theaters/);
});
