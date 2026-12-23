// Activity: every long-running piece of work, in one list style: library
// operations and upload reviews; uploads arriving; cache transfers.
import React, { useState } from 'react';
import { Button, Card, Bar, Note, Warn, Fail, post, usePoll, bytes, mbps, ago } from '../ui.jsx';

const KINDS = { library: 'Library', review: 'Upload review' };
const VERBS = { retry: 'Retry', restore: 'Restore', cancel: 'Cancel' };
const STATES = {
  queued: 'Waiting',
  running: 'Running',
  failed: 'Failed',
  done: 'Done',
  cancelled: 'Cancelled',
};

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

function Jobs({ data, error, reload, offset, setOffset }) {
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
  const open = (j) => ['queued', 'running', 'failed'].includes(j.state);
  return (
    <Card title="Work" meta={items.filter(open).length + ' unfinished'}>
      <Fail>{failure || error}</Fail>
      <List>
        {items.map((job) => (
          <Row
            key={job.id}
            title={job.title}
            state={job.running ? 'Running' : STATES[job.state]}
            bad={job.state === 'failed'}
            detail={
              (KINDS[job.kind] || job.kind) +
              (job.detail ? ' · ' + job.detail : '') +
              ' · ' +
              ago(job.updated)
            }
            done={open(job) ? job.bytes : null}
            total={job.size}
            error={
              job.error &&
              job.error +
                (job.retryAt ? ' · retrying at ' + new Date(job.retryAt).toLocaleTimeString() : '')
            }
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
      <div className="flex gap-2 mt-2">
        {offset > 0 && <Button onClick={() => setOffset(Math.max(0, offset - 50))}>Newer</Button>}
        {data?.more && <Button onClick={() => setOffset(offset + 50)}>Older</Button>}
      </div>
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
    recent = s.recentTransfers || [],
    failure = s.storageFailure;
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
      {failure && <Warn>{failure.message + ' (' + ago(failure.at) + ')'}</Warn>}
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
                  ' s'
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
  const [offset, setOffset] = useState(0);
  const [data, error, reload] = usePoll('activity?offset=' + offset, 3000);
  return (
    <>
      <Jobs data={data} error={error} reload={reload} offset={offset} setOffset={setOffset} />
      <Uploads uploads={data?.uploads} />
      {s && <Transfers s={s} />}
    </>
  );
}
