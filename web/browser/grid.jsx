// The list's column headers, sortable and resizable, and its rows.
import React from 'react';
import { ROW, HEADER } from './table.jsx';
import { bytes, date } from './format.js';
import { NameCell } from './name-cell.jsx';

export const HeaderRows = ({ table }) =>
  table.getHeaderGroups().map((group) => (
    <div
      key={group.id}
      role="row"
      aria-rowindex={1}
      className="sticky top-0 z-10 flex bg-neutral-950 text-slate-400 text-sm border-b border-neutral-800"
      style={{ height: HEADER }}
    >
      {group.headers.map((header) => {
        const sorted = header.column.getIsSorted();
        return (
          <div
            key={header.id}
            role="columnheader"
            aria-sort={sorted ? (sorted === 'asc' ? 'ascending' : 'descending') : 'none'}
            className="relative flex items-center px-2 shrink-0"
            style={{ width: header.getSize() }}
          >
            <button
              type="button"
              className="truncate text-left flex-1"
              onClick={header.column.getToggleSortingHandler()}
            >
              {header.column.columnDef.header}
              {sorted ? (sorted === 'asc' ? ' ▲' : ' ▼') : ''}
            </button>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={'Resize ' + header.column.columnDef.header}
              onMouseDown={header.getResizeHandler()}
              onTouchStart={header.getResizeHandler()}
              onDoubleClick={() => header.column.resetSize()}
              className={
                'absolute right-0 top-1 bottom-1 w-1.5 cursor-col-resize ' +
                (header.column.getIsResizing() ? 'bg-sky-500' : 'hover:bg-neutral-600')
              }
            />
          </div>
        );
      })}
    </div>
  ));

// One entry's row. events: the row's drag, pointer and click handlers;
// target: its drop handlers when it is a folder things can be dropped on.
export function FileRow({
  entry,
  i,
  top,
  on,
  focused,
  editing,
  width,
  headers,
  draggable,
  target,
  events,
  done,
}) {
  return (
    <div
      id={'row-' + i}
      role="row"
      aria-rowindex={i + 2}
      aria-selected={on}
      data-name={entry.name}
      draggable={draggable}
      {...events}
      {...target}
      className={
        'absolute left-0 flex items-center text-sm cursor-default border-b border-neutral-900 ' +
        (on ? 'bg-sky-900/60' : 'hover:bg-neutral-800') +
        (focused ? ' outline outline-1 -outline-offset-1 outline-sky-700/70' : '')
      }
      style={{ top: HEADER + top, height: ROW, width }}
    >
      {headers.map((header) => (
        <div
          key={header.id}
          role="gridcell"
          className={'px-2 shrink-0 truncate ' + (header.id === 'name' ? '' : 'text-slate-300')}
          style={{ width: header.getSize() }}
        >
          {header.id === 'name' ? (
            <NameCell entry={entry} editing={editing} done={done} />
          ) : header.id === 'size' ? (
            entry.directory ? (
              ''
            ) : (
              bytes(entry.size)
            )
          ) : header.id === 'modified' ? (
            date(entry.modified)
          ) : (
            <span className="text-xs text-slate-400">{entry.where}</span>
          )}
        </div>
      ))}
    </div>
  );
}
