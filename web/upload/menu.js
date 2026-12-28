// What can be done with each kind of target on the public page (PLAN.md 1.4
// Library item 7b): open folders, preview and download files, upload here.
import { join } from '../browser/format.js';

export function publicMenu({
  path,
  open,
  setPreview,
  closed,
  limit,
  filePicker,
  folderPicker,
  stream,
  setStream,
  refresh,
}) {
  return ({ kind, chosen }) => {
    const one = chosen[0];
    if (kind === 'folder')
      return [
        { id: 'open', label: 'Open', shortcut: 'Enter', run: () => open(join(path, one.name)) },
      ];
    if (kind === 'file')
      return one.ghost
        ? []
        : [
            { id: 'preview', label: 'Preview', shortcut: 'Enter', run: () => setPreview(one.key) },
            {
              id: 'download',
              label: 'Download',
              run: () => {
                location.href = '/download/' + one.id;
              },
            },
          ];
    if (kind === 'several') return [];
    return [
      {
        id: 'upload',
        label: 'Upload files',
        disabled: closed,
        title: limit,
        run: () => filePicker.current?.click(),
      },
      {
        id: 'upload-folder',
        label: 'Upload a folder',
        disabled: closed,
        run: () => folderPicker.current?.click(),
      },
      { id: 'stream', label: 'Add a stream link', disabled: closed, run: () => setStream(!stream) },
      { id: 'refresh', label: 'Refresh', run: refresh },
    ];
  };
}
