import RunBoard from './RunBoard.jsx';
import React,{useEffect,useRef,useState} from 'react';
import {startVisiblePolling} from '../lib/visible-polling.mjs';
import {sites} from '../lib/sites.mjs';

const empty={scopes:[],workflows:[],runs:[]};
const operationKey=(path,body)=>{
 if(path==='create')return JSON.stringify([path,body.scopeId,body.project,body.workflow]);
 if(path==='status')return JSON.stringify([path,body.workflowId,body.status]);
 if(path==='start')return JSON.stringify([path,body.workflowId]);
 if(path==='update')return JSON.stringify([path,body.workflowId,body.runId,body.action,body.stepIndex,body.note]);
 return JSON.stringify([path,body]);
};
async function request(path,body){
 const r=await fetch('/api/own/'+path,{cache:'no-store',method:body===undefined?'GET':'POST',headers:body===undefined?{}:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
 const data=await r.json();if(!r.ok)throw Object.assign(Error(data.error||'Unable to load your workflow authority.'),{status:r.status});return data;
}

export default function OwnedWorkflows({identity}){
 const [project,setProject]=useState('workflow'),[projectInput,setProjectInput]=useState('workflow'),[data,setData]=useState(empty),[loaded,setLoaded]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[editing,setEditing]=useState(false),[notes,setNotes]=useState({});
 const generation=useRef(0),refresh=useRef(async()=>{}),pending=useRef(new Map()),retry=useRef(null),previousIdentity=useRef(identity),writeBusy=useRef(false);
 useEffect(()=>{
  const gen=++generation.current;let sequence=0;
  const identityChanged=previousIdentity.current!==identity;previousIdentity.current=identity;
  if(identityChanged){setData(empty);setLoaded(false);setEditing(false);setNotes({});pending.current.clear();}
  setError('');setNotice('');retry.current=null;
  const load=async()=>{
   const seq=++sequence;
   try{const next=await request('workspace?project='+encodeURIComponent(project));if(generation.current===gen&&seq===sequence){setData(next);setLoaded(true);setError('');retry.current=null;}}
   catch(e){if(generation.current===gen&&seq===sequence){setLoaded(true);if([401,403].includes(e.status)){setData(empty);setEditing(false);}setError(e.message);retry.current=()=>load().catch(()=>{});}throw e;}
  };
  refresh.current=load;
  const stop=startVisiblePolling(load,{intervalMs:30000,onError:()=>{}});
  return()=>{generation.current++;stop();};
 },[identity,project]);
 async function act(path,body,onSuccess){
  if(writeBusy.current)return;
  writeBusy.current=true;setBusy(true);setError('');setNotice('');retry.current=null;const gen=generation.current;
  const key=operationKey(path,body);let operationId=pending.current.get(key);if(!operationId){operationId=crypto.randomUUID();pending.current.set(key,operationId);}
  try{
   let result;
   try{result=await request(path,{...body,operationId});}
   catch(e){
    if(generation.current===gen){
     if(e.status===409){await refresh.current().catch(()=>{});if(generation.current===gen){setError('This workflow changed elsewhere. The latest revision is loaded; retry the action.');retry.current=()=>refresh.current().catch(()=>{});}}
     else{setError(e.message);if(e.status===503)retry.current=()=>act(path,body,onSuccess);else if([401,403].includes(e.status)){setData(empty);setEditing(false);pending.current.delete(key);}}
    }
    return;
   }
   pending.current.delete(key);
   if(generation.current!==gen)return;
   try{await refresh.current();}catch(e){if(generation.current===gen){setError(e.message);retry.current=()=>refresh.current().catch(()=>{});}return;}
   if(generation.current!==gen)return;
   setNotice(result.notice||'Saved. Your current Roles authority was checked.');onSuccess?.();
  }finally{writeBusy.current=false;setBusy(false);}
 }
 const scopes=data.scopes||[];
 return <section className="owned-workspace" aria-label="My scoped workflows">
  <form className="filters" onSubmit={e=>{e.preventDefault();if(projectInput!==project)setProject(projectInput);else refresh.current().catch(()=>{});}}>
   <label>Project<input aria-label="Workflow project" list="workflow-projects" required pattern="[a-z][a-z0-9-]{0,47}" value={projectInput} onChange={e=>setProjectInput(e.target.value)} disabled={busy}/></label>
   <datalist id="workflow-projects">{[...new Set(['workflow',...sites])].map(s=><option key={s} value={s}/>)}</datalist>
   <button disabled={busy} type="submit">Check my roles</button>
  </form>
  <p className="help">Build workflows using your current role in the selected project. Only you can view or change these workflows and their run history. Source apps keep their own permissions and approvals.</p>
  {error&&<p role="alert">{error}{retry.current&&<button type="button" onClick={()=>retry.current?.()}>Retry</button>}</p>}{notice&&<p role="status">{notice}</p>}
  {!loaded?<p role="status">Checking your roles…</p>:data.reason==='policy-pending'?<div className="control-note"><h2>Personal workflows await activation</h2><p>The Roles policy for building workflows under your own role needs controller approval. Your existing project access is unchanged.</p><a href="https://roles.bittrees.org/authority">Open Roles authority</a></div>:data.reason==='source-unavailable'?<div className="control-note" role="status"><h2>Role verification is temporarily unavailable</h2><p>Your project's current permissions could not be checked. Check your roles again before building or running a workflow.</p></div>:scopes.length===0&&!error?<div className="empty"><h2>No verified role for building workflows</h2><p>Roles did not confirm a workflow-building scope for this project. App-local roles may still need to be connected. Your existing app access is unchanged.</p><a href="https://roles.bittrees.org/role-inventory">View Roles</a></div>:null}
  {scopes.length>0&&<>
   <button className="primary" disabled={busy} onClick={()=>setEditing(!editing)}>{editing?'Close builder':'Build a workflow'}</button>
   {editing&&<OwnedBuilder scopes={scopes} busy={busy} submit={body=>act('create',body,()=>setEditing(false))}/>}
   <div className="run-list">{data.workflows.map(w=><article className="run-card" key={w.id}>
    <div className="run-heading"><div><h2>{w.name}</h2><p>{w.site} · {w.roles.join(', ')} · {w.kind==='automated'?'Automated':'Human managed'}</p></div><span className={'badge '+w.status}>{w.status==='paused'?'Paused':'Active'}</span></div>
    <p>{w.description}</p><ol className="steps">{w.steps.map((s,i)=><li key={i}><span className="step-number">{i+1}</span><div><h3>{s.title}</h3><p>{s.description}</p><small>{s.role}</small></div></li>)}</ol>
    <div className="run-actions">
     <button className="primary" disabled={busy||w.status!=='active'} onClick={()=>act('start',{workflowId:w.id})}>{w.kind==='automated'?'Run availability check':'Start workflow'}</button>
     <button disabled={busy} onClick={()=>act('status',{workflowId:w.id,revision:w.revision,status:w.status==='paused'?'active':'paused'})}>{w.status==='paused'?'Resume in hub':'Pause in hub'}</button>
     <details><summary>Remove workflow</summary><p>Remove this definition and cancel its pending runs. Saved evidence is retained.</p><button className="danger" disabled={busy} onClick={()=>act('status',{workflowId:w.id,revision:w.revision,status:'removed'})}>Confirm removal</button></details>
    </div>
   </article>)}</div>
   <h2>My work activity</h2>{!data.runs.length&&<p>No runs yet. Start one of your workflows to follow its progress.</p>}
   <RunBoard runs={data.runs} workflows={data.workflows} renderRun={r=>{
    const next=r.steps.findIndex(s=>s.status!=='completed'),w=data.workflows.find(w=>w.id===r.workflowId),body={workflowId:r.workflowId,runId:r.id,revision:r.revision};
    return <article className="run-card" key={r.id}><div className="run-heading"><h3>{r.name}</h3><span className={'badge '+r.status}>{r.status==='paused'?'Paused':r.status}</span></div>
     <ol className="steps">{r.steps.map((s,i)=><li key={i}><span className="step-number">{i+1}</span><div><h4>{s.title}</h4><p>{s.note||s.description}</p><small>{s.status}</small>
      {r.kind==='human'&&r.status==='running'&&i===next&&w?.status==='active'&&<div className="complete-step"><label>Completion evidence<input aria-label={'Evidence for '+s.title} maxLength={2000} value={notes[r.id]||''} onChange={e=>setNotes({...notes,[r.id]:e.target.value})}/></label><button disabled={busy||(notes[r.id]||'').trim().length<3} onClick={()=>act('update',{...body,action:'complete',stepIndex:i,note:notes[r.id]},()=>setNotes(current=>({...current,[r.id]:''})))}>Complete step</button></div>}
     </div></li>)}</ol>
     {['running','paused'].includes(r.status)&&<div className="run-actions">{r.kind==='human'&&<button disabled={busy||w?.status!=='active'} onClick={()=>act('update',{...body,action:r.status==='running'?'pause':'resume'})}>{r.status==='running'?'Pause run':'Resume run'}</button>}<button disabled={busy} onClick={()=>act('update',{...body,action:'cancel'})}>Cancel run</button></div>}
    </article>;
   }}/>
  </>}
 </section>;
}

function OwnedBuilder({scopes,busy,submit}){
 const [scopeId,setScopeId]=useState(scopes[0]?.id||''),[name,setName]=useState(''),[description,setDescription]=useState(''),[kind,setKind]=useState('human'),[steps,setSteps]=useState([{title:'',description:''}]);
 useEffect(()=>{if(!scopes.some(scope=>scope.id===scopeId))setScopeId(scopes[0]?.id||'');},[scopes,scopeId]);
 const scope=scopes.find(s=>s.id===scopeId),label=scope?.name.trim().slice(0,60)||'';
 const scopeLabel=s=>{
  const peers=scopes.filter(other=>other.name===s.name);
  if(peers.length===1)return s.name;
  const short=s.id.slice(6,18),collision=peers.some(other=>other.id!==s.id&&other.id.slice(6,18)===short);
  return s.name+' · '+(collision?s.id.slice(6):short);
 };
 const change=(i,key,value)=>setSteps(steps.map((s,j)=>i===j?{...s,[key]:value}:s));
 return <form className="run-card owned-builder" aria-label="Build my workflow" onSubmit={e=>{e.preventDefault();if(scope)submit({scopeId,project:scope.project,workflow:{name,description,site:scope.project,roles:[label],control:'hub',kind,...(kind==='automated'?{adapter:'roles-health'}:{}),steps:steps.map(s=>({...s,role:label,mode:kind}))}});}}>
  <label>Use my role<select aria-label="Use my role" value={scopeId} disabled={busy} onChange={e=>setScopeId(e.target.value)}>{scopes.map(s=><option key={s.id} value={s.id}>{scopeLabel(s)}</option>)}</select></label>
  {!scope&&<p role="alert">This role is no longer available. Check your current roles again.</p>}
  <label>Workflow name<input required minLength={3} maxLength={120} value={name} onChange={e=>setName(e.target.value)} disabled={busy}/></label>
  <label>What does it do?<textarea required minLength={10} maxLength={1200} value={description} onChange={e=>setDescription(e.target.value)} disabled={busy}/></label>
  <label>Execution<select value={kind} disabled={busy} onChange={e=>{const k=e.target.value;setKind(k);setSteps(k==='automated'?[{title:'Check Roles availability',description:'Record the result of the public Roles availability check.'}]:[{title:'',description:''}]);}}><option value="human">Human managed</option><option value="automated">Automated Roles availability check</option></select></label>
  <p className="help">Every step stays under {label||'your selected role'}. Automated execution currently supports the fixed public availability check. This does not connect a local AI or authorize source-app changes.</p>
  {steps.map((s,i)=><fieldset key={i}><legend>Step {i+1}</legend><label>Step name<input aria-label={'Step '+(i+1)+' name'} required minLength={2} maxLength={120} value={s.title} onChange={e=>change(i,'title',e.target.value)} disabled={busy||kind==='automated'}/></label><label>Instructions<textarea aria-label={'Instructions for step '+(i+1)} required minLength={2} maxLength={600} value={s.description} onChange={e=>change(i,'description',e.target.value)} disabled={busy||kind==='automated'}/></label>{steps.length>1&&<button type="button" disabled={busy} onClick={()=>setSteps(steps.filter((_,j)=>i!==j))}>Remove step</button>}</fieldset>)}
  {kind==='human'&&steps.length<30&&<button type="button" disabled={busy} onClick={()=>setSteps([...steps,{title:'',description:''}])}>Add step</button>}
  <div className="modal-actions"><button className="primary" disabled={busy||!scope} type="submit">Save my workflow</button></div>
 </form>;
}
