// The details of the selection on the public page: facts, preview and download.
import React from 'react';
import { Button, Note, bytes } from '../ui.jsx';
import { join, date } from '../browser/format.js';
import { Facts } from '../browser/dialog.jsx';

export function publicDetails({ path, open, preview, setPreview, accepts }) {
  return (chosen) => {
    const one = chosen.length === 1 ? chosen[0] : null;
    if (!one)
      return (
        <p>
          {chosen.length} items selected · {bytes(chosen.reduce((n, e) => n + (e.size || 0), 0))}
        </p>
      );
    return (
      <div className="flex flex-col gap-3">
        <Facts
          rows={[
            ['Name', one.name.split('/').pop()],
            ['Path', join(path, one.name)],
            ['Size', !one.directory && bytes(one.size)],
            ['Modified', date(one.modified)],
            ['Where', one.where],
            ['Uploads', one.directory && accepts(join(path, one.name)) && 'Accepted here'],
          ]}
        />
        {one.directory && <Button onClick={() => open(join(path, one.name))}>Open</Button>}
        {one.id &&
          (preview === one.key ? (
            <video
              className="w-full"
              controls
              autoPlay
              preload="metadata"
              aria-label={'Preview ' + one.name}
              src={'/download/' + one.id}
            />
          ) : (
            <Button onClick={() => setPreview(one.key)}>Preview</Button>
          ))}
        {one.id && (
          <a
            className="button-dark px-2 py-1 text-center"
            href={'/download/' + one.id}
            aria-label={'Download ' + one.name}
          >
            Download
          </a>
        )}
        {one.ghost && <Note>Waiting for the operator’s approval.</Note>}
      </div>
    );
  };
}
