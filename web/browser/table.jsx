// The list's columns, row sizes, sorting and remembered settings.

import React, { useState, useRef, useLayoutEffect } from 'react';
import {
  tableFeatures,
  rowSortingFeature,
  columnSizingFeature,
  columnResizingFeature,
} from '@tanstack/react-table';
import { fold } from './format.js';

export const ROW = 28,
  HEADER = 28;

export const features = tableFeatures({
  rowSortingFeature,
  columnSizingFeature,
  columnResizingFeature,
});

export const COLUMNS = [
  { id: 'name', header: 'Name', accessorFn: (e) => e.name, size: 420, minSize: 140 },
  { id: 'size', header: 'Size', accessorFn: (e) => e.size, size: 100, minSize: 60 },
  { id: 'modified', header: 'Modified', accessorFn: (e) => e.modified, size: 180, minSize: 80 },
  { id: 'where', header: 'Where', accessorFn: (e) => e.where, size: 220, minSize: 80 },
];

// Folders first, then files, each by the sorted column; with no sort, as given.
export function ordered(entries, sorting) {
  const [sort] = sorting;
  if (!sort) return entries;
  const value = (e) =>
    sort.id === 'size'
      ? (e.size ?? -1)
      : sort.id === 'modified'
        ? e.modified || ''
        : sort.id === 'where'
          ? fold(e.where || '')
          : fold(e.name);
  const compare = (a, b) =>
    (value(a) < value(b) ? -1 : value(a) > value(b) ? 1 : a.name.localeCompare(b.name)) *
    (sort.desc ? -1 : 1);
  return [
    ...entries.filter((e) => e.directory).sort(compare),
    ...entries.filter((e) => !e.directory).sort(compare),
  ];
}

// Sort and column widths, remembered by the browser.
export function useRemembered(key, initial) {
  const [value, setValue] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(key)) ?? initial;
    } catch {
      return initial;
    }
  });
  const set = (updater) =>
    setValue((old) => {
      const next = typeof updater === 'function' ? updater(old) : updater;
      localStorage.setItem(key, JSON.stringify(next));
      return next;
    });
  return [value, set];
}

// Fill the window from this element's top down.
export function useFill() {
  const ref = useRef(null),
    [height, setHeight] = useState(null);
  useLayoutEffect(() => {
    const fit = () =>
      ref.current &&
      setHeight(Math.max(320, innerHeight - ref.current.getBoundingClientRect().top - scrollY - 4));
    fit();
    addEventListener('resize', fit);
    return () => removeEventListener('resize', fit);
  }, []);
  return [ref, height];
}

// The kind of target a menu is for.
export const kindOf = (chosen) =>
  !chosen.length
    ? 'space'
    : chosen.length > 1
      ? 'several'
      : chosen[0].directory
        ? 'folder'
        : 'file';
