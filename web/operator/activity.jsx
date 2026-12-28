// Activity: copies and deleted items, uploads arriving and cache transfers.
import React, { useState } from 'react';
import { Button, Card, Bar, Note, Warn, Fail, post, usePoll, bytes, mbps, ago } from '../ui.jsx';

const VERBS = { retry: 'Retry', restore: 'Restore', cancel: 'Cancel' };
const STATES = { running: 'Running', failed: 'Failed', done: 'Done', cancelled: 'Cancelled' };

// One piece of work: title and state, a detail line, progress, error, actions.
function Row({ title, state, bad, detail, done, total, error, children }) {
  return (
    <li className="py-2 text-sm break-words">
      <div className="flex justify-between gap-2">
        <strong className="break-all">{title}</strong>
        <span className={bad ? 'text-amber-300' : 'text-slate-300'}>{state}</span>
      </div>
      {detail && <div className="text-xs text-slate-400">{detail}</div>}
      {total > 0 && done != null && (
        <div className="mt-1">
          <Bar value={done} max={total} label={title} />
          <span className="text-xs text-slate-400">
            {bytes(done)} / {bytes(total)}
          </span>
        </div>
      )}
      <Warn>{error}</Warn>
      {children}
    </li>
  );
}
const List = ({ children }) => <ul className="divide-y divide-neutral-700">{children}</ul>;

function Work({ data, error, reload }) {
  const [busy, setBusy] = useState(false),
    [failure, setFailure] = useState('');
  async function act(job, action) {
    setBusy(true);
    setFailure('');
    try {
      await post('activity', { id: job.id, action });
    } catch (e) {
      setFailure(e.message);
    } finally {
      setBusy(false);
      reload();
    }
  }
  const items = data?.items || [];
  return (
    <Card title="Copies and deleted items">
      <Fail>{failure || error}</Fail>
      <List>
        {items.map((job) => (
          <Row
            key={job.id}
            title={job.title}
            state={STATES[job.state]}
            bad={job.state === 'failed'}
            detail={(job.detail ? job.detail + ' · ' : '') + ago(job.updated)}
            done={job.state === 'running' ? job.bytes : null}
            total={job.size}
            error={job.error}
          >
            {!!job.actions.length && (
              <div className="flex gap-1 mt-1">
                {job.actions.map((action) => (
                  <Button key={action} disabled={busy} onClick={() => act(job, action)}>
                    {VERBS[action] || action}
                  </Button>
                ))}
              </div>
            )}
          </Row>
        ))}
      </List>
      {!items.length && <Note>Nothing yet.</Note>}
    </Card>
  );
}

function Uploads({ uploads = [] }) {
  if (!uploads.length) return null;
  return (
    <Card title="Uploads arriving" meta={uploads.length + ' files'}>
      <List>
        {uploads.map((u) => (
          <Row key={u.id} title={u.name} state="Receiving" done={u.received} total={u.size} />
        ))}
      </List>
    </Card>
  );
}

function Transfers({ s }) {
  const jobs = s.storageJobs || [],
    recent = s.recentTransfers || [];
  return (
    <Card title="Cache transfers" meta={jobs.length + ' active'}>
      <List>
        {jobs.map((j) => (
          <Row
            key={j.id}
            title={j.name}
            state={j.state}
            detail={[j.kind, j.stage].filter(Boolean).join(' · ')}
            done={j.bytes}
            total={j.total}
          />
        ))}
      </List>
      {!jobs.length && <Note>No transfers running.</Note>}
      {recent.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-sm text-slate-400">
            Recent ({recent.length})
          </summary>
          <List>
            {recent.map((j) => (
              <Row
                key={j.id}
                title={j.name || 'Media'}
                state={j.outcome}
                bad={!!j.error}
                detail={
                  j.kind +
                  ' · ' +
                  bytes(j.bytes) +
                  (j.kbps != null ? ' · ' + mbps(j.kbps) : '') +
                  ' · ' +
                  (j.elapsedMs / 1000).toFixed(1) +
                  ' s' +
                  (j.stopped ? ' · ' + j.stopped : '')
                }
                error={j.error}
              />
            ))}
          </List>
        </details>
      )}
    </Card>
  );
}

export function ActivityPage({ s }) {
  const [data, error, reload] = usePoll('activity', 3000);
  return (
    <>
      <Work data={data} error={error} reload={reload} />
      <Uploads uploads={data?.uploads} />
      {s && <Transfers s={s} />}
    </>
  );
}
