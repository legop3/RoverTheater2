// One theater as the screen draws it (server/theater/screen/slate.mjs), from the
// view both share (server/theater/view.mjs): an MRR card titled with the
// theater's name. The sizes are the screen's, in units of --u.
import React from 'react';
import CardFrame from '@mrr/components/CardFrame/index.jsx';
import { STAGE_COLORS, STAGE_NAMES, viewFill, viewLine } from '../../server/theater/view.mjs';

// A color mixed toward black, for finished stages (as on the screen).
const shade = (hex) =>
  '#' +
  hex
    .slice(1)
    .match(/../g)
    .map((c) =>
      Math.round(parseInt(c, 16) * 0.38)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('');
const stageStyle = (s) => {
  const color = STAGE_COLORS[s.state === 'failed' ? 'failed' : s.key];
  if (s.state === 'now' || s.state === 'failed') return { background: color, color: '#000' };
  if (s.state === 'done') return { background: shade(color), color: '#fff' };
  return {};
};

export function TheaterBlock({ view: v, position }) {
  const line = viewLine(v, position),
    fill = viewFill(v, position);
  return (
    <CardFrame title={v.name} className="tb" headerClassName="tb-head" bodyClassName="tb-body">
      <div className={'tb-title' + (v.title ? '' : ' tb-dim')}>{v.title || 'Nothing playing'}</div>
      {line && <div className={'tb-line' + (v.problem ? ' tb-problem' : '')}>{line}</div>}
      {v.sync && <div className="tb-sync">{v.sync}</div>}
      {fill !== null && (
        <div className="tb-bar">
          <i style={{ width: Math.round(fill * 1000) / 10 + '%', background: v.color }} />
        </div>
      )}
      {v.stages && (
        <div className="tb-stages">
          {v.stages.map((s) => (
            <span
              key={s.key}
              className={'tb-stage tb-' + (s.state || 'todo')}
              style={stageStyle(s)}
            >
              {STAGE_NAMES[s.key] + (s.percent === null ? '' : ' ' + s.percent + '%')}
            </span>
          ))}
        </div>
      )}
      {v.next && (
        <div className="tb-next">
          Next: {v.next}
          {v.more ? ' (+' + v.more + ')' : ''}
        </div>
      )}
    </CardFrame>
  );
}
