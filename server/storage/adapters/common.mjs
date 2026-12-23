// Field checks shared by the adapters. Remote paths are relative to the
// configured folder: no backslashes, dot segments or control characters.
export function text(v, max = 1000) {
  if (typeof v !== 'string' || v.length > max || /[\x00-\x1f\x7f]/.test(v))
    throw Error('Invalid storage connection field');
  return v;
}
export function remotePath(v = '') {
  const value = text(v, 2000);
  if (value.includes('\\') || value.split('/').some((x) => x === '..' || x === '.'))
    throw Error('Invalid storage folder');
  return value.split('/').filter(Boolean).join('/');
}
export function hostName(v, message = 'Enter a hostname or IPv4 address') {
  const host = text(v || '', 253).trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host)) throw Error(message);
  return host;
}
export function integer(v, min, max, message = 'Invalid storage connection number') {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw Error(message);
  return n;
}
// Paths compared case-sensitively unless the adapter folds them.
export const host = (value) => value.toLowerCase().replace(/\.$/, '');
// The next descriptor when the folder picker opens a subfolder.
export const intoFolder = (remote, name) => ({
  ...remote,
  folder: [remote.folder, name].filter(Boolean).join('/'),
});
