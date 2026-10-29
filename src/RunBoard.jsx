import "./work-board.css";
import React, {useState} from 'react';
import {workLanes, runPosition} from '../lib/work-board.mjs';

export default function RunBoard({runs, renderRun, workflows = []}) {
  const [view, setView] = useState('board'), [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(() => new URLSearchParams(globalThis.location?.search || '').get('run'));
  const now = Date.now();
  const visible = runs.filter(r => {
    const w = workflows.find(w => w.id === r.workflowId);
    return [r.name, r.id, r.workflowId, ...(w?.roles || []), ...(r.steps || []).map(s => s.role)]
      .join(' ').toLowerCase().includes(query.trim().toLowerCase());
  });
  const positioned = visible.map(run => ({run, ...runPosition(run, now)}));
  return <section aria-label="Work activity board" className="work-activity">
    <div className="work-board-tools">
      <label>Find work<input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Workflow, role or run ID"/></label>
      <div role="group" aria-label="Activity view">
        <button aria-pressed={view === 'board'} onClick={() => setView('board')}>Board</button>
        <button aria-pressed={view === 'list'} onClick={() => setView('list')}>List</button>
      </div>
    </div>
    <p className="help">Lanes follow recorded workflow and device state. Open a card for evidence and permitted actions. A device lease records assignment, not proof of completion.</p>
    {view === 'list' ? <div className="run-list">{visible.map(renderRun)}</div> :
      <div className="work-board" tabIndex={0} role="region" aria-label="Workflow lanes">
        {workLanes.map(([id, label]) => {
          const cards = positioned.filter(p => p.lane === id);
          return <section className={'work-lane work-lane-' + id} key={id} aria-label={label}>
            <h2>{label}<span>{cards.length}</span></h2>
            {!cards.length && <p className="work-lane-empty">No work here</p>}
            {cards.map(({run, reason, index}) => <article className="work-summary" key={run.id}>
              <h3>{run.name}</h3><p>{reason}</p>
              {index !== undefined && <p><strong>{run.steps[index].title}</strong><br/>{run.steps[index].role}</p>}
              <p>{run.steps.filter(s => s.status === 'completed').length} of {run.steps.length} steps completed</p>
              <small>Run {run.id}</small>
              <details open={expanded === run.id} onToggle={e => {if(e.currentTarget.open) setExpanded(run.id);else setExpanded(current => current === run.id ? null : current);}}><summary>Evidence &amp; actions</summary>{renderRun(run)}</details>
            </article>)}
          </section>;
        })}
      </div>}
    {view === 'board' && positioned.some(p => p.lane === 'archived') && <details>
      <summary>Cancelled runs ({positioned.filter(p => p.lane === 'archived').length})</summary>
      {positioned.filter(p => p.lane === 'archived').map(p => renderRun(p.run))}
    </details>}
    {!visible.length && <p>No runs match this view.</p>}
  </section>;
}
