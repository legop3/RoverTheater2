// A copy of a document without where the libraries are: each storage
// location's host, share, folder and label, in every text it appears in.
export function withoutLocations(doc, roots, label) {
  const secrets = roots
    .flatMap((r) => [
      ...Object.entries(r.remote || {})
        .filter(([k]) => k !== 'protocol')
        .map(([, v]) => v),
      r.mount,
      label(r),
    ])
    .filter((v) => typeof v === 'string' && v.length > 2)
    .sort((a, b) => b.length - a.length);
  const clean = (v) =>
    typeof v === 'string'
      ? secrets.reduce((t, s) => t.replaceAll(s, '[library location]'), v)
      : Array.isArray(v)
        ? v.map(clean)
        : v && typeof v === 'object'
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)]))
          : v;
  return clean(doc);
}
