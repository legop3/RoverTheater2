// Compatibility adapter for the pinned upstream CardFrame and theme components. RoverTheater2 has no MRR browser session, so session selectors get neutral state and UI preferences stay local.

import { useCallback, useSyncExternalStore } from 'react';
// Supply the minimal session shape expected by imported components.
const neutral = { session: null };
const listeners = new Set(),
  values = new Map(),
  empty = Object.freeze({});
const subscribe = (fn) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export const useSessionSelector = (selector) => selector(neutral);
// Cache browser-local namespaced preferences, falling back on invalid or unavailable storage.
function read(key, fallback) {
  if (!values.has(key)) {
    try {
      values.set(key, JSON.parse(localStorage.getItem('rt2:' + key)) || fallback);
    } catch {
      values.set(key, fallback);
    }
  }
  return values.get(key);
}
// Expose a React external store with stable snapshots and notify subscribers when preferences change.
export function useSettingsNamespace(key, fallback = empty) {
  const snapshot = useCallback(() => read(key, fallback), [key, fallback]);
  const value = useSyncExternalStore(subscribe, snapshot, snapshot);
  const save = useCallback(
    (patch) => {
      const next = { ...read(key, fallback), ...patch };
      values.set(key, next);
      try {
        localStorage.setItem('rt2:' + key, JSON.stringify(next));
      } catch {}
      for (const fn of listeners) fn();
    },
    [key, fallback],
  );
  return { value, status: 'ready', save };
}
