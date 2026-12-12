import RunBoard from './RunBoard.jsx';
import React,{useEffect,useRef,useState} from 'react';
import {startVisiblePolling} from '../lib/visible-polling.mjs';
import {keccak256,stringToHex} from 'viem/utils';
import {sites} from '../lib/sites.mjs';

const empty={scopes:[],workflows:[],runs:[]};
const operationKey=(path,body)=>{
 if(path==='create')return JSON.stringify([path,body.scopeId,body.project,body.workflow]);
 if(path==='status')return JSON.stringify([path,body.workflowId,body.revision,body.status]);
 if(path==='start')return JSON.stringify([path,body.workflowId]);
 if(path==='update')return JSON.stringify([path,body.workflowId,body.runId,body.revision,body.action,body.stepIndex,body.note]);
 return JSON.stringify([path,body]);
};
async function request(path,body){
 const r=await fetch('/api/own/'+path,{cache:'no-store',method:body===undefined?'GET':'POST',headers:body===undefined?{}:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
 const data=await r.json().catch(()=>{if(r.ok)throw Error('The workflow response was incomplete.');return {};});if(!r.ok)throw Object.assign(Error(data.error||'Unable to load your workflow authority.'),{status:r.status});return data;
}

const projectPattern=/^[a-z][a-z0-9-]{0,47}$/;
const messages={
 'policy-pending':['Personal workflows await activation','The controller must approve the personal workflow policy. Your existing project access is unchanged.'],
 'scope-denied':['No verified role for building workflows','Your current project roles do not include a personal workflow scope. Check your assignments in Roles.'],
 'not-enrolled':['Personal workflows are not enrolled','Roles has no personal workflow enrollment for this selection. Check enrollment with the project administrator.'],
 'current-role':['Current role verified','You can build under the roles listed below. Each action requires a fresh Roles decision.'],
 'source-unavailable':['Role verification is temporarily unavailable','The source could not verify your project permissions. Check your roles again before building or running a workflow.']
};
function lastProject(key){
 try{const saved=localStorage.getItem(key);if(saved&&projectPattern.test(saved))return saved;}catch{/* Storage is optional. */}
 return 'workflow';
}

export default function OwnedWorkflows({identity,projects=[]}){
 const storageKey='workflow.lastProject.'+keccak256(stringToHex(identity));
 const [project,setProject]=useState(()=>lastProject(storageKey)),[manual,setManual]=useState(false),[projectInput,setProjectInput]=useState('');
 const [available,setAvailable]=useState([]),[finding,setFinding]=useState(false),[discovery,setDiscovery]=useState('');
 const [data,setData]=useState(empty),[loaded,setLoaded]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[editing,setEditing]=useState(false),[notes,setNotes]=useState({});
 const [loadError,setLoadError]=useState('');
 const generation=useRef(0),refresh=useRef(async()=>{}),pending=useRef(new Map()),writeBusy=useRef(false);
 function markAvailable(site,allowed){
  setAvailable(list=>allowed?[...new Set([...list,site])].sort():list.filter(x=>x!==site));
 }
 function choose(site){
  if(site===project){setManual(false);void refresh.current().catch(()=>{});return;}
  if(editing&&!window.confirm('Discard this draft and switch to '+site+'?'))return;
  setProject(site);setManual(false);setData(empty);setLoaded(false);setEditing(false);setNotes({});setDiscovery('');
 }
 async function discover(){
  // Roles signs one decision per project. Check on request only, with bounded concurrency.
  const gen=generation.current;
  const candidates=[...new Set(['workflow',...sites,...projects])].filter(s=>s!==project&&projectPattern.test(s)).slice(0,30);
  setFinding(true);setDiscovery('');
  let failed=0,found=0;
  async function check(){
   while(candidates.length&&gen===generation.current){
    const site=candidates.shift();
    try{
     const d=await request('workspace?project='+encodeURIComponent(site)+'&scopesOnly=1');
     if(gen!==generation.current)return;
     const allowed=d.projects?.includes(site)===true;
     if(allowed)found++;
     if(d.reason==='source-unavailable')failed++;
     markAvailable(site,allowed);
    }catch(e){
     failed++;markAvailable(site,false);
     if(!e.status||[401,403,429,503].includes(e.status))candidates.length=0;
    }
   }
  }
  await Promise.all([check(),check()]);
  if(gen!==generation.current)return;
  setFinding(false);
  setDiscovery(failed?'Some projects could not be checked. Enter a project manually to try it again.':found?'Choose a project to recheck your current role.':'No other scoped projects found. You can also enter a project manually.');
 }
 useEffect(()=>{
  const gen=++generation.current;let sequence=0;
  setError('');setLoadError('');setNotice('');
  try{localStorage.setItem(storageKey,project);}catch{/* Storage is optional. */}
  const load=async()=>{
   const seq=++sequence;
   try{
    const next=await request('workspace?project='+encodeURIComponent(project));
    if(generation.current!==gen||seq!==sequence)return;
    setData(next);setLoaded(true);setLoadError('');
    markAvailable(project,next.scopes.length>0);
    if(!next.scopes.length&&next.reason!=='source-unavailable')setEditing(false);
    return next;
   }catch(e){
    if(generation.current===gen&&seq===sequence){
     setLoaded(true);setData(empty);markAvailable(project,false);
     if([401,403].includes(e.status))setEditing(false);
     setLoadError(e.message);
    }
    throw e;
   }
  };
  refresh.current=load;
  const stop=startVisiblePolling(()=>{if(!writeBusy.current)return load();},{intervalMs:30000,onError:()=>{}});
  return()=>{generation.current++;stop();};
 },[storageKey,project]);
 async function act(path,body,onSuccess){
  if(writeBusy.current)return;
  writeBusy.current=true;setBusy(true);setError('');setNotice('');const gen=generation.current;
  const key=operationKey(path,body);let operationId=pending.current.get(key);if(!operationId){operationId=crypto.randomUUID();pending.current.set(key,operationId);}
  try{
   let result;
   try{result=await request(path,{...body,operationId});}
   catch(e){
    if(generation.current===gen){
     if(e.status===409){
      pending.current.delete(key);
      const current=await refresh.current().catch(()=>null);
      if(generation.current!==gen)return;
      const record=body.runId?current?.runs.find(r=>r.id===body.runId):current?.workflows.find(w=>w.id===body.workflowId);
      setError(record?'The '+(body.runId?'run':'workflow')+' changed. Current revision '+record.revision+' is '+record.status+'. Review it before trying again.':
       !current?'The change conflicted and the current revision could not be loaded. Check your roles again.':
       body.workflowId?'This item no longer has a visible revision. Check the refreshed list and your roles.':'The project or role changed. Review the refreshed roles and your draft before saving.');
     }else if(e.status===503){
      setError(path==='create'?'The service is temporarily unavailable. Your draft is still open. Use Save my workflow to retry.':e.message+' Retry the action when the service is available.');
     }else{
      setError(e.message);
      if([401,403].includes(e.status)){setData(empty);setEditing(false);markAvailable(project,false);pending.current.delete(key);}
     }
    }
    return;
   }
   if(generation.current!==gen)return;
   try{await refresh.current();}
   catch{
    if(generation.current===gen)setError('The service accepted the change, but the list could not refresh. Check your roles again before continuing.');
    return;
   }
   pending.current.delete(key);
   if(generation.current!==gen)return;
   setNotice(result.notice||'Saved. Your current Roles authority was checked.');onSuccess?.();
  }finally{writeBusy.current=false;setBusy(false);}
 }
 const scopes=data.scopes||[];
 const reason=loadError?'source-unavailable':data.reason||(scopes.length?'current-role':'scope-denied');
 const [heading,detail]=messages[reason]||messages['source-unavailable'];
 return <section className="owned-workspace" aria-label="My scoped workflows">
  <form className="filters" onSubmit={e=>{e.preventDefault();choose(manual?projectInput:project);}}>
   <label>Project<select aria-label="Workflow project" disabled={busy||finding} value={manual?'':project} onChange={e=>{
    if(!e.target.value){setManual(true);return;}
    setManual(false);choose(e.target.value);
   }}>
    {!available.includes(project)&&<option disabled value={project}>{project} ({loaded?'no verified scope':'checking'})</option>}
    {available.map(site=><option key={site} value={site}>{site}</option>)}
    <option value="">Enter another project…</option>
   </select></label>
   {manual&&<label>Project slug<input required pattern="[a-z][a-z0-9\-]{0,47}" maxLength={48} placeholder="e.g. crm" value={projectInput} onChange={e=>setProjectInput(e.target.value)} disabled={busy||finding}/></label>}
   <button disabled={busy||finding} type="submit">Check my roles</button>
   <button disabled={busy||finding} type="button" onClick={discover}>{finding?'Checking projects…':'Find my projects'}</button>
  </form>
  {discovery&&<p role="status">{discovery}</p>}
  <p className="help">Find projects where Roles confirms a personal workflow scope. Only you can view or change these workflows and their run history. Source apps keep their own permissions and approvals.</p>
  {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
  {!loaded?<p role="status">Checking your roles…</p>:<div className="control-note" role="status">
   <h2>{heading}</h2><p>{project} · {detail}</p>
   {loadError&&<p>{loadError}</p>}
   {reason==='current-role'?<p>{scopes.map(s=>s.name).join(', ')}</p>:<a href={reason==='policy-pending'?'https://roles.bittrees.org/authority':'https://roles.bittrees.org/role-inventory'}>View Roles</a>}
  </div>}
  {(scopes.length>0||editing)&&<button className="primary" disabled={busy} onClick={()=>setEditing(!editing)}>{editing?'Close builder':'Build a workflow'}</button>}
  {editing&&<OwnedBuilder scopes={scopes} busy={busy||!scopes.length} submit={body=>act('create',body,()=>setEditing(false))}/>}
  {scopes.length>0&&<>
   <div className="run-list">{data.workflows.map(w=><article className="run-card" key={w.id}>
    <div className="run-heading"><div><h2>{w.name}</h2><p>{w.site} · {w.roles.join(', ')} · {w.kind==='automated'?'Automated':'Human managed'}</p></div><span className={'badge '+w.status}>{w.status==='paused'?'Paused':'Active'}</span></div>
    <p>{w.description}</p><ol className="steps">{w.steps.map((s,i)=><li key={i}><span className="step-number">{i+1}</span><div><h3>{s.title}</h3><p>{s.description}</p><small>{s.role}</small></div></li>)}</ol>
    {w.status==='paused'&&<p>Resume this workflow in the hub before resuming a paused run.</p>}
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
     {r.status==='paused'&&w?.status==='paused'&&<p>Choose Resume in hub on the workflow first, then Resume run.</p>}
     {['running','paused'].includes(r.status)&&<div className="run-actions">{r.kind==='human'&&<button disabled={busy||w?.status!=='active'} onClick={()=>act('update',{...body,action:r.status==='running'?'pause':'resume'})}>{r.status==='running'?'Pause run':'Resume run'}</button>}<button disabled={busy} onClick={()=>act('update',{...body,action:'cancel'})}>Cancel run</button></div>}
    </article>;
   }}/>
  </>}
 </section>;
}

function OwnedBuilder({scopes,busy,submit}){
 const [scopeId,setScopeId]=useState(scopes[0]?.id||''),[name,setName]=useState(''),[description,setDescription]=useState(''),[kind,setKind]=useState('human'),[steps,setSteps]=useState([{title:'',description:''}]);

 const scope=scopes.find(s=>s.id===scopeId),label=scope?.name.trim().slice(0,60)||'';
 const scopeLabel=s=>{
  const peers=scopes.filter(other=>other.name===s.name);
  if(peers.length===1)return s.name;
  const short=s.id.slice(6,18),collision=peers.some(other=>other.id!==s.id&&other.id.slice(6,18)===short);
  return s.name+' · '+(collision?s.id.slice(6):short);
 };
 const change=(i,key,value)=>setSteps(steps.map((s,j)=>i===j?{...s,[key]:value}:s));
 return <form className="run-card owned-builder" aria-label="Build my workflow" onSubmit={e=>{e.preventDefault();if(scope)submit({scopeId,project:scope.project,workflow:{name,description,site:scope.project,roles:[label],control:'hub',kind,...(kind==='automated'?{adapter:'roles-health'}:{}),steps:steps.map(s=>({...s,role:label,mode:kind}))}});}}>
  <label>Use my role<select aria-label="Use my role" value={scopeId} disabled={busy} onChange={e=>setScopeId(e.target.value)}>{!scope&&<option disabled value={scopeId}>Choose a verified role</option>}{scopes.map(s=><option key={s.id} value={s.id}>{scopeLabel(s)}</option>)}</select></label>
  {!scope&&<p role="alert">Check your roles again to verify this draft’s role before saving.</p>}
  <label>Workflow name<input required minLength={3} maxLength={120} value={name} onChange={e=>setName(e.target.value)} disabled={busy}/></label>
  <label>What does it do?<textarea required minLength={10} maxLength={1200} value={description} onChange={e=>setDescription(e.target.value)} disabled={busy}/></label>
  <label>Execution<select value={kind} disabled={busy} onChange={e=>{const k=e.target.value;setKind(k);setSteps(k==='automated'?[{title:'Check Roles availability',description:'Record the result of the public Roles availability check.'}]:[{title:'',description:''}]);}}><option value="human">Human managed</option><option value="automated">Automated Roles availability check</option></select></label>
  <p className="help">Every step stays under {label||'your selected role'}. Automated execution currently supports the fixed public availability check. This does not connect a local AI or authorize source-app changes.</p>
  {steps.map((s,i)=><fieldset key={i}><legend>Step {i+1}</legend><label>Step name<input aria-label={'Step '+(i+1)+' name'} required minLength={2} maxLength={120} value={s.title} onChange={e=>change(i,'title',e.target.value)} disabled={busy||kind==='automated'}/></label><label>Instructions<textarea aria-label={'Instructions for step '+(i+1)} required minLength={2} maxLength={600} value={s.description} onChange={e=>change(i,'description',e.target.value)} disabled={busy||kind==='automated'}/></label>{steps.length>1&&<button type="button" disabled={busy} onClick={()=>setSteps(steps.filter((_,j)=>i!==j))}>Remove step</button>}</fieldset>)}
  {kind==='human'&&steps.length<30&&<button type="button" disabled={busy} onClick={()=>setSteps([...steps,{title:'',description:''}])}>Add step</button>}
  <div className="modal-actions"><button className="primary" disabled={busy||!scope} type="submit">Save my workflow</button></div>
 </form>;
}
