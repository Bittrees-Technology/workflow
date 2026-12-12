import "./work-board.css";
import React, {useEffect, useState} from 'react';
import {workLanes, runPosition} from '../lib/work-board.mjs';

function readUrlState() {
  const params=new URLSearchParams(globalThis.location?.search || '');
  const requestedView=params.get('view');
  return {
    workflow:params.get('workflow') || '',
    run:params.get('run') || null,
    view:requestedView==='list'?'list':'board',
    query:params.get('q') || ''
  };
}

function replaceUrlState(state) {
  if(!globalThis.location||!globalThis.history?.replaceState)return;
  const url=new URL(globalThis.location.href);
  const params=url.searchParams;
  for(const [key,value] of [['workflow',state.workflow],['run',state.run],['view',state.view==='board'?'':state.view],['q',state.query]]){
    if(value)params.set(key,value);else params.delete(key);
  }
  globalThis.history.replaceState(null,'',url.pathname+(params.toString()?'?'+params.toString():'')+url.hash);
}

export default function RunBoard({runs, renderRun, workflows = [], onWorkflowSelect}) {
  const initial=readUrlState();
  const [view, setView] = useState(initial.view), [query, setQuery] = useState(initial.query);
  const [workflowFilter,setWorkflowFilter]=useState(initial.workflow);
  const [expanded, setExpanded] = useState(initial.run);
  useEffect(()=>{
    const applyUrlState=()=>{
      const state=readUrlState();
      setView(state.view);setQuery(state.query);setWorkflowFilter(state.workflow);setExpanded(state.run);
    };
    globalThis.addEventListener?.('popstate',applyUrlState);
    return ()=>globalThis.removeEventListener?.('popstate',applyUrlState);
  },[]);
  const changeView=next=>{setView(next);replaceUrlState({workflow:workflowFilter,run:expanded,view:next,query});};
  const changeQuery=next=>{setQuery(next);replaceUrlState({workflow:workflowFilter,run:expanded,view,query:next});};
  const changeExpanded=next=>{setExpanded(next);replaceUrlState({workflow:workflowFilter,run:next,view,query});};
  const now = Date.now();
  const visible = runs.filter(r => {
    if(workflowFilter&&r.workflowId!==workflowFilter)return false;
    const w = workflows.find(w => w.id === r.workflowId);
    return [r.name, r.id, r.workflowId, ...(w?.roles || []), ...(r.steps || []).map(s => s.role)]
      .join(' ').toLowerCase().includes(query.trim().toLowerCase());
  });
  const positioned = visible.map(run => ({run, ...runPosition(run, now)}));
  return <section aria-label="Work activity board" className="work-activity">
    <div className="work-board-tools">
      <label>Find work<input type="search" value={query} onChange={e => changeQuery(e.target.value)} placeholder="Workflow, role or run ID"/></label>
      <div role="group" aria-label="Activity view">
        <button aria-pressed={view === 'board'} onClick={() => changeView('board')}>Board</button>
        <button aria-pressed={view === 'list'} onClick={() => changeView('list')}>List</button>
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
              <div className="work-summary-links">
                {onWorkflowSelect&&<button className="text-button" onClick={()=>onWorkflowSelect(run.workflowId)}>Open workflow</button>}
                {run.sourceUrl&&<a href={run.sourceUrl} target="_blank" rel="noreferrer">Open source task</a>}
              </div>
              <details open={expanded === run.id} onToggle={e => {if(e.currentTarget.open) changeExpanded(run.id);else if(expanded===run.id) changeExpanded(null);}}><summary>Evidence &amp; actions</summary>{renderRun(run)}</details>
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
