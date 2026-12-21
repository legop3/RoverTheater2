// Uploads over the tus resumable upload protocol (tus.io), served by @tus/server.
// The store keeps no state of its own: files live in the submission tables
// and their bytes in the destination library's pending area.
import { randomUUID } from 'node:crypto';
import { Server } from '@tus/server';
import { DataStore, Upload } from '@tus/utils';
import { hash } from './submissions.mjs';

const status = (code, body) => ({ status_code: code, body: body + '\n' });

class SubmissionStore extends DataStore {
  constructor(submissions, operator) {
    super();
    this.extensions = ['creation'];
    this.submissions = submissions;
    this.operator = operator;
  }
  async create(upload) {
    const m = upload.metadata || {};
    await this.submissions.add(m.batch, upload.id, { destination: m.destination ?? '', path: m.path, by: m.by },
      upload.size, this.operator);
    return upload;
  }
  async getUpload(id) {
    const file = this.submissions.upload(id);
    if (!file) throw status(404, 'Upload not found');
    return new Upload({ id, size: file.size, offset: file.received });
  }
  write(stream, id, offset) {
    return this.submissions.write(id, stream, offset);
  }
}

// The bearer token names the batch. Only its digest is stored.
function batchOf(req) {
  const match = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get('authorization') || '');
  if (!match) throw status(401, 'Upload capability required');
  return hash(match[1]);
}

// path: where the endpoint is served. operator: uploads publish without review.
// failed(message): an unexpected failure, for the diagnostics.
export function tusServer(submissions, { path, operator = false, failed = () => {} }) {
  return new Server({
    path,
    relativeLocation: true,
    datastore: new SubmissionStore(submissions, operator),
    namingFunction: () => randomUUID(),
    // Metadata from the browser: destination, path and the contributor's name (by).
    async onUploadCreate(req, upload) {
      const m = upload.metadata || {};
      if (typeof m.path !== 'string' || (m.destination != null && typeof m.destination !== 'string'))
        throw status(400, 'Upload needs a path and a destination');
      return { metadata: { destination: m.destination || '', path: m.path, by: m.by || '', batch: batchOf(req) } };
    },
    async onIncomingRequest(req, id) {
      if (req.method === 'POST') return;
      if (submissions.upload(id)?.submission !== batchOf(req)) throw status(404, 'Upload not found');
    },
    onResponseError(req, error) {
      if (error.status_code) return;
      if (error.status) return status(error.status, error.message);
      failed(error.message);
      return status(503, 'Contribution library unavailable');
    },
  });
}
