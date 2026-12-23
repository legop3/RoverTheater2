// Plain file uploads, shared by the public page and the operator UI: each
// file is one PUT with its bytes as the body. The public page sends to /files
// (the operator approves each file); the operator UI sends to /api/files
// (published as each file arrives). A failed file is sent again from the
// start with Retry.
import { useEffect, useRef, useState } from 'react';

// Files sent at once.
const PARALLEL = 3;
let serial = 0;

async function collectEntry(entry, prefix, files) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    files.push({ file, source: prefix + file.name });
    if (files.length > 1000) throw Error('Choose at most 1000 files at a time');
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
// The entries are read before the drop event ends; their contents after.
export function droppedFiles(transfer) {
  const entries = Array.from(transfer.items || [], (item) => item.webkitGetAsEntry?.()).filter(
    Boolean,
  );
  const files = Array.from(transfer.files || []);
  return (async () => {
    const items = [];
    if (entries.length) for (const entry of entries) await collectEntry(entry, '', items);
    else for (const file of files) items.push({ file, source: file.name });
    return items;
  })();
}

// Files from a picker: a folder picker keeps the path below the chosen folder.
export const pickedFiles = (input) =>
  Array.from(input.files, (file) => ({ file, source: file.webkitRelativePath || file.name }));

// endpoint: '/files' or '/api/files'. reviewed: whether arrived files wait for approval.
// Returns the files of this page and the actions on them.
export function useUploads(endpoint, { reviewed, onArrived = () => {} } = {}) {
  const [files, setFiles] = useState([]);
  const list = useRef([]),
    arrived = useRef(onArrived);
  arrived.current = onArrived;
  const refresh = () => setFiles(list.current.map(({ file, xhr, ...row }) => ({ ...row })));
  const update = (row, change) => {
    Object.assign(row, change);
    refresh();
  };

  function send(row) {
    const xhr = new XMLHttpRequest();
    const query = new URLSearchParams({ folder: row.destination, path: row.target, by: row.by });
    let mark = { at: Date.now(), sent: 0 };
    update(row, { state: 'uploading', sent: 0, speed: 0, error: '', xhr });
    xhr.upload.onprogress = (e) => {
      const now = Date.now();
      if (now - mark.at >= 1000) {
        row.speed = (e.loaded - mark.sent) / ((now - mark.at) / 1000);
        mark = { at: now, sent: e.loaded };
      }
      update(row, { sent: e.loaded });
    };
    const done = (change) => {
      update(row, { ...change, speed: 0, xhr: null });
      next();
    };
    xhr.onload = () => {
      if (xhr.status === 201) {
        done({ state: reviewed ? 'waiting' : 'added', sent: row.size });
        arrived.current(row);
      } else {
        let error = 'Upload failed (' + xhr.status + ')';
        try {
          error = JSON.parse(xhr.responseText).error || error;
        } catch {}
        done({ state: 'failed', error });
      }
    };
    xhr.onerror = () => done({ state: 'failed', error: 'Connection lost' });
    xhr.onabort = () => done({ state: 'failed', error: 'Cancelled' });
    xhr.open('PUT', endpoint + '?' + query);
    xhr.send(row.file);
  }
  // Start queued files while fewer than PARALLEL are sending.
  function next() {
    const busy = list.current.filter((r) => r.state === 'uploading').length;
    for (const row of list.current
      .filter((r) => r.state === 'queued')
      .slice(0, Math.max(0, PARALLEL - busy)))
      send(row);
  }
  useEffect(() => () => list.current.forEach((r) => r.xhr?.abort()), []);

  // Upload [{file, source}] into destination (a contribution folder or a tree
  // folder), each at prefix/source below it. folder labels them in the list.
  function add({ destination, prefix = '', folder, by = '' }, items) {
    for (const { file, source } of items)
      list.current.push({
        id: ++serial,
        file,
        destination,
        folder,
        by,
        target: prefix ? prefix + '/' + source : source,
        path: prefix ? prefix + '/' + source : source,
        size: file.size,
        sent: 0,
        speed: 0,
        state: 'queued',
        error: '',
      });
    refresh();
    next();
  }
  return {
    files,
    add,
    active: files.some((f) => ['queued', 'uploading'].includes(f.state)),
    retry: () => {
      for (const r of list.current)
        if (r.state === 'failed') Object.assign(r, { state: 'queued', error: '' });
      next();
      refresh();
    },
    cancel: () => {
      for (const r of list.current)
        if (r.state === 'queued') ((r.state = 'failed'), (r.error = 'Cancelled'));
      list.current.forEach((r) => r.xhr?.abort());
      refresh();
    },
    clear: () => {
      list.current = list.current.filter((r) => !['waiting', 'added'].includes(r.state));
      refresh();
    },
  };
}
