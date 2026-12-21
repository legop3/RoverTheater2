// Chunked, verified uploads through the submission protocol. The public page
// sends to /submission (reviewed by the operator); the operator UI sends to
// /api/upload (published as each file arrives).
const hex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
const digest = async (bytes) => hex(await crypto.subtle.digest('SHA-256', bytes));
export const newToken = () => hex(crypto.getRandomValues(new Uint8Array(32)));

async function collectEntry(entry, prefix, files) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    files.push({ file, source: prefix + file.name });
    if (files.length > 1000) throw Error('Select at most 1000 files');
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    while (true) {
      const items = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!items.length) break;
      for (const item of items) await collectEntry(item, prefix + entry.name + '/', files);
    }
  }
}

// Files and folders dropped from the computer, as [{file, source}] with folder paths kept.
export async function droppedFiles(transfer) {
  const entries = Array.from(transfer.items || [], (item) => item.webkitGetAsEntry?.()).filter(Boolean);
  const items = [];
  if (entries.length) for (const entry of entries) await collectEntry(entry, '', items);
  else for (const file of transfer.files) items.push({ file, source: file.name });
  return items;
}

async function request(base, token, suffix, options) {
  const response = await fetch(base + suffix, { ...options, headers: { ...options.headers, authorization: 'Bearer ' + token } });
  const data = await response.json();
  if (!response.ok) throw Object.assign(Error(data.error || 'Upload unavailable'), { status: response.status });
  return data;
}

// Send or resume one batch: {token, destination, name?, files: [{path, size, source}]}.
// files maps each source to its File. progress(source, bytes) reports sent bytes;
// done(path, state, error) reports each file with its state when the batch was opened.
// A failure to create the batch has creation set. Returns the number of failed files.
export async function sendBatch({ base, batch, files, signal, progress, done }) {
  if (!crypto.subtle) throw Error('Open this page over HTTPS to verify files.');
  let status;
  try {
    status = await request(base, batch.token, '', { method: 'GET', signal });
  } catch (e) {
    if (e.status !== 404) throw e;
    const manifest = { destination: batch.destination, files: batch.files.map(({ path, size }) => ({ path, size })), ...(batch.name ? { name: batch.name } : {}) };
    try {
      status = await request(base, batch.token, '', { method: 'POST', signal,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(manifest) });
    } catch (error) { throw Object.assign(error, { creation: true }); }
  }
  const byPath = new Map(batch.files.map((row) => [row.path.normalize('NFC'), row]));
  async function upload(item) {
    const row = byPath.get(item.path);
    progress(row.source, item.received);
    if (['rejected', 'rejecting'].includes(item.state) || item.received === item.size) return;
    const file = files.get(row.source);
    if (!file) throw Error('Reselect ' + row.source + ' to resume.');
    let prefix = '';
    for (let offset = 0; offset < file.size;) {
      signal.throwIfAborted();
      const end = Math.min(file.size, offset + status.chunkLimit);
      const bytes = await file.slice(offset, end).arrayBuffer();
      const checksum = await digest(bytes);
      if (offset < item.received) {
        prefix = await digest(new TextEncoder().encode(prefix + checksum));
        if (end > item.received || (end === item.received && prefix !== item.prefix))
          throw Error('The selected file differs from the uploaded bytes: ' + row.source);
      } else {
        const result = await request(base, batch.token, '/' + item.id, { method: 'PUT', signal,
          headers: { 'content-type': 'application/octet-stream', 'upload-offset': String(offset), 'upload-checksum': checksum }, body: bytes });
        if (result.received !== end) throw Error('Unexpected upload offset. Resume to check progress.');
        progress(row.source, end);
      }
      offset = end;
    }
  }
  // Two files at a time leaves room for other uploads on the server.
  const pending = status.files.values();
  let failures = 0, stop = false;
  async function worker() {
    for (const item of pending) {
      if (stop || signal.aborted) return;
      try {
        await upload(item);
        done(item.path, item.state, null);
      } catch (error) {
        if (signal.aborted) return;
        failures++;
        done(item.path, item.state, error.message);
        // An unavailable network or library affects the entire batch.
        if (error instanceof TypeError || error.status >= 500) stop = true;
      }
    }
  }
  await Promise.all([worker(), worker()]);
  signal.throwIfAborted();
  return failures;
}
