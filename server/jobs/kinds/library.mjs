import { randomUUID } from 'node:crypto';
import { assertLibraryItemPath } from '../../storage/paths.mjs';
import { move, trash, restore, writeFile } from '../../storage/files.mjs';
import { Jobs } from '../runner.mjs';
import { readBody } from '../../http.mjs';

const contains = (base, name) => name === base || name.startsWith(base + '/');

// Moves, deletes and copies (PLAN.md step 61). Each is one file call; the job
// is its line in Activity, where a delete can be restored and a copy cancelled.
export class LibraryOperations {
  constructor(library, jobs = new Jobs(library.store.db)) {
    Object.assign(this, { library, jobs });
    jobs.register('library', {
      run: (job, ctx) => this.run(job, ctx),
      describe: (job) => this.describe(job),
      act: (job, action) =>
        action === 'cancel'
          ? this.cancel(job.id)
          : jobs.run(
              job.id,
              action === 'restore'
                ? (j) => {
                    j.data.action = 'restore';
                  }
                : undefined,
            ),
    });
  }

  describe({ state, data }) {
    const { action, source, destination, bytes, size } = data;
    const verb = { move: 'Move', trash: 'Delete', restore: 'Restore', copy: 'Copy' }[action];
    const actions = state === 'failed' ? ['retry'] : [];
    if (action === 'copy' && ['running', 'failed'].includes(state)) actions.push('cancel');
    if (action === 'trash' && state === 'done') actions.push('restore');
    return {
      title: verb + ' ' + (source ?? data.entry.relative),
      detail: destination ? 'to ' + destination : null,
      bytes: bytes ?? null,
      size: size ?? null,
      actions,
    };
  }

  async cancel(id) {
    await this.jobs.stop(id);
    const job = this.jobs.get(id);
    this.jobs.save({ ...job, state: 'cancelled' });
  }

  // A move or delete finishes before this returns; a copy runs in the background.
  async start({ root, source, destination, action, targetRoot, entry }) {
    const id = randomUUID();
    (await this.library.filesystem(root)).check();
    if (action === 'copy') {
      assertLibraryItemPath(destination);
      if (
        entry?.kind !== 'entry' ||
        typeof entry.relative !== 'string' ||
        !Number.isSafeInteger(entry.size)
      )
        throw Error('Choose a file to copy');
      const { relative, size, cid, prefer } = entry;
      this.jobs.create(
        'library',
        {
          action,
          entry: { kind: 'entry', relative, size, cid: cid || null, prefer },
          destination,
          size,
        },
        { id, scope: root },
      );
      this.jobs.run(id).catch(() => {});
      return { id, state: 'copying' };
    }
    assertLibraryItemPath(source);
    if (action === 'move') {
      assertLibraryItemPath(destination);
      if ((!targetRoot || targetRoot === root) && contains(source, destination))
        throw Error('Choose a destination outside the selected item');
    } else if (action !== 'trash') throw Error('Unknown library operation');
    this.jobs.create(
      'library',
      { action, source, destination, targetRoot: targetRoot !== root ? targetRoot : undefined },
      { id, scope: root },
    );
    // A request that fails at once leaves no history.
    return this.jobs.run(id).then(
      () => ({ id, state: 'done' }),
      (error) => {
        this.jobs.remove(id);
        throw error;
      },
    );
  }

  run(job, { signal, save }) {
    const plan = job.data,
      library = this.library;
    return library.mutate(job.scope, async (fs) => {
      fs.check();
      if (plan.action === 'copy') return this.copy(fs, plan, signal, save);
      if (plan.action === 'trash') {
        plan.trashed = await trash(fs.root.path, fs.path(plan.source));
        return;
      }
      if (plan.action === 'restore')
        return restore(fs.root.path, plan.trashed, fs.path(plan.source));
      const target = plan.targetRoot ? await library.filesystem(plan.targetRoot) : fs;
      target.check();
      await move(fs.path(plan.source), target.path(plan.destination));
    });
  }

  // A file from another installation or the cache, read through library.open.
  async copy(fs, plan, signal, save) {
    const opened = await this.library.open(plan.entry, { signal });
    try {
      if (!opened.url.startsWith('http://127.0.0.1:'))
        throw Error('This file is already in a library here');
      const response = await fetch(opened.url, { signal, redirect: 'error' });
      if (!response.ok) {
        await response.body?.cancel();
        throw Error('Source unavailable');
      }
      plan.bytes = 0;
      let saved = 0;
      const counted = async function* () {
        for await (const bytes of readBody(response, signal)) {
          plan.bytes += bytes.length;
          if (Date.now() - saved > 1000) {
            saved = Date.now();
            save();
          }
          yield bytes;
        }
      };
      await writeFile(fs.path(plan.destination), counted(), plan.size);
    } finally {
      opened.release?.();
    }
  }
}
