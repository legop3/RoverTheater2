// Names, paths, sizes and dates as the file manager shows them.

export const fold = (v) => v.normalize('NFC').toLowerCase();

export const within = (folder, path) =>
  !folder || fold(path) === fold(folder) || fold(path).startsWith(fold(folder) + '/');

export const parentOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

export const date = (iso) =>
  iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';

export const join = (...parts) => parts.filter(Boolean).join('/');

export const bytes = (n) =>
  n == null
    ? ''
    : n >= 1e9
      ? (n / 1e9).toFixed(2) + ' GB'
      : n >= 1e6
        ? (n / 1e6).toFixed(1) + ' MB'
        : n >= 1e3
          ? Math.round(n / 1e3) + ' kB'
          : n + ' B';
