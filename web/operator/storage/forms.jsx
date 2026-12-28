// The storage browser's parts: servers found on the network, the form for
// network storage, and folders on this computer.
import React from 'react';
import { Button, Field, Input, Note, bytes, uid } from '../../ui.jsx';
import { Folders } from './folders.jsx';

const parent = (p) => p.split('/').slice(0, -1).join('/');

export const FoundServers = ({ servers, label, pick, discover }) => (
  <div className="flex flex-wrap gap-2 items-center text-sm">
    <span className="text-slate-400">Found on the network:</span>
    {Object.entries(Object.groupBy(servers, (x) => x.host)).map(([host, services]) => (
      <span key={host} className="flex flex-wrap items-center gap-1">
        {services[0].name} ({host}){' '}
        {services.map((x) => (
          <Button key={x.protocol + (x.port || '')} onClick={() => pick(x)}>
            {label(x.protocol)}
          </Button>
        ))}
      </span>
    ))}
    <Button onClick={discover}>Search again</Button>
  </div>
);

export const NetworkFolder = ({
  network,
  adapter,
  remote,
  edit,
  busy,
  browse,
  trail,
  listing,
  ready,
  writable,
  onAdd,
}) => (
  <>
    <div className="grid sm:grid-cols-3 gap-2">
      <Field label="Kind">
        <select
          className="field-input"
          value={remote.protocol}
          onChange={(e) => edit(network.find((a) => a.protocol === e.target.value).draft)}
        >
          {network.map((a) => (
            <option key={a.protocol} value={a.protocol}>
              {a.name}
            </option>
          ))}
        </select>
      </Field>
      {adapter.fields.map((f) => (
        <Field key={f.key} label={f.label}>
          <Input
            type={f.secret ? 'password' : 'text'}
            value={remote[f.key] ?? ''}
            onChange={(v) => edit({ [f.key]: v })}
          />
        </Field>
      ))}
    </div>
    <div className="flex gap-2">
      <Button disabled={busy} onClick={() => browse(remote, [])}>
        Connect
      </Button>
      <Button
        disabled={busy || !trail.length}
        onClick={() => browse(trail.at(-1), trail.slice(0, -1))}
      >
        Up
      </Button>
    </div>
    {listing && (
      <Folders
        names={listing.map((x) => x.name)}
        open={(name) => browse(listing.find((x) => x.name === name).remote, [...trail, remote])}
      />
    )}
    {!adapter.writable && (
      <Note>
        {adapter.name} {writable ? 'cannot hold the cache' : 'libraries are read-only here'}.
      </Note>
    )}
    <Button
      disabled={!ready || busy || (writable && !adapter.writable)}
      onClick={() => onAdd({ id: uid(), remote, enabled: true })}
    >
      Use this folder
    </Button>
  </>
);

export const HostFolder = ({
  local,
  setLocal,
  setReady,
  busy,
  folder,
  listing,
  ready,
  drives,
  onAdd,
}) => (
  <>
    <div className="flex gap-2">
      <Input
        aria-label="Folder path"
        value={local}
        onChange={(v) => {
          setLocal(v);
          setReady(false);
        }}
      />
      <Button disabled={busy} onClick={() => folder()}>
        Open
      </Button>
      <Button
        disabled={busy || local === '/'}
        onClick={() => {
          const p = parent(local);
          folder(['/run', '/var'].includes(p) ? '/' : p || '/');
        }}
      >
        Up
      </Button>
    </div>
    {listing?.drives?.length > 0 && (
      <div className="flex flex-wrap gap-1">
        {listing.drives.map((p) => (
          <Button key={p} disabled={busy} onClick={() => folder(p)}>
            {p}
          </Button>
        ))}
      </div>
    )}
    {listing?.entries && (
      <>
        <Folders
          names={listing.entries.map((x) => x.name)}
          open={(name) => folder(listing.entries.find((x) => x.name === name).path)}
        />
        <Note>
          {bytes(listing.free)} free · {listing.writable ? 'writable' : 'read-only'} · drive{' '}
          {listing.mount}
        </Note>
      </>
    )}
    <Button
      disabled={!ready || busy}
      onClick={() =>
        onAdd({
          id: uid(),
          remote: { protocol: drives.protocol, folder: local, mount: listing.mount },
          enabled: true,
        })
      }
    >
      Use this folder
    </Button>
  </>
);
