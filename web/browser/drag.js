// Items dragged inside the page. Files from the computer pass through to the
// window (useWindowDrop). Dropping copies with Ctrl held or when every item
// is elsewhere; otherwise it moves.
export const INTERNAL = 'application/x-rt2-items';

// The items being dragged, while a drag lasts.
export const drag = { items: null };

export function dropProps(path, drop) {
  if (!drop) return { 'data-folder': path };
  const copy = (e) => e.ctrlKey || e.metaKey || drag.items.every((x) => x.elsewhere);
  return {
    'data-folder': path,
    onDragOver: (e) => {
      if (!drag.items || !e.dataTransfer.types.includes(INTERNAL)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = copy(e) ? 'copy' : 'move';
    },
    onDrop: (e) => {
      if (!drag.items || !e.dataTransfer.types.includes(INTERNAL)) return;
      e.preventDefault();
      e.stopPropagation();
      const items = drag.items,
        copying = copy(e);
      drag.items = null;
      drop(items, path, copying);
    },
  };
}
