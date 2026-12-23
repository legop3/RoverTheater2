// Uploads waiting for approval in or below a folder: preview, approve or
// reject, singly or selected together. Each waits in its folder under the
// pending marker; approving removes the marker, rejecting moves it to the
// trash (restorable from Activity). Rename or move a file after approving it.
import React, { useEffect, useRef, useState } from 'react';
import { Button, Card, Check, Note, Fail, Warn, api, bytes } from '../ui.jsx';

export const PendingReview = ({ folder, empty }) => (
  <Review key={folder} folder={folder} empty={empty} />
);

const fileUrl = (x) =>
  '/api/library/preview?' + new URLSearchParams({ root: x.root_id, path: x.relative });

function Review({ folder, empty }) {
  const [data, setData] = useState(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(null),
    [selection, setSelection] = useState([]);
  const latest = useRef(0);
  async function load() {
    const seq = ++latest.current;
    try {
      const result = await api('contributions?' + new URLSearchParams({ folder }));
      if (seq !== latest.current) return;
      setData(result);
      const ids = new Set(result.items.map((x) => x.id));
      setSelection((s) => s.filter((id) => ids.has(id)));
    } catch (e) {
      if (seq === latest.current) setError(e.message);
    }
  }
  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => {
      clearInterval(t);
      latest.current++;
    };
  }, []);
  async function review(ids, action) {
    if (action === 'reject' && !window.confirm('Move ' + ids.length + ' upload(s) to the trash?'))
      return;
    setBusy(true);
    setError('');
    try {
      const byId = new Map(data.items.map((x) => [x.id, x]));
      const { results } = await api('contributions/review', {
        method: 'POST',
        body: JSON.stringify({
          action,
          files: ids.map((id) => ({ root: byId.get(id).root_id, path: byId.get(id).relative })),
        }),
      });
      await load();
      setError(
        results
          .filter((r) => !r.ok)
          .map((r) => (byId.get(r.id)?.name || r.id) + ': ' + r.error)
          .join(' · '),
      );
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  if (!data?.items.length)
    return error ? (
      <Fail>{error}</Fail>
    ) : empty && data ? (
      <Card title="Uploads waiting for approval">
        <Note>Nothing waiting.</Note>
      </Card>
    ) : null;
  return (
    <Card
      title={'Uploads waiting for approval' + (folder ? ' in ' + folder : '')}
      meta={data.items.length + ' files · ' + bytes(data.stats.bytes)}
    >
      <Fail>{error}</Fail>
      <div className="flex flex-wrap gap-2 items-center">
        <Button disabled={busy} onClick={() => setSelection(data.items.map((x) => x.id))}>
          Select all
        </Button>
        {selection.length > 0 && (
          <>
            <Button disabled={busy} onClick={() => review(selection, 'approve')}>
              Approve selected ({selection.length})
            </Button>
            <Button disabled={busy} onClick={() => review(selection, 'reject')}>
              Reject selected
            </Button>
          </>
        )}
      </div>
      <ul className="divide-y divide-neutral-700 mt-2">
        {data.items.map((x) => (
          <li key={x.id} className="py-1 flex flex-wrap gap-2 items-center">
            <Check
              label=""
              value={selection.includes(x.id)}
              onChange={(on) =>
                setSelection((s) => (on ? [...s, x.id] : s.filter((id) => id !== x.id)))
              }
            />
            <div className="flex-1 min-w-48 text-sm">
              <div className="break-all">{x.name}</div>
              <div className="text-xs text-slate-400">
                {bytes(x.size)} · {new Date(x.mtime).toLocaleString()}
              </div>
              <Warn>
                {x.duplicate &&
                  'Same bytes as ' +
                    x.duplicate +
                    (x.otherCopies > 1 ? ' and ' + (x.otherCopies - 1) + ' more' : '')}
              </Warn>
            </div>
            <div className="flex flex-wrap gap-1">
              <Button onClick={() => setPreview(preview === x.id ? null : x.id)}>
                {preview === x.id ? 'Close preview' : 'Preview'}
              </Button>
              <a
                className="button-dark px-2 py-1"
                href={fileUrl(x)}
                download={x.name.split('/').pop()}
              >
                Download
              </a>
              <Button disabled={busy} onClick={() => review([x.id], 'approve')}>
                Approve
              </Button>
              <Button disabled={busy} onClick={() => review([x.id], 'reject')}>
                Reject
              </Button>
            </div>
            {preview === x.id && (
              <video
                className="w-full max-h-80"
                controls
                preload="metadata"
                aria-label={'Preview ' + x.name}
                src={fileUrl(x)}
              />
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}
