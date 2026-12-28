// The details of the selection on the Files page: facts about one item with
// its preview, or the count and size of several, and why they are read-only.
import React from 'react';
import { Button, bytes, libraryLabel } from '../../ui.jsx';
import { join, date } from '../../browser/format.js';
import { Facts } from '../../browser/dialog.jsx';

export function fileDetails({ path, preview, setPreview, readOnly }) {
  return (chosen) => {
    const one = chosen.length === 1 ? chosen[0] : null,
      note = readOnly(chosen);
    if (!one)
      return (
        <div className="flex flex-col gap-3">
          <p>
            {chosen.length} items selected · {bytes(chosen.reduce((n, e) => n + (e.size || 0), 0))}
          </p>
          {note && <p className="text-xs text-amber-300">{note}</p>}
        </div>
      );
    const source = one.found
      ? one.id.startsWith('local:') && { id: one.id }
      : !one.directory &&
        (one.elsewhere
          ? { entry: JSON.stringify(one.item) }
          : { root: one.root.id, path: join(one.relative, one.name) });
    return (
      <div className="flex flex-col gap-3">
        <Facts
          rows={[
            ['Name', one.name.split('/').pop()],
            ['Path', one.path || join(path, one.name)],
            ['Size', !one.directory && bytes(one.size)],
            ['Modified', date(one.modified)],
            ['State', one.state],
            [
              'Where',
              one.directory && !one.holders.length
                ? 'Mount point or elsewhere'
                : one.directory
                  ? one.holders.map((h) => libraryLabel(h.root)).join(', ')
                  : one.where,
            ],
          ]}
        />
        {source &&
          (preview === one.key ? (
            <video
              className="w-full"
              controls
              autoPlay
              preload="metadata"
              aria-label={'Preview ' + one.name}
              src={'/api/library/preview?' + new URLSearchParams(source)}
            />
          ) : (
            <Button onClick={() => setPreview(one.key)}>Preview</Button>
          ))}
        {note && <p className="text-xs text-amber-300">{note}</p>}
      </div>
    );
  };
}
