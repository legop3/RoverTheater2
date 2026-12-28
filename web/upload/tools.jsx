// The public page's tools: the file and folder pickers, and the uploader's
// name, or where uploads go when this folder takes none.
import React from 'react';
import { Button, Input } from '../ui.jsx';

export const UploadTools = ({
  filePicker,
  folderPicker,
  pick,
  target,
  name,
  setName,
  destinations,
  open,
}) => (
  <>
    <input ref={filePicker} type="file" multiple hidden aria-label="Choose files" onChange={pick} />
    <input
      ref={folderPicker}
      type="file"
      webkitdirectory=""
      multiple
      hidden
      aria-label="Choose a folder"
      onChange={pick}
    />
    {target ? (
      <Input
        aria-label="Your name"
        placeholder="Your name"
        title="Shown in chat with your uploads"
        maxLength={40}
        value={name}
        onChange={setName}
      />
    ) : (
      destinations.length > 0 && (
        <span className="flex flex-wrap items-center gap-1 text-sm">
          <span className="text-slate-400">Uploads go into</span>
          {destinations.map((d) => (
            <Button key={d.path} onClick={() => open(d.path)}>
              {d.path || 'Top level'}
            </Button>
          ))}
        </span>
      )
    )}
  </>
);
