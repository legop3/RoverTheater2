// The add-stream form, shared by the operator UI and the public page.
import React, { useState } from 'react';
import { Button, Field, Input } from './ui.jsx';

// A stream is a .m3u file naming one link. add(url, name) writes or submits it,
// returning false to keep the fields. Not a form: the public page nests it in one.
export function AddStream({ add, busy, nameRequired = false }) {
  const [url, setUrl] = useState(''),
    [name, setName] = useState('');
  return (
    <div
      role="group"
      aria-label="Add a stream"
      className="flex flex-wrap items-end gap-2"
      onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
    >
      <Field label="Stream link">
        <Input value={url} onChange={setUrl} />
      </Field>
      <Field label={nameRequired ? 'Name' : 'Name (optional)'}>
        <Input value={name} onChange={setName} />
      </Field>
      <Button
        disabled={busy || !url.trim() || (nameRequired && !name.trim())}
        onClick={async () => {
          if ((await add(url.trim(), name.trim())) !== false) {
            setUrl('');
            setName('');
          }
        }}
      >
        Add stream
      </Button>
    </div>
  );
}
