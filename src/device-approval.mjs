import {deviceGrant} from '../lib/device-grant.mjs';
export const activeDevice=d=>!d.revoked_at&&(d.expires_at===null||Date.parse(d.expires_at)>Date.now());

function matches(d,b){
 return d.id===b.id&&d.workflow_id===b.workflowId&&d.principal===b.principal&&
  d.label===b.label&&d.tenant===b.tenant&&d.workspace===b.workspace&&
  (b.expiresAt===null?d.expires_at===null:Date.parse(d.expires_at)===Date.parse(b.expiresAt));
}

// Keep just the UUID and original deadline across a drawer close or tab reload.
// Never store a principal, identity, approval checkbox or device credentials.
const pending=new Map();
async function attemptKey(identity,scope,duration){
 const bytes=new TextEncoder().encode(JSON.stringify([identity,scope,duration]));
 const digest=await crypto.subtle.digest('SHA-256',bytes);
 return 'workflow.device.'+Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
}
export async function approveDevice(api,identity,scope,duration){
 if(!['900','3600','until-revoked'].includes(duration))throw Error('Choose a connection duration.');
 const key=await attemptKey(identity,scope,duration);
 let attempt=pending.get(key);
 try{attempt??=JSON.parse(sessionStorage.getItem(key));}catch{/* In-memory fallback. */}
 const retry=Boolean(attempt);
 if(!attempt){
  attempt={id:crypto.randomUUID(),expiresAt:duration==='until-revoked'?null:new Date(Date.now()+Number(duration)*1000).toISOString()};
  pending.set(key,attempt);
  try{sessionStorage.setItem(key,JSON.stringify(attempt));}catch{/* In-memory fallback. */}
 }
 const body={...scope,id:attempt.id,expiresAt:attempt.expiresAt,confirmed:true};
 function forget(){
  pending.delete(key);
  try{sessionStorage.removeItem(key);}catch{/* Storage is optional. */}
 }
 if(!deviceGrant.safeParse(body).success||
    (duration==='until-revoked'?body.expiresAt!==null:body.expiresAt===null||Date.parse(body.expiresAt)>Date.now()+Number(duration)*1000)){
  forget();throw Error('Review the device details and duration again.');
 }
 async function readBack(){
  const result=await api('devices?id='+encodeURIComponent(body.id));
  if(!result.enabled)throw Error('Device execution is disabled.');
  return result.devices.find(d=>d.id===body.id);
 }
 let device=retry?await readBack():null;
 if(!device){
  if(body.expiresAt!==null&&Date.parse(body.expiresAt)<=Date.now()){
   forget();throw Error('The original approval period ended. Review the duration before approving again.');
  }
  try{device=await api('devices/grant',body);}
  catch(e){
   if(!retry&&[400,401,403,429].includes(e.status)){forget();throw e;}
   device=await readBack();
   if(!device)throw Error(e.message+' Approval could not be verified. Retry with the same details to check again.');
  }
 }
 if(!matches(device,body))throw Error('The saved connection does not match your review. Check its details before continuing.');
 forget();
 if(!activeDevice(device))throw Error('The saved connection has expired or was revoked. Review it before granting again.');
 return device;
}
