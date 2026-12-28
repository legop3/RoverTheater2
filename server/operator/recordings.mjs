// The recording of every installation's diagnostics: its days, and one day's file.
import path from 'node:path';
import fs from 'node:fs';
import { RECORDING } from '../diagnostics/recorder.mjs';
import { failure } from '../app/http.mjs';

export const recordingRoutes = (installation) => ({
  'GET /api/recordings': () => installation.recorder.list(),
  'GET /api/recordings/file': ({ res, query }) => {
    const name = query.get('name') || '';
    if (!RECORDING.test(name)) throw failure(404, 'No such recording');
    const file = path.join(installation.recorder.dir, name);
    return new Promise((resolve, reject) => {
      const stream = fs.createReadStream(file);
      stream.once('error', (e) =>
        reject(e.code === 'ENOENT' ? failure(404, 'No such recording') : e),
      );
      stream.once('open', () => {
        res.writeHead(200, {
          'Content-Type': name.endsWith('.gz') ? 'application/gzip' : 'application/x-ndjson',
          'Cache-Control': 'no-store',
        });
        stream.pipe(res).once('finish', resolve);
      });
    });
  },
});
