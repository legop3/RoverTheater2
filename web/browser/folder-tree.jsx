// The folder tree beside the list.

import React, { useRef, useState, useLayoutEffect, useCallback, useEffect, useMemo } from 'react';
import { Tree } from 'react-arborist';
import { join } from './format.js';
import { dropProps } from './drag.js';

// The element's size, kept current.
function useSize() {
  const ref = useRef(null),
    [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([e]) =>
      setSize({ width: e.contentRect.width, height: e.contentRect.height }),
    );
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

// The folder tree. list(path) resolves to a folder's subfolder names; folders
// load when first opened and the open folder's branch is always shown.
const treeId = (path) => '/' + path;

export function FolderTree({ path, open, list, tick, drop, mark }) {
  const [loaded, setLoaded] = useState(() => new Map());
  const [ref, size] = useSize();
  const tree = useRef(null);
  const load = useCallback(
    (folder) =>
      list(folder).then(
        (names) => setLoaded((m) => new Map(m).set(folder, names)),
        () => {},
      ),
    [list],
  );
  // Reload what is open when the libraries change or after a change.
  useEffect(() => {
    setLoaded(new Map());
  }, [list]);
  useEffect(() => {
    for (const folder of loaded.keys()) load(folder);
  }, [tick]);
  // Opening a folder lists it and its ancestors again, so the tree can open and show it.
  useEffect(() => {
    for (const folder of [
      '',
      ...path
        .split('/')
        .filter(Boolean)
        .map((_, i, a) => a.slice(0, i + 1).join('/')),
    ])
      load(folder);
  }, [path, load]);
  const data = useMemo(() => {
    const node = (folder, name) => ({
      id: treeId(folder),
      path: folder,
      name,
      children: (loaded.get(folder) || []).map((child) => node(join(folder, child), child)),
    });
    return [node('', 'Top level')];
  }, [loaded]);
  useEffect(() => {
    const t = tree.current,
      id = treeId(path);
    if (!t) return;
    // The tree finds only shown nodes, so select once the opened branch is drawn.
    t.openParents(id);
    t.open(treeId(''));
    t.open(id);
    const frame = requestAnimationFrame(() => {
      t.select(id, { focus: false });
      t.scrollTo(id);
    });
    return () => cancelAnimationFrame(frame);
  }, [path, data, size.height > 0]);
  return (
    <div ref={ref} className="h-full text-sm" aria-label="Folders" role="navigation">
      {size.height > 0 && (
        <Tree
          ref={tree}
          data={data}
          width={size.width}
          height={size.height}
          rowHeight={26}
          indent={14}
          disableDrag
          disableDrop
          disableEdit
          disableMultiSelection
          openByDefault={false}
          aria-label="Folder tree"
          onToggle={(id) => {
            const node = tree.current?.get(id);
            if (node?.isOpen && !loaded.has(node.data.path)) load(node.data.path);
          }}
          onActivate={(node) => open(node.data.path)}
        >
          {({ node, style }) => (
            <div
              style={style}
              {...dropProps(node.data.path, drop)}
              className={
                'flex items-center gap-1 rounded px-1 cursor-default ' +
                (node.isSelected ? 'bg-sky-900/60' : 'hover:bg-neutral-800')
              }
            >
              <button
                type="button"
                tabIndex={-1}
                aria-label={(node.isOpen ? 'Collapse ' : 'Expand ') + node.data.name}
                className="w-4 text-slate-400"
                onClick={(e) => {
                  e.stopPropagation();
                  node.toggle();
                }}
              >
                {node.isOpen ? '▾' : '▸'}
              </button>
              <span className="truncate">
                {node.data.name}
                {mark?.(node.data.path)}
              </span>
            </div>
          )}
        </Tree>
      )}
    </div>
  );
}
