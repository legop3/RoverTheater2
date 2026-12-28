// The Files page's menu for each kind of target (PLAN.md 1.4 Library item 7b):
// the open folder, search results, and items here or elsewhere.
import { api } from '../../ui.jsx';
import { fold, join, parentOf } from '../../browser/format.js';

export function fileMenu({
  path,
  open,
  picker,
  clip,
  setClip,
  setDialog,
  setFilter,
  setError,
  setReveal,
  setPreview,
  reload,
  replays,
  replayHere,
  actions,
}) {
  const { noLibrary, place, readOnly, copy } = actions;
  return ({ kind, chosen, edit }) => {
    const one = chosen.length === 1 ? chosen[0] : null;
    if (kind === 'space')
      return [
        {
          id: 'folder',
          label: 'New folder',
          disabled: noLibrary(path),
          run: () => setDialog({ kind: 'folder' }),
        },
        {
          id: 'upload',
          label: 'Upload files',
          disabled: noLibrary(path),
          run: () => picker.current?.click(),
        },
        {
          id: 'stream',
          label: 'Add stream',
          disabled: noLibrary(path),
          run: () => setDialog({ kind: 'stream' }),
        },
        {
          id: 'paste',
          label: 'Paste',
          shortcut: 'Ctrl+V',
          disabled: !clip && 'Nothing cut or copied',
          run: () => {
            place(clip.items, path, clip.op === 'copy');
            setClip(null);
          },
        },
        '-',
        { id: 'duplicates', label: 'Find duplicates', run: () => setFilter('duplicates') },
        {
          id: 'rescan',
          label: 'Rescan folders',
          run: () =>
            api('rescan', { method: 'POST', body: '{}' }).catch((e) => setError(e.message)),
        },
        { id: 'refresh', label: 'Refresh', run: reload },
      ];
    if (chosen.every((e) => e.found))
      return one
        ? [
            {
              id: 'reveal',
              label: 'Open folder',
              shortcut: 'Enter',
              run: () => {
                open(parentOf(one.path));
                setReveal(one.path.split('/').pop());
              },
            },
            {
              id: 'preview',
              label: 'Preview',
              disabled: !one.id.startsWith('local:') && 'Only files here preview from search',
              run: () => setPreview(one.key),
            },
          ]
        : [];
    const locked = readOnly(chosen);
    const files = chosen.every((e) => !e.directory);
    return [
      ...(one
        ? [
            one.directory
              ? {
                  id: 'open',
                  label: 'Open',
                  shortcut: 'Enter',
                  run: () => open(join(path, one.name)),
                }
              : {
                  id: 'preview',
                  label: 'Preview',
                  shortcut: 'Enter',
                  run: () => setPreview(one.key),
                },
          ]
        : []),
      {
        id: 'rename',
        label: one ? 'Rename' : 'Rename ' + chosen.length + ' files',
        shortcut: 'F2',
        disabled:
          locked ||
          (!one &&
            !(files && new Set(chosen.map((e) => e.root.id)).size === 1) &&
            'Rename several files of one library at once'),
        run: () => (one ? edit(one) : setDialog({ kind: 'rename', items: chosen })),
      },
      {
        id: 'move',
        label: 'Move to…',
        disabled: locked,
        run: () => setDialog({ kind: 'move', items: chosen }),
      },
      {
        id: 'delete',
        label: 'Delete',
        shortcut: 'Delete',
        disabled: locked,
        run: () => setDialog({ kind: 'delete', items: chosen }),
      },
      '-',
      {
        id: 'cut',
        label: 'Cut',
        shortcut: 'Ctrl+X',
        menuOnly: true,
        disabled: locked,
        run: () => setClip({ op: 'cut', items: chosen }),
      },
      {
        id: 'copy',
        label: 'Copy',
        shortcut: 'Ctrl+C',
        menuOnly: true,
        disabled:
          !chosen.every((e) => e.elsewhere) &&
          'Only files on other installations or in the cache copy',
        run: () => setClip({ op: 'copy', items: chosen }),
      },
      {
        id: 'copy-here',
        label: 'Copy here',
        disabled: !chosen.every((e) => e.elsewhere)
          ? 'Only files on other installations or in the cache copy'
          : noLibrary(path),
        run: () => copy(chosen, path),
      },
      ...(one?.directory
        ? [
            {
              id: 'paste',
              label: 'Paste into folder',
              menuOnly: true,
              disabled: !clip && 'Nothing cut or copied',
              run: () => {
                place(clip.items, join(path, one.name), clip.op === 'copy');
                setClip(null);
              },
            },
            fold(replays ?? '\0') === fold(join(path, one.name))
              ? { id: 'replays', label: 'Stop saving replays here', run: () => replayHere(null) }
              : {
                  id: 'replays',
                  label: 'Save MRR replays here',
                  run: () => replayHere(join(path, one.name)),
                },
          ]
        : []),
    ];
  };
}
