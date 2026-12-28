// The file manager's toolbar: back, forward and up, where the folder is,
// search, the page's tools, then the actions for the folder and selection on
// one line with the status, so selecting never moves the list.
import React from 'react';
import { Button, Input } from '../ui.jsx';
import { parentOf } from './format.js';
import { Breadcrumb } from './breadcrumb.jsx';

export function Toolbar({
  path,
  open,
  drop,
  search,
  setSearch,
  searchBox,
  tools,
  actions,
  status,
  notice,
}) {
  return (
    <div
      role="toolbar"
      aria-label="Folder"
      className="flex flex-wrap items-center gap-1 px-2 py-1 border-b border-neutral-700"
    >
      <Button aria-label="Back" onClick={() => history.back()}>
        ←
      </Button>
      <Button aria-label="Forward" onClick={() => history.forward()}>
        →
      </Button>
      <Button aria-label="Up one folder" disabled={!path} onClick={() => open(parentOf(path))}>
        ↑
      </Button>
      <div className="min-w-0 mr-auto">
        <Breadcrumb path={path} open={open} drop={drop} />
      </div>
      {setSearch && (
        <div className="w-full sm:w-64">
          <Input
            ref={searchBox}
            type="search"
            className="field-input w-full px-2 py-1"
            maxLength={200}
            aria-label={'Search ' + (path || 'the library')}
            placeholder={'Search ' + (path || 'the library')}
            value={search}
            onChange={setSearch}
          />
        </div>
      )}
      {tools}
      <div className="w-full flex items-center gap-2">
        <div
          role="group"
          aria-label="File actions"
          className="flex flex-nowrap items-center gap-1 min-w-0 overflow-x-auto [&>button]:shrink-0"
        >
          {actions.map((item) => (
            <Button
              key={item.id}
              disabled={!!item.disabled}
              title={item.disabled || item.title || item.shortcut || undefined}
              onClick={() => item.run()}
            >
              {item.label}
            </Button>
          ))}
        </div>
        <span className="ml-auto shrink-0 text-sm text-slate-400" role="status">
          {status}
        </span>
      </div>
      {notice}
    </div>
  );
}
