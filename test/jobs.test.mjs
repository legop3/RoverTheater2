// The durable job runner and the Activity view it feeds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Jobs } from '../server/jobs/runner.mjs';

test('jobs resume where they stopped, retry when allowed and list for Activity', async () => {
  const jobs = new Jobs(new DatabaseSync(':memory:'));
  let fail = true;
  jobs.register('copy', {
    retryMs: 1000,
    run: async (job, ctx) => {
      job.data.steps = (job.data.steps || 0) + 1;
      ctx.save();
      if (fail) throw Error('Disk unavailable');
      return 'copied';
    },
    describe: ({ state, data }) => ({
      title: 'Copy ' + data.name,
      detail: null,
      bytes: null,
      size: null,
      actions: state === 'failed' ? ['retry', 'cancel'] : [],
    }),
    act: (job, action) =>
      action === 'cancel' ? jobs.save({ ...job, state: 'cancelled' }) : jobs.run(job.id),
  });
  jobs.create('copy', { name: 'a' }, { id: 'a' });
  jobs.create('copy', { name: 'b' }, { id: 'b' });
  await assert.rejects(jobs.run('a'), /Disk unavailable/);
  const failed = jobs.get('a');
  assert.equal(failed.state, 'failed');
  assert.ok(failed.retry_at > Date.now());
  assert.equal(failed.data.steps, 1);

  const view = jobs.activity();
  assert.equal(view.more, false);
  const a = view.items.find((x) => x.id === 'a');
  assert.deepEqual(
    [a.kind, a.state, a.error, a.title, a.actions],
    ['copy', 'failed', 'Disk unavailable', 'Copy a', ['retry', 'cancel']],
  );
  assert.deepEqual(view.items.find((x) => x.id === 'b').actions, []);

  assert.throws(() => jobs.act('b', 'retry'), /not available/);
  assert.throws(() => jobs.act('missing', 'retry'), /Unknown job/);
  fail = false;
  assert.equal(await jobs.act('a', 'retry'), 'copied');
  assert.equal(jobs.get('a').state, 'done');
  assert.equal(jobs.get('a').data.steps, 2);

  fail = true;
  await assert.rejects(jobs.run('b'));
  jobs.act('b', 'cancel');
  assert.equal(jobs.get('b').state, 'cancelled');
  await jobs.recover();
  assert.equal(jobs.get('b').state, 'cancelled', 'cancelled jobs are never resumed');
});
