// Approving or rejecting one uploaded file. A decision on a file that is
// still pending replaces the job's earlier decision; a decision already being
// carried out resumes where it stopped. Approval publishes the staged upload
// under its reviewed path; rejection removes it.
import { proposedPath, contributionFilename } from '../../public/manifest.mjs';
import { isContributionFolder, treePath } from '../../library/tree.mjs';
import { publishStaged, stagedFile } from '../primitives.mjs';
import { isStreamName } from '../../storage/paths.mjs';

// A review that cannot succeed by retrying waits for the operator.
const final = message => Object.assign(Error(message), { retry: false });

export function registerReview(owner) {
  const { jobs } = owner;
  jobs.register('review', { run: (job, ctx) => owner.runReview(job, ctx), retryMs: 60000,
    ready: () => !owner.library?.mutating,
    describe: ({ state, data }) => {
      const file = owner.store.db.prepare('SELECT relative,size,state FROM submission_files WHERE id=?').get(data.file);
      const undecided = ['uploading', 'pending'].includes(file?.state);
      return { title: (data.action === 'reject' ? 'Reject ' : 'Approve ') + (file?.relative ?? 'a removed upload'),
        detail: data.path ? 'as ' + data.path : null, bytes: null, size: file?.size ?? null,
        actions: state === 'failed' ? (undecided ? ['retry', 'cancel'] : ['retry']) : [] };
    },
    // Cancelling a decision that has not started leaves the upload pending for review.
    act: (job, action) => action === 'cancel' ? jobs.save({ ...job, state: 'cancelled', retry_at: 0 }) : jobs.run(job.id),
  });
}

export async function startReview(owner, fileId, action, newPath) {
  const { submissions, jobs } = owner;
  if (action === 'rename') return submissions.rename(fileId, newPath);
  const row = submissions.row(fileId);
  const id = 'review:' + fileId;
  jobs.create('review', { file: fileId }, { id, scope: row.root_id });
  await jobs.run(id, job => {
    if (['uploading','pending'].includes(submissions.row(fileId).state))
      job.data = { file: fileId, action, path: newPath ?? null };
  });
}

export async function runReview(owner, job, ctx) {
  const { submissions } = owner, db = owner.store.db;
  const { file: fileId, action } = job.data;
  const row = submissions.row(fileId);
  if (submissions.writing.has(fileId)) throw Error('The submission file is in use');
  submissions.writing.add(fileId);
  try {
    const { root, adapter } = await owner.publications.open(row);
    const call = stagedFile(adapter, { identity: row.root_identity, token: row.token, fileIdentity: row.identity }, ctx.signal);
    if (row.state === 'published') {
      await call('pending-clean');
      return;
    }
    if (action === 'reject') {
      if (!['uploading','pending','rejecting'].includes(row.state)) throw final('Cannot reject this submission file');
      db.prepare("UPDATE submission_files SET state='rejecting' WHERE id=?").run(fileId);
      if (row.identity) await call('pending-clean');
      db.prepare("UPDATE submission_files SET state='rejected',review_error=NULL WHERE id=?").run(fileId);
      return;
    }
    if (action !== 'approve' || !['pending','publishing'].includes(row.state)) throw final('File is unavailable for approval');
    const relative = proposedPath(row.state === 'publishing' ? row.review_path : job.data.path ?? row.review_path ?? row.relative);
    const parts = relative.split('/');
    const name = contributionFilename(parts.pop());
    const folder = [row.destination, ...parts].filter(Boolean).join('/');
    if (row.state === 'pending') {
      if (!row.operator && !isContributionFolder(owner.store.config().folders, treePath(root.mount, row.destination)))
        throw Error('Destination is no longer exposed');
      const verified = await call('pending-inspect', isStreamName(name) ? { stream: true } : {});
      if (verified.size !== row.size || verified.identity !== row.identity) throw Error('Pending file changed');
      const parent = await call('pending-folder', { folder, createFrom: 0 });
      Object.assign(job.data, { hash: verified.hash, parent: parent.identity });
      ctx.save();
      db.prepare(`UPDATE submission_files SET state='publishing',review_path=?,review_error=NULL WHERE id=?`)
        .run(relative, fileId);
    }
    try {
      await publishStaged(call, { name, folder, parent: job.data.parent, digest: job.data.hash, size: row.size });
    } catch (e) {
      if (e.code === 'EEXIST') db.prepare("UPDATE submission_files SET state='pending' WHERE id=?").run(fileId);
      throw e;
    }
    db.prepare("UPDATE submission_files SET state='published',review_error=NULL WHERE id=?").run(fileId);
    if (!row.operator) submissions.announce('approved', fileId, relative);
    await call('pending-clean');
  } catch (e) {
    db.prepare('UPDATE submission_files SET review_error=? WHERE id=?').run(e.message, fileId);
    // Nothing was carried out yet: the operator decides again.
    if (['uploading','pending'].includes(submissions.row(fileId).state)) e.retry = false;
    throw e;
  } finally { submissions.writing.delete(fileId); }
}
