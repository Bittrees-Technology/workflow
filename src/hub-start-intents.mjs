// Browser intent bookkeeping only. Every POST still needs server authorization.
// Nothing is persisted as a credential, grant, or execution receipt.
export function createHubStartIntents(uuid=()=>crypto.randomUUID()){
 let identity=null,generation=0;
 const pending=new Map();
 const current=entry=>entry.generation===generation&&entry.identity===identity;
 function invalidate(next=null){generation++;identity=next;pending.clear();}
 return {
  current,
  invalidate,
  identify(next){if(identity===next)return false;invalidate(next);return true;},
  acquire({identity:actor,workflowId,connectionId}){
   if(!actor||actor!==identity)throw Error('Check your sign-in before starting a workflow.');
   const existing=pending.get(workflowId),connection=connectionId||null;
   if(existing){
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
     if(current(entry)&&result){entry.result=result;entry.acknowledged=true;}
     return result;
    }).finally(()=>{entry.inflight=null;});
   }
   return entry.inflight;
  },
  // Capture before the GET, so an older poll cannot resolve a later POST.
  acknowledged(){return [...pending.values()].filter(entry=>entry.acknowledged);},
  refreshed(entries){for(const entry of entries)if(current(entry)&&entry.acknowledged&&pending.get(entry.body.workflowId)===entry)pending.delete(entry.body.workflowId);}
 };
}
