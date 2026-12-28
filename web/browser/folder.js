// The open folder in the URL, and a listing read page by page.

import { useState, useEffect, useCallback, useRef } from 'react';

// The open folder, kept in the page's address (?folder=), so reload, the
// browser's back and forward buttons and a pasted link return to it.
export function useFolder() {
  const read = () => new URLSearchParams(location.search).get('folder') || '';
  const [path, setPath] = useState(read);
  useEffect(() => {
    const back = () => setPath(read());
    addEventListener('popstate', back);
    return () => removeEventListener('popstate', back);
  }, []);
  const open = useCallback((next) => {
    if (next === read()) return setPath(next);
    const url = new URL(location.href);
    if (next) url.searchParams.set('folder', next);
    else url.searchParams.delete('folder');
    history.pushState(null, '', url);
    setPath(next);
  }, []);
  return [path, open];
}

// Every page of a paged listing. page(cursor) resolves to { items, next }; a
// newer call (or unmount) stops an older one. A new listing shows each page as
// it arrives; a reload of the same one keeps what is shown until it is whole.
export function usePages(load, deps) {
  const [state, setState] = useState({ items: [], done: false, error: '' });
  const [tick, setTick] = useState(0);
  const shown = useRef(null);
  useEffect(() => {
    const controller = new AbortController(),
      key = JSON.stringify(deps),
      fresh = shown.current !== key;
    shown.current = key;
    if (fresh) setState({ items: [], done: false, error: '' });
    (async () => {
      let items = [],
        cursor = null;
      // Typing in search waits for a pause.
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (controller.signal.aborted) return;
      try {
        do {
          const page = await load(cursor, controller.signal);
          items = items.concat(page.items);
          cursor = page.next;
          if (!controller.signal.aborted && (fresh || !cursor))
            setState({ ...page, items, done: !cursor, error: '' });
        } while (cursor && !controller.signal.aborted);
      } catch (e) {
        if (!controller.signal.aborted) setState((s) => ({ ...s, done: true, error: e.message }));
      }
    })();
    return () => controller.abort();
  }, [...deps, tick]);
  return [state, () => setTick((n) => n + 1)];
}
