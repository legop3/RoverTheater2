import React from 'react';
import * as RadixDialog from '@radix-ui/react-dialog';
import { Card, Button } from '../ui.jsx';

// A modal dialog. Escape, the close button and a click outside close it.
export function Dialog({ title, close, children }) {
  return (
    <RadixDialog.Root open onOpenChange={(open) => !open && close()}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-50 bg-black/60" />
        <RadixDialog.Content
          aria-describedby={undefined}
          className="fixed z-50 left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[min(36rem,calc(100vw-1rem))] max-h-[90vh] overflow-auto"
        >
          <RadixDialog.Title className="sr-only">{title}</RadixDialog.Title>
          <Card
            title={title}
            actions={
              <RadixDialog.Close asChild>
                <Button aria-label="Close dialog">✕</Button>
              </RadixDialog.Close>
            }
          >
            {children}
          </Card>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}

// Name/value pairs for the details panel; empty values are left out.
export const Facts = ({ rows }) => (
  <dl className="grid grid-cols-[auto_1fr] gap-x-2 break-all">
    {rows
      .filter(([, v]) => v)
      .map(([k, v]) => (
        <React.Fragment key={k}>
          <dt className="text-slate-400">{k}</dt>
          <dd>{v}</dd>
        </React.Fragment>
      ))}
  </dl>
);
