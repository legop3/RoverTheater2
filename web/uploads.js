// Uploads over tus through Uppy, shared by the public page and the operator UI.
// The public page sends to /files (the operator approves each file); the
// operator UI sends to /api/files (published as each file arrives).
// Uppy retries dropped connections by itself and resumes from the offset the
// server has committed. A file chosen again after a reload resumes too: its
// upload address and batch token are remembered in this browser.
import { useEffect, useRef, useState } from 'react';
import Uppy from '@uppy/core';
import Tus from '@uppy/tus';

const TOKENS = 'rt2-upload-tokens';
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const newToken = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const tokens = () => { try { return JSON.parse(localStorage.getItem(TOKENS)) || {}; } catch { return {}; } };
const keep = (map) => localStorage.setItem(TOKENS, JSON.stringify(map));
const fileKey = (file, destination, path) => [destination, path, file.size, file.lastModified].join('\n');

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
  const entries = Array.from(transfer.items || [], (item) => item.webkitGetAsEntry?.()).filter(Boolean);
  const files = Array.from(transfer.files || []);
  return (async () => {
    const items = [];
    if (entries.length) for (const entry of entries) await collectEntry(entry, '', items);
    else for (const file of files) items.push({ file, source: file.name });
    return items;
  })();
}

// Files from a picker: a folder picker keeps the path below the chosen folder.
export const pickedFiles = (input) => Array.from(input.files, (file) => ({ file, source: file.webkitRelativePath || file.name }));

// The server's reason, without tus's request details.
function reason(error) {
  const body = error?.originalResponse?.getBody?.();
  if (body) return String(body).trim().slice(0, 300);
  if (error?.originalRequest && !error.originalResponse) return 'Connection lost. Retrying did not help; try again.';
  return error?.message || 'Upload failed';
}

// endpoint: '/files' or '/api/files'. reviewed: whether arrived files wait for approval.
// Returns the files of this page and the actions on them.
export function useUploads(endpoint, { reviewed, onArrived = () => {} } = {}) {
  const [files, setFiles] = useState([]);
  const uppy = useRef(null), speed = useRef(new Map()), arrived = useRef(onArrived);
  arrived.current = onArrived;
  if (!uppy.current) {
    uppy.current = new Uppy({ autoProceed: true, allowMultipleUploadBatches: true })
      .use(Tus, {
        endpoint,
        chunkSize: 8 * 1024 * 1024,
        retryDelays: [0, 1000, 3000, 5000, 10000, 20000, 30000, 60000],
        limit: 3,
        allowedMetaFields: ['destination', 'path', 'by'],
        headers: (file) => ({ authorization: 'Bearer ' + file.meta.batch }),
        removeFingerprintOnSuccess: true,
      });
  }
  useEffect(() => {
    const u = uppy.current;
    const errors = new Map();
    const refresh = () => setFiles(u.getFiles().map((f) => {
      const p = f.progress || {}, s = speed.current.get(f.id);
      const state = f.error ? 'failed' : p.uploadComplete ? (reviewed ? 'waiting' : 'added')
        : f.isPaused ? 'paused' : p.uploadStarted ? 'uploading' : 'queued';
      return { id: f.id, path: f.meta.path, folder: f.meta.folder, size: f.size, sent: p.bytesUploaded || 0, state,
        error: f.error ? errors.get(f.id) || f.error : '', speed: state === 'uploading' ? s?.rate || 0 : 0 };
    }));
    const progress = (file, p) => {
      const now = Date.now(), s = speed.current.get(file.id) || { at: now, bytes: p.bytesUploaded, rate: 0 };
      if (now - s.at >= 1000) speed.current.set(file.id, { at: now, bytes: p.bytesUploaded, rate: (p.bytesUploaded - s.bytes) / ((now - s.at) / 1000) });
      else if (!speed.current.has(file.id)) speed.current.set(file.id, s);
      refresh();
    };
    const failed = (file, error) => { if (file) errors.set(file.id, reason(error)); refresh(); };
    const succeeded = (file) => {
      const map = tokens();
      delete map[file.meta.key];
      keep(map);
      refresh();
      arrived.current(file);
    };
    u.on('state-update', refresh).on('upload-progress', progress).on('upload-error', failed).on('upload-success', succeeded);
    return () => { u.off('state-update', refresh).off('upload-progress', progress).off('upload-error', failed).off('upload-success', succeeded); };
  }, [reviewed]);
  useEffect(() => () => uppy.current.destroy(), []);

  // Upload [{file, source}] into destination (a contribution folder or a tree
  // folder), each at prefix/source below it. folder labels them in the list.
  // A file this browser started before keeps its batch, so it resumes.
  function add({ destination, prefix = '', folder, by = '' }, items) {
    const map = tokens(), batch = newToken(), skipped = [];
    for (const { file, source } of items) {
      const path = prefix ? prefix + '/' + source : source;
      const key = fileKey(file, destination, path);
      map[key] ??= batch;
      try {
        uppy.current.addFile({ name: path, type: file.type, data: file,
          meta: { destination, path, by, folder, batch: map[key], key, relativePath: path } });
      } catch (e) { skipped.push(path + ': ' + (e.message || 'not added')); }
    }
    keep(map);
    return skipped;
  }
  const u = uppy.current;
  return {
    files, add,
    active: files.some((f) => ['queued', 'uploading'].includes(f.state)),
    pause: () => u.pauseAll(),
    resume: () => u.resumeAll(),
    retry: () => u.retryAll(),
    clear: () => { for (const f of u.getFiles()) if (f.progress?.uploadComplete) u.removeFile(f.id); },
    cancel: (id) => u.removeFile(id),
  };
}
