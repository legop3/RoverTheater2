// The context menu's items.

import React from 'react';
import * as ContextMenu from '@radix-ui/react-context-menu';

// One menu item: { id, label, run, disabled: false or the reason, shortcut }.
export const MenuItems = ({ items }) =>
  items.map((item, i) =>
    item === '-' ? (
      <ContextMenu.Separator key={'-' + i} className="my-1 border-t border-neutral-700" />
    ) : (
      <ContextMenu.Item
        key={item.id}
        disabled={!!item.disabled}
        title={item.disabled || undefined}
        onSelect={() => item.run()}
        className="flex gap-4 justify-between px-3 py-1 outline-none cursor-default data-[highlighted]:bg-neutral-700 data-[disabled]:opacity-40"
      >
        <span>{item.label}</span>
        {item.shortcut && <span className="text-xs text-slate-400">{item.shortcut}</span>}
      </ContextMenu.Item>
    ),
  );
