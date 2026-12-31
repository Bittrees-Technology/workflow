import {tabKey,startBinding} from '../lib/hub-start-reference.mjs';
// Browser intent bookkeeping only. Every POST still needs server authorization.
// Nothing is persisted as a credential, grant, or execution receipt.
// Both hub and device starts return server-generated UUIDs. A successful
// transport alone cannot establish that the submitted start was accepted.
const runId=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function validStartResponse(result,body){
 if(!result||typeof result.id!=='string'||!runId.test(result.id)||result.id===body.operationId)return false;
 const allowed=['id','replayed','status','notice','workflowId','operationId','connectionId'];
 if(Object.keys(result).some(key=>!allowed.includes(key)))return false;
 for(const key of ['workflowId','operationId','connectionId']){
  if(Object.hasOwn(result,key)&&result[key]!==body[key])return false;
 }
 return (!Object.hasOwn(result,'replayed')||result.replayed===true)&&
  (!Object.hasOwn(result,'notice')||typeof result.notice==='string')&&
  (!Object.hasOwn(result,'status')||result.status===(body.connectionId?'queued':'running'));
}

const hold='Previous start could not be verified. No new run was requested.';
export function createHubStartIntents(uuid=()=>crypto.randomUUID(),storage){
 let identity=null,generation=0;
 const pending=new Map(),confirmed=new Map();
 const current=entry=>entry.generation===generation&&entry.identity===identity;
 function invalidate(next=null){generation++;identity=next;pending.clear();confirmed.clear();}
 function read(id){
  try{return storage().getItem(tabKey(identity,id));}
  catch{throw Error('Tab storage is unavailable. Check your previous start before continuing.');}
 }
 function consumePreparation(entry){
  if(!storage)return;
  const {workflowId,operationId,binding}=entry.body;
  if(read(workflowId)!==entry.raw)throw Error(hold);
  const raw=JSON.stringify({operationId,binding});
  storage().setItem(tabKey(identity,workflowId),raw);
  if(read(workflowId)!==raw)throw Error(hold);
  entry.raw=raw;entry.prepared=false;
 }
 function restore(w){
  if(!storage||!identity||w.control!=='hub'||pending.has(w.id))return;
  let raw,ref;
  try{
   raw=read(w.id);
   if(raw===null)return;
   ref=JSON.parse(raw);
  }catch{} // An unreadable record is held, never treated as a fresh start.
  const body={workflowId:w.id};
  if(typeof ref?.operationId==='string'&&runId.test(ref.operationId)&&
     typeof ref.binding==='string'&&/^0x[0-9a-f]{64}$/.test(ref.binding)){
   body.operationId=ref.operationId;body.binding=ref.binding;
  }
  const prepared=!!body.binding&&raw===JSON.stringify({operationId:body.operationId,binding:body.binding,prepared:true});
  pending.set(w.id,{identity,generation,raw,prepared,recovery:true,acknowledged:false,body:Object.freeze(body)});
 }
 return {
  current,restore,
  async recover(entry,get,isCurrent,review){
   const {workflowId,operationId,binding}=entry.body;
   const valid=()=>current(entry)&&pending.get(workflowId)===entry&&isCurrent();
   if(!entry.recovery||!valid()||!operationId||read(workflowId)!==entry.raw)throw Error(hold);
   const headers={'x-workflow-operation':operationId,'x-workflow-binding':binding};
   const w=review?.workflow,device=w?.adapter==='local-ai'?review.connectionId:null;
   const eligible=()=>entry.prepared&&w?.id===workflowId&&w.status==='active'&&
    (device===null?w.adapter!=='local-ai':runId.test(device))&&
    startBinding(identity,w,operationId,device)===binding;
   const probe=()=>get(eligible()?{...headers,'x-review-workflow':workflowId,
    ...(device?{'x-review-connection':device}:{})}:headers);
   const mayReview=r=>r?.reviewOnly===true&&Object.keys(r).length===4&&
    r.workflowId===workflowId&&r.operationId===operationId&&r.binding===binding;
   let result=await probe();
   if(valid()&&eligible()&&mayReview(result)&&read(workflowId)===entry.raw){
    if(review.confirm({workflowId,operationId,identity,device,revision:w.revision})!==true)return;
    if(!valid()||!eligible()||read(workflowId)!==entry.raw)throw Error(hold);
    result=await probe();
    if(mayReview(result)){
     if(!valid()||!eligible())throw Error(hold);
     consumePreparation(entry);
     const body={workflowId,operationId,binding,...(device?{connectionId:device}:{})};
     try{
      const ack=await review.post({...body,reviewedRetry:true});
      if(!valid()||!validStartResponse(ack,body)||ack.replayed)throw Error();
      result=await get(headers);
      if(result?.id!==ack.id||Object.keys(result).length!==4||result.binding!==binding||
         result.workflowId!==workflowId||result.operationId!==operationId)throw Error();
     }catch(error){
      throw Object.assign(Error('Retry unconfirmed. Check the original start.'),{status:error?.status,roles:error?.roles});
     }
    }
   }
   if(!valid())return;
   if(read(workflowId)!==entry.raw||!result||Object.keys(result).length!==4||
      result.workflowId!==workflowId||result.operationId!==operationId||result.binding!==binding||
      typeof result.id!=='string'||!runId.test(result.id)||result.id===operationId)throw Error(hold);
   if(entry.prepared)consumePreparation(entry);
   entry.result=Object.freeze({id:result.id});entry.acknowledged=true;entry.recovery=false;
   confirmed.set(workflowId,entry);
   return entry.result;
  },
  invalidate,
  identify(next){if(identity===next)return false;invalidate(next);return true;},
  // Bind the button's meaning at render time, even if a reply races the click.
  intent(workflowId){
   const entry=pending.get(workflowId);
   return entry&&Object.freeze({entry,prepared:entry.prepared,recovery:entry.recovery,acknowledged:entry.acknowledged});
  },
  acquire({identity:actor,workflowId,connectionId,workflow},replace){
   if(!actor||actor!==identity)throw Error('Check your sign-in before starting a workflow.');
   if(storage){
    if(workflow?.id!==workflowId||!Number.isSafeInteger(workflow.revision)||workflow.revision<1)throw Error(hold);
    restore(workflow);
   }
   const existing=pending.get(workflowId),connection=connectionId||null;
   if(existing?.recovery||(storage&&existing&&read(workflowId)!==existing.raw))throw Error(hold);
   // Only the explicit new-run control may replace its displayed confirmation.
   if(replace){
    if(replace!==existing||!current(replace)||!replace.acknowledged)
     throw Error('This start changed. Check its status before starting another run.');
   }else if(existing){
    if(existing.connection!==connection)throw Error('Resolve the previous start on its original device before changing devices.');
    return existing;
   }
   const operationId=uuid();
   const binding=storage?startBinding(actor,workflow,operationId,connection):undefined;
   const raw=storage?JSON.stringify({operationId,binding,prepared:true}):undefined;
   if(storage){
    // Persist before the request can escape. Quota or access failures stop it.
    try{
     storage().setItem(tabKey(actor,workflowId),raw);
     if(read(workflowId)!==raw)throw Error();
    }catch{throw Error('Could not save this start in this tab. No request was sent.');}
   }
   const entry={raw,identity:actor,generation,connection,acknowledged:false,result:null,inflight:null,
    body:Object.freeze({workflowId,operationId,...(binding?{binding}:{}),...(connection?{connectionId:connection}:{})})};
   pending.set(workflowId,entry);return entry;
  },
  async send(entry,post){
   if(!current(entry)||pending.get(entry.body.workflowId)!==entry)return;
   if(entry.recovery)throw Error(hold);
   if(entry.acknowledged)return entry.result;
   if(!entry.inflight){
    entry.inflight=Promise.resolve().then(()=>{
     if(!current(entry))return;
     consumePreparation(entry);return post(entry.body);
    }).then(result=>{
     if(current(entry)){
      if(!validStartResponse(result,entry.body))throw Error('Unconfirmed start response. Retry the same start to check it.');
      entry.result=Object.freeze({...result});entry.acknowledged=true;
      confirmed.set(entry.body.workflowId,entry);
     }
     return result;
    }).finally(()=>{entry.inflight=null;});
   }
   return entry.inflight;
  },
  // A capped, permission-filtered list can establish visibility, never absence.
  acknowledged(){return [...confirmed.values()];},
  refreshed(entries,runs){
   for(const entry of entries){
    const id=entry.body.workflowId;
    if(current(entry)&&confirmed.get(id)===entry)
     entry.visible=runs.some(r=>r.workflowId===id&&r.id===entry.result.id);
   }
  }
 };
}
