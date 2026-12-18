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

export function createHubStartIntents(uuid=()=>crypto.randomUUID()){
 let identity=null,generation=0;
 const pending=new Map(),confirmed=new Map();
 const current=entry=>entry.generation===generation&&entry.identity===identity;
 function invalidate(next=null){generation++;identity=next;pending.clear();confirmed.clear();}
 return {
  current,
  invalidate,
  identify(next){if(identity===next)return false;invalidate(next);return true;},
  // Bind the button's meaning at render time, even if a reply races the click.
  intent(workflowId){
   const entry=pending.get(workflowId);
   return entry&&Object.freeze({entry,acknowledged:entry.acknowledged});
  },
  acquire({identity:actor,workflowId,connectionId},replace){
   if(!actor||actor!==identity)throw Error('Check your sign-in before starting a workflow.');
   const existing=pending.get(workflowId),connection=connectionId||null;
   // Only the explicit new-run control may replace its displayed confirmation.
   if(replace){
    if(replace!==existing||!current(replace)||!replace.acknowledged)
     throw Error('This start changed. Check its status before starting another run.');
   }else if(existing){
    if(existing.connection!==connection)throw Error('Resolve the previous start on its original device before changing devices.');
    return existing;
   }
   const entry={identity:actor,generation,connection,acknowledged:false,result:null,inflight:null,
    body:Object.freeze({workflowId,operationId:uuid(),...(connection?{connectionId:connection}:{})})};
   pending.set(workflowId,entry);return entry;
  },
  async send(entry,post){
   if(!current(entry)||pending.get(entry.body.workflowId)!==entry)return;
   if(entry.acknowledged)return entry.result;
   if(!entry.inflight){
    entry.inflight=Promise.resolve().then(()=>current(entry)?post(entry.body):undefined).then(result=>{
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
