import React,{useEffect,useRef,useState} from 'react';
import {deviceFields} from '../lib/device-grant.mjs';
import {activeDevice,approveDevice} from './device-approval.mjs';

export default function DeviceConnection({api,identity,workflow,onSelect,onBusyChange}){
 const [enabled,setEnabled]=useState(null),[devices,setDevices]=useState([]),[selected,setSelected]=useState('');
 const [fields,setFields]=useState({label:'My Mac',principal:'',tenant:'',workspace:''});
 const [duration,setDuration]=useState('900'),[reviewed,setReviewed]=useState(false);
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const working=useRef(false),mounted=useRef(false);
 const validation=deviceFields.safeParse(fields);
 const issues=validation.success?{}:validation.error.flatten().fieldErrors;
 function select(id){setSelected(id);onSelect(id);}
 useEffect(()=>{
  mounted.current=true;
  let cancelled=false;
  select('');
  api('devices').then(result=>{
   if(cancelled)return;
   setDevices(result.devices.filter(d=>d.workflow_id===workflow.id));
   setEnabled(result.enabled===true);
  }).catch(e=>{if(!cancelled)setError(e.message);});
  return()=>{cancelled=true;mounted.current=false;onBusyChange(false);onSelect('');};
 },[api,workflow.id,onBusyChange,onSelect]);
 async function act(fn){
  if(working.current)return;
  working.current=true;setBusy(true);onBusyChange(true);setError('');setNotice('');
  try{await fn();}catch(e){if(mounted.current)setError(e.message);}
  finally{working.current=false;if(mounted.current){setBusy(false);onBusyChange(false);}}
 }
 async function approve(){
  if(!reviewed||!validation.success)return;
  const device=await approveDevice(api,identity,{...validation.data,workflowId:workflow.id},duration);
  if(!mounted.current)return;
  setDevices(current=>[device,...current.filter(d=>d.id!==device.id)]);
  select(device.id);setReviewed(false);
  setNotice(device.label+' approved and selected for '+workflow.name+'.');
 }
 function revoke(d){
  if(!window.confirm('Revoke “'+d.label+'” for “'+workflow.name+'” in tenant '+d.tenant+', workspace '+d.workspace+'?\n'+d.principal+'\nConnection '+d.id+' will no longer be able to run steps.'))return;
  void act(async()=>{
   await api('devices/revoke',{id:d.id,confirmed:true});
   if(!mounted.current)return;
   if(selected===d.id)select('');
   setDevices(current=>current.map(row=>row.id===d.id?{...row,revoked_at:new Date().toISOString()}:row));
   setNotice(d.label+' revoked for '+workflow.name+'.');
  });
 }
 function input(key,title,maxLength){
  const problem=issues[key]?.[0];
  return <label>{title}<input required maxLength={maxLength} value={fields[key]} aria-invalid={Boolean(problem)}
   onChange={e=>{setFields({...fields,[key]:e.target.value});setReviewed(false);setError('');setNotice('');}}/>
   {problem&&fields[key]&&<span className="form-error">{problem}</span>}</label>;
 }
 if(!enabled)return <section className="control-note"><h3>Local AI device</h3>{error?<p role="alert">{error}</p>:<p>{enabled===null?'Checking devices…':'Device execution is not enabled. No device has been authorized here.'}</p>}</section>;
 return <section className="control-note device-connection">
  <h3>Local AI device</h3>
  <p>This sequence runs local text-generation steps. Each result queues the next step. Roles checks each step separately. Device approval grants no new Roles or source permissions.</p>
  {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
  <label>Run on<select disabled={busy} value={selected} onChange={e=>select(e.target.value)}>
   <option value="">Choose an approved device</option>
   {devices.filter(activeDevice).map(d=><option key={d.id} value={d.id}>{d.label} · {d.workspace} · {d.id.slice(0,8)}</option>)}
  </select></label>
  {devices.map(d=><div key={d.id}>
   <p>{d.label} · {d.revoked_at?'Revoked':d.expires_at===null?'Until revoked':'Expires '+new Date(d.expires_at).toLocaleString()}</p>
   <details><summary>Connection details</summary><p>{d.id}</p><p>{d.principal}</p><p>Tenant {d.tenant} · Workspace {d.workspace}</p></details>
   {!d.revoked_at&&<button disabled={busy} onClick={()=>revoke(d)}>Revoke device connection</button>}
  </div>)}
  <details><summary>Approve a device for this sequence</summary>
   <p>Approval requires a sign-in within the last 10 minutes. If your session is older, sign out and sign in again.</p>
   <fieldset disabled={busy}>
    {input('label','Device name',100)}
    {input('principal','Device identity from the Mac app',42)}
    <p>Copy the principal in the format <code>agent:&lt;uuid&gt;</code> using the lowercase UUID from the Mac app.</p>
    {input('tenant','Tenant',128)}
    {input('workspace','Workspace',128)}
    <p>Tenant identifies the organization or account. Workspace identifies the area within it where this agent operates. Copy both IDs exactly from the Mac app.</p>
    <label>Connection duration<select value={duration} onChange={e=>{setDuration(e.target.value);setReviewed(false);setError('');setNotice('');}}>
     <option value="900">15 minutes</option><option value="3600">1 hour</option><option value="until-revoked">Until revoked</option>
    </select></label>
    <p>This approval covers only {workflow.name} on this device. {duration==='until-revoked'?'It has no automatic expiry and persists after sign-out until you revoke it.':'The duration starts with the first approval attempt. Retrying keeps the same expiry.'}</p>
    <label className="review-device"><input type="checkbox" checked={reviewed} disabled={!validation.success} onChange={e=>setReviewed(e.target.checked)}/> I reviewed the device, scope and duration.</label>
    <button disabled={busy||!reviewed||!validation.success} onClick={()=>void act(approve)}>{busy?'Please wait…':'Approve this connection'}</button>
   </fieldset>
  </details>
 </section>;
}
