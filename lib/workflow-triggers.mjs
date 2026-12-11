import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {authorityCte} from './storage.mjs';
import {fail} from './model.mjs';
import {startDeviceRun} from './device-worker.mjs';
import {admitWorkRun,workAdmissionEnabled} from './work-admission.mjs';
import {receiveWorkEvent,workIntakeEnabled} from './work-intake.mjs';
import {digest,verifyWorkEvent,publicKeyId,validatorKeys} from './work-contract.mjs';
import {planReviewedSuccessors,reviewedSuccessorGraphDigest} from './reviewed-successor-plan.mjs';
import {scheduleSpec,scheduleWindow,stableTriggerId} from './trigger-schedule.mjs';

export const workflowTriggersEnabled=(env=process.env)=>env.WORKFLOW_PHASE4_TRIGGERS_ENABLED==='1';
const exactScope={connectionId:z.uuid(),principal:z.string().regex(/^agent:[a-f0-9-]{36}$/),tenant:z.string().min(1).max(128).refine(v=>!v.includes('*')),workspace:z.string().min(1).max(128).refine(v=>!v.includes('*'))};
const review={approvedAt:z.iso.datetime(),expiresAt:z.iso.datetime(),slaMs:z.number().int().min(60000).max(86400000),confirmed:z.literal(true),additionalSpendingUSD:z.literal(0)};
const scheduleReview=z.object({id:z.uuid(),workflowId:z.string().min(1).max(128),workflowRevision:z.number().int().positive(),spec:scheduleSpec,...exactScope,...review}).strict();
const graphReview=z.object({rootRunId:z.uuid(),graph:z.unknown(),targets:z.array(z.object({node:z.unknown(),packet:z.unknown(),...exactScope}).strict()).max(24),...review}).strict();
const timestamp=value=>new Date(value).getTime();
const key=node=>node.kind+':'+node.id;
const held=reason=>({state:'held',reason});
const enabled=options=>{if(!(options?.enabled??workflowTriggersEnabled()))throw fail('Not found.',404);};
function finite(binding,now){
 const a=timestamp(binding.approvedAt),e=timestamp(binding.expiresAt);
 if(a>now||e<=now||e<=a||e-a>86400000)throw fail('Current finite operator review required.',409);
}
async function authority(sql,owner,workflowId,action='workflow.execute',now=Date.now()){
 const [row]=await sql.query(`WITH ${authorityCte} SELECT expires_at FROM authority`,[owner,action,workflowId]);
 if(!row||!Number.isFinite(timestamp(row.expires_at))||timestamp(row.expires_at)<=Math.max(now,Date.now()))throw fail('Current workflow authority required.',403);
 return timestamp(row.expires_at);
}
async function target(sql,owner,binding,workflowId,revision,now){
 const authorityDeadline=await authority(sql,owner,workflowId,'workflow.execute',now);
 const [w]=await sql.query('SELECT * FROM workflow_definitions WHERE id=$1 FOR SHARE',[workflowId]);
 const [d]=await sql.query('SELECT * FROM workflow_devices WHERE id=$1::uuid FOR SHARE',[binding.connectionId]);
 const wallNow=Math.max(now,Date.now());
 if(authorityDeadline<=wallNow||!w||w.status!=='active'||w.revision!==revision||w.document.adapter!=='local-ai'||w.document.control!=='hub'||w.document.steps?.length!==1||w.document.steps[0].mode!=='automated'||
 !d||d.owner!==owner||d.workflow_id!==workflowId||d.principal!==binding.principal||d.tenant!==binding.tenant||d.workspace!==binding.workspace||d.revoked_at||d.expires_at&&timestamp(d.expires_at)<=wallNow)throw fail('Exact active workflow/device binding required.',409);
 return {...w.document,id:w.id,revision:w.revision};
}
const metadata=(owner,binding,revision,kind,now,extra={})=>({kind,owner,...Object.fromEntries(Object.keys(exactScope).map(k=>[k,binding[k]])),workflowRevision:revision,
 expiresAt:binding.expiresAt,deadlineAt:new Date(Math.min(timestamp(binding.expiresAt),now+binding.slaMs)).toISOString(),...extra});

// Every transaction below contains local database operations only. The supplied
// transaction port must be an interactive same-connection BEGIN/COMMIT boundary.
export async function reviewWorkflowSchedule(transaction,owner,input,options={}){
 enabled(options);const b=scheduleReview.parse(input),now=Date.now();finite(b,now);scheduleWindow(b.spec,now);
 return transaction(async sql=>{
  await authority(sql,owner,b.workflowId,'workflow.manage');await target(sql,owner,b,b.workflowId,b.workflowRevision,Date.now());
  const fingerprint=digest({owner,binding:b}),[old]=await sql.query('SELECT * FROM workflow_trigger_schedules WHERE id=$1::uuid FOR UPDATE',[b.id]);
  if(old){if(old.owner!==owner||old.fingerprint!==fingerprint)throw fail('Schedule review conflict.',409);return {id:b.id,replayed:true};}
  try{await sql.query('INSERT INTO workflow_trigger_schedules(id,owner,workflow_id,binding,fingerprint,next_due_at) VALUES($1,$2,$3,$4,$5,$6)',[b.id,owner,b.workflowId,b,fingerprint,b.spec.anchor]);}
  catch(e){if(e.code==='23505')throw fail('One reviewed schedule owner per workflow; preserve the existing cursor.',409);throw e;}
  return {id:b.id,replayed:false};
 });
}

async function scheduleFailure(transaction,owner,id,pending,error){
 const denial=[400,403,404,409].includes(error.status);
 return transaction(async sql=>{
  // A dropped commit reply must not overwrite an already-committed receipt.
  const [row]=await sql.query('SELECT * FROM workflow_trigger_schedules WHERE id=$1 AND owner=$2 FOR UPDATE',[id,owner]);
  if(!row||row.pending?.operationId!==pending.operationId)return row?.last_receipt??held('outcome-unavailable');
  const attempts=row.attempts+1,exhausted=attempts>=3;
  await sql.query('INSERT INTO workflow_trigger_attempts(id,schedule_id,operation_id,attempt,outcome) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',[randomUUID(),id,pending.operationId,attempts,denial?'denied':'transient-failure']);
  await sql.query('UPDATE workflow_trigger_schedules SET state=$3,attempts=$4,last_error=$5,updated_at=clock_timestamp() WHERE id=$1 AND owner=$2',
   [id,owner,denial||exhausted?'denied':'active',attempts,denial?'authority-or-binding-denied':exhausted?'retry-exhausted':'transient-enqueue-failure']);
  return {state:denial||exhausted?'denied':'retry',occurrenceId:pending.operationId,dueAt:row.next_due_at};
 });
}
export async function tickWorkflowSchedule(transaction,owner,id,options={}){
 enabled(options);const now=options.now??Date.now();
 const reserved=await transaction(async sql=>{
  const [row]=await sql.query('SELECT * FROM workflow_trigger_schedules WHERE id=$1::uuid AND owner=$2 FOR UPDATE',[id,owner]);
  if(!row)throw fail('Schedule unavailable.',404);
  if(row.state!=='active')return {state:row.state};
  try{await authority(sql,owner,row.workflow_id);}catch{
   await sql.query("UPDATE workflow_trigger_schedules SET state='denied',last_error='authority-denied' WHERE id=$1",[id]);return {state:'denied'};
  }
  const b=row.binding;
  if(timestamp(b.expiresAt)<=Date.now()){await sql.query("UPDATE workflow_trigger_schedules SET state='expired',last_error='review-expired' WHERE id=$1",[id]);return {state:'expired'};}
  const [wf]=await sql.query('SELECT status,revision FROM workflow_definitions WHERE id=$1',[b.workflowId]);
  if(wf?.status==='paused')return held('workflow-paused');
  try{await target(sql,owner,b,b.workflowId,b.workflowRevision,Date.now());}catch(e){
   await sql.query("UPDATE workflow_trigger_schedules SET state='denied',last_error='authority-or-binding-denied' WHERE id=$1",[id]);return {state:'denied'};
  }
  if(row.pending)return {state:'pending',pending:row.pending,binding:b};
  if(timestamp(row.next_due_at)>now)return {state:'waiting',receipt:row.last_receipt};
  const window=scheduleWindow(b.spec,now);if(!window.latest)return {state:'waiting'};
  const operationId=stableTriggerId('Bittrees workflow occurrence v1',{scheduleId:id,workflowId:b.workflowId,workflowRevision:b.workflowRevision,timezone:b.spec.timezone,slot:window.latest.key});
  const pending={operationId,scheduledFor:new Date(window.latest.at).toISOString(),slot:window.latest.key};
  await sql.query('UPDATE workflow_trigger_schedules SET pending=$2,updated_at=clock_timestamp() WHERE id=$1',[id,pending]);
  return {state:'pending',pending,binding:b};
 });
 if(reserved.state!=='pending')return reserved;
 const {pending,binding:b}=reserved;
 try{return await transaction(async sql=>{
  const [row]=await sql.query('SELECT * FROM workflow_trigger_schedules WHERE id=$1 AND owner=$2 FOR UPDATE',[id,owner]);
  if(!row?.pending){if(row?.last_receipt?.operationId===pending.operationId)return {...row.last_receipt,replayed:true};return held('occurrence-changed');}
  if(row.state!=='active'||row.pending.operationId!==pending.operationId||row.fingerprint!==digest({owner,binding:b}))throw fail('Schedule changed.',409);
  finite(b,Date.now());const w=await target(sql,owner,b,b.workflowId,b.workflowRevision,Date.now());
  finite(b,Date.now());
  const [existing]=await sql.query('SELECT document FROM workflow_runs WHERE actor=$1 AND operation_id=$2::uuid',[owner,pending.operationId]);
  if(existing&&(existing.document.phase4?.reviewId!==id||existing.document.phase4?.occurrenceId!==pending.operationId))throw fail('Operation belongs to another intake.',409);
  // Reuse the existing typed local-AI queue. No source/CRM mutation or remote call.
  const run=await startDeviceRun(sql,owner,w,{operationId:pending.operationId,connectionId:b.connectionId});
  const phase4=metadata(owner,b,b.workflowRevision,'schedule',timestamp(pending.scheduledFor),{reviewId:id,occurrenceId:pending.operationId});
  if(timestamp(phase4.deadlineAt)<=Date.now())throw fail('Occurrence deadline expired.',409);
  await sql.query("UPDATE workflow_runs SET document=document||jsonb_build_object('phase4',$2::jsonb) WHERE id=$1",[run.id,phase4]);
  await sql.query('INSERT INTO workflow_trigger_occurrences(occurrence_id,schedule_id,operation_id,scheduled_for,run_id,enqueue_attempts) VALUES($1,$2,$1,$3,$4,$5) ON CONFLICT(occurrence_id) DO NOTHING',[pending.operationId,id,pending.scheduledFor,run.id,row.attempts+1]);
  await sql.query('INSERT INTO workflow_trigger_attempts(id,schedule_id,operation_id,attempt,outcome) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',[randomUUID(),id,pending.operationId,row.attempts+1,'queued']);
  const receipt={state:'queued',operationId:pending.operationId,occurrenceId:pending.operationId,runId:run.id,scheduledFor:pending.scheduledFor};
  const next=scheduleWindow(b.spec,options.now??Date.now()).next;
  await sql.query('UPDATE workflow_trigger_schedules SET next_due_at=$2,pending=NULL,attempts=0,last_error=NULL,last_receipt=$3,updated_at=clock_timestamp() WHERE id=$1',[id,new Date(next).toISOString(),receipt]);
  return receipt;
 });}catch(error){return scheduleFailure(transaction,owner,id,pending,error);}
}

function packetTarget(binding,node,keyPem,now=Date.now()){
 const packet=verifyWorkEvent(binding.packet,keyPem,now),item=packet.event.payload.workItem;
 if(packet.event.eventType!=='work.assigned'||node.kind==='workflow'&&(item.requiredRole.workflowId!==node.id||item.requiredRole.workflowRevision!==node.revision)||
 node.kind==='task'&&(item.sourceRef.kind!=='task'||item.sourceRef.id!==node.id||item.sourceRef.revision!==node.revision))throw fail('Reviewed target does not match canonical CRM assignment.',409);
 return {packet,item};
}
function requireSinglePredecessor(item,parentWorkId){
 // A tree must not silently interpret source-level dependencies as an any-one
 // join. Additional prerequisites need their own reviewed all-prerequisites gate.
 if(item.dependsOn.some(id=>id!==parentWorkId)||item.dependsOn.length>1||item.parentWorkId!==null&&item.parentWorkId!==parentWorkId)throw fail('Additional prerequisites need an all-prerequisites gate.',409);
}
export async function reviewWorkflowGraph(transaction,owner,input,options={}){
 enabled(options);const b=graphReview.parse(input),now=Date.now();finite(b,now);
 const graph=b.graph,graphDigest=reviewedSuccessorGraphDigest(graph),fingerprint=digest({owner,binding:b});
 if(b.targets.length!==graph.nodes.length-1||new Set(b.targets.map(t=>key(t.node))).size!==b.targets.length)throw fail('Exact graph targets required.',409);
 return transaction(async sql=>{
  const [reviewed]=await sql.query('SELECT owner,fingerprint FROM workflow_trigger_graphs WHERE id=$1::uuid',[graph.id]);
  if(reviewed&&(reviewed.owner!==owner||reviewed.fingerprint!==fingerprint))throw fail('Graph review conflict.',409);
  // Initial creation locks the root. Immutable review replay needs no root or
  // graph write lock, so it cannot invert the rejection/control lock order.
  const [root]=await sql.query('SELECT * FROM workflow_runs WHERE id=$1::uuid'+(reviewed?'':' FOR UPDATE'),[b.rootRunId]);
  if(!root||root.workflow_id!==graph.root.id||root.document.definitionRevision!==graph.root.revision||!root.document.workId||root.actor!=='service:crm-work'||root.operation_id!==root.id||root.document.crmAssignmentDigest!==undefined)throw fail('Exact governed root required.',409);
  await authority(sql,owner,root.workflow_id,'workflow.manage');await authority(sql,owner,root.workflow_id);
  const rootScope=root.document.workDeviceAdmission;
  if(!rootScope||rootScope.owner!==owner||timestamp(b.expiresAt)>timestamp(rootScope.expiresAt))throw fail('Current reviewed root device admission required.',409);
  await target(sql,owner,rootScope,root.workflow_id,root.document.definitionRevision,Date.now());
  for(const node of graph.nodes.filter(n=>key(n)!==key(graph.root))){
   const binding=b.targets.find(t=>key(t.node)===key(node));
   if(!binding||digest(binding.node)!==digest(node))throw fail('Graph target revision changed.',409);
   const {item}=packetTarget(binding,node,options.crmKey??process.env.CRM_WORK_EVENT_PUBLIC_KEY);
   const edge=graph.edges.find(e=>key(e.to)===key(node));
   const parentWorkId=key(edge.from)===key(graph.root)?root.document.workId:b.targets.find(t=>key(t.node)===key(edge.from)).packet.event.payload.workItem.workId;
   requireSinglePredecessor(item,parentWorkId);
   await target(sql,owner,binding,item.requiredRole.workflowId,item.requiredRole.workflowRevision,Date.now());
   if(timestamp(item.expiresAt??b.expiresAt)<timestamp(b.expiresAt))throw fail('Review exceeds target work expiry.',409);
  }
  const [old]=await sql.query('SELECT * FROM workflow_trigger_graphs WHERE id=$1::uuid',[graph.id]);
  if(old){if(old.owner!==owner||old.fingerprint!==fingerprint)throw fail('Graph review conflict.',409);return {id:graph.id,replayed:true};}
  await sql.query('INSERT INTO workflow_trigger_graphs(id,owner,root_run_id,graph_digest,fingerprint,document) VALUES($1,$2,$3,$4,$5,$6)',[graph.id,owner,b.rootRunId,graphDigest,fingerprint,b]);
  await sql.query('INSERT INTO workflow_trigger_lineage(run_id,graph_id,node_key,source,operation_id) VALUES($1,$2,$3,$4,$5)',[root.id,graph.id,key(graph.root),graph.root,root.operation_id]);
  const phase4=metadata(owner,{...b,...rootScope,slaMs:b.slaMs,expiresAt:b.expiresAt},root.document.definitionRevision,'graph-root',timestamp(root.created_at),{reviewId:graph.id,graphDigest,rootRunId:root.id});
  if(timestamp(phase4.deadlineAt)<=Date.now())throw fail('Root deadline expired.',409);
  await sql.query("UPDATE workflow_runs SET document=document||jsonb_build_object('phase4',$2::jsonb) WHERE id=$1",[root.id,phase4]);
  return {id:graph.id,replayed:false};
 });
}

async function parentEvidence(sql,parent,source,registry,now){
 if(parent.document.status!=='completed')return null;
 if(source.kind==='workflow'&&(parent.workflow_id!==source.id||parent.document.definitionRevision!==source.revision)||source.kind==='task'&&(parent.document.sourceRef?.kind!=='task'||parent.document.sourceRef.id!==source.id||parent.document.sourceRef.revision!==source.revision))return null;
 const [outbox]=await sql.query('SELECT * FROM workflow_work_completion_outbox WHERE run_id=$1',[parent.id]);
 if(parent.document.phase4&&timestamp(parent.document.phase4.deadlineAt)<=now)return null;
 const [job]=await sql.query("SELECT j.*,d.principal,d.revoked_at,d.expires_at FROM workflow_device_jobs j JOIN workflow_devices d ON d.id=j.connection_id WHERE j.run_id=$1 AND j.step_index=0 FOR SHARE OF j,d",[parent.id]);
 if(!job||job.state!=='completed'||job.revoked_at||job.expires_at&&timestamp(job.expires_at)<=Date.now()||job.evidence_hash!==outbox?.tuple.resultDigest||job.principal!==outbox?.tuple.generatorPrincipal||job.connection_id!==outbox?.receipt.connectionId||outbox?.receipt.operationId!==parent.operation_id)return null;
 if(!outbox||outbox.tuple.workId!==parent.document.workId||outbox.tuple.workRevision!==parent.document.workRevision||outbox.tuple.workflowRevision!==parent.document.definitionRevision||outbox.tuple.runId!==parent.id)return null;
 const rows=await sql.query('SELECT summary FROM workflow_work_validations WHERE run_id=$1',[parent.id]);
 const matching=rows.map(r=>r.summary).filter(v=>v.workId===outbox.tuple.workId&&v.workRevision===outbox.tuple.workRevision&&v.runId===parent.id&&v.workflowId===parent.workflow_id&&v.workflowRevision===parent.document.definitionRevision&&v.resultDigest===outbox.tuple.resultDigest&&v.evidenceDigest===digest(outbox.receipt)&&v.generatorPrincipal===outbox.tuple.generatorPrincipal&&v.validatorPrincipal!==v.generatorPrincipal);
 if(matching.some(v=>v.decision==='rejected'))return null;
 const accepted=matching.find(v=>v.decision==='accepted'&&v.expiresAt>now&&registry[v.validatorId]&&publicKeyId(registry[v.validatorId])===v.keyId);
 if(!accepted)return null;
 return {source,runId:parent.id,operationId:parent.operation_id,resultDigest:outbox.tuple.resultDigest};
}
async function graphHold(sql,g,parent,reason){
 const [old]=await sql.query('SELECT reason,resolved_at FROM workflow_trigger_holds WHERE graph_id=$1 AND run_id=$2 FOR UPDATE',[g.id,parent.id]);
 await sql.query('INSERT INTO workflow_trigger_holds(graph_id,run_id,reason) VALUES($1,$2,$3) ON CONFLICT(graph_id,run_id) DO UPDATE SET reason=EXCLUDED.reason,resolved_at=NULL',[g.id,parent.id,reason]);
 if(!old||old.reason!==reason||old.resolved_at)await sql.query('INSERT INTO workflow_events VALUES($1,$2,$3,$4,$5,clock_timestamp())',[randomUUID(),g.owner,'trigger.held.'+reason,parent.workflow_id,parent.id]);
 return held(reason);
}
export async function dispatchWorkflowSuccessors(transaction,owner,parentRunId,options={}){
 enabled(options);
 if(!workIntakeEnabled()||!workAdmissionEnabled())return held('existing-work-intake-or-admission-disabled');
 try{return await transaction(async sql=>{
  const [line]=await sql.query('SELECT * FROM workflow_trigger_lineage WHERE run_id=$1::uuid',[parentRunId]);
  if(!line)return held('lineage-unavailable');
  // Match validation FK/rejection order: parent first, then graph. No network
  // call occurs under either lock. A late rejection wins or follows atomically.
  const [parent]=await sql.query('SELECT * FROM workflow_runs WHERE id=$1 FOR UPDATE',[parentRunId]);
  const [g]=await sql.query('SELECT * FROM workflow_trigger_graphs WHERE id=$1 AND owner=$2 FOR SHARE',[line.graph_id,owner]);
  if(!g)return held('graph-unavailable');
  const b=g.document;await authority(sql,owner,b.graph.root.id);
  if(g.state!=='active')return held('graph-'+g.state);
  finite(b,Date.now());if(g.graph_digest!==reviewedSuccessorGraphDigest(b.graph)||g.fingerprint!==digest({owner,binding:b}))throw fail('Graph changed.',409);
  await authority(sql,owner,parent.workflow_id);
  if(parent.operation_id!==line.operation_id||key(line.source)!==line.node_key||!b.graph.nodes.some(n=>digest(n)===digest(line.source)))throw fail('Original lineage changed.',409);
  const [wf]=await sql.query('SELECT status,revision FROM workflow_definitions WHERE id=$1 FOR SHARE',[parent.workflow_id]);
  if(wf?.status!=='active'||wf.revision!==parent.document.definitionRevision)return graphHold(sql,g,parent,'predecessor-revoked');
  const receipt=await parentEvidence(sql,parent,line.source,validatorKeys(options.validatorKeys??process.env.WORK_VALIDATOR_PUBLIC_KEYS_JSON),Date.now());
  if(!receipt)return graphHold(sql,g,parent,'accepted-independent-validation-required');
  const targets=b.graph.edges.filter(e=>key(e.from)===line.node_key).map(e=>e.to);
  const approvals=[];
  for(const node of targets){
   const binding=b.targets.find(t=>key(t.node)===key(node));
   const {item}=packetTarget(binding,node,options.crmKey??process.env.CRM_WORK_EVENT_PUBLIC_KEY);
   requireSinglePredecessor(item,parent.document.workId);
   await target(sql,owner,binding,item.requiredRole.workflowId,item.requiredRole.workflowRevision,Date.now());
   approvals.push({target:node,allowed:true,expiresAt:timestamp(b.expiresAt),graphDigest:g.graph_digest,receipt});
  }
  const plan=planReviewedSuccessors({enabled:true,graph:b.graph,pinnedGraphDigest:g.graph_digest,activeGraphDigest:reviewedSuccessorGraphDigest(b.graph),source:line.source,expectedReceipt:receipt,verifiedReceipt:receipt,approvals,now:Date.now()});
  if(plan.state!=='ready')return plan.state==='held'?graphHold(sql,g,parent,plan.reason):plan;
  const children=[];
  for(const planned of plan.plans){
   const node=planned.target,binding=b.targets.find(t=>key(t.node)===key(node));
   const [old]=await sql.query('SELECT * FROM workflow_trigger_edges WHERE tenant=$1 AND workspace=$2 AND dispatch_key=$3',[binding.tenant,binding.workspace,planned.idempotencyKey]);
   if(old){if(old.parent_run_id!==parent.id||old.graph_id!==g.id||digest(old.target)!==digest(node))throw fail('Successor replay conflict.',409);children.push({runId:old.child_run_id,operationId:old.operation_id,replayed:true});continue;}
   const {packet,item}=packetTarget(binding,node,options.crmKey??process.env.CRM_WORK_EVENT_PUBLIC_KEY);
   const [preexisting]=await sql.query('SELECT run_id FROM workflow_work_bindings WHERE work_id=$1 AND workflow_revision=$2',[item.workId,item.requiredRole.workflowRevision]);
   if(preexisting)throw fail('Target already belongs to another intake or lineage.',409);
   if(!await parentEvidence(sql,parent,line.source,validatorKeys(options.validatorKeys??process.env.WORK_VALIDATOR_PUBLIC_KEYS_JSON),Date.now()))throw fail('Predecessor validation expired.',409);
   const received=await receiveWorkEvent(sql,packet);
   finite(b,Date.now());
   const admission=await admitWorkRun(sql,owner,{runId:received.runId,workflowId:item.requiredRole.workflowId,workflowRevision:item.requiredRole.workflowRevision,
    workId:item.workId,workRevision:item.revision,...Object.fromEntries(Object.keys(exactScope).map(k=>[k,binding[k]])),approvedAt:b.approvedAt,expiresAt:b.expiresAt,confirmed:true});
   const phase4=metadata(owner,{...b,...binding},item.requiredRole.workflowRevision,'successor',Date.now(),{reviewId:g.id,graphDigest:g.graph_digest,parentRunId:parent.id,rootRunId:b.rootRunId});
   await sql.query("UPDATE workflow_runs SET document=document||jsonb_build_object('phase4',$2::jsonb) WHERE id=$1",[received.runId,phase4]);
   await sql.query('INSERT INTO workflow_trigger_lineage(run_id,graph_id,node_key,source,parent_run_id,operation_id) VALUES($1,$2,$3,$4,$5,$6)',[received.runId,g.id,key(node),node,parent.id,admission.operationId]);
   await sql.query('INSERT INTO workflow_trigger_edges(tenant,workspace,dispatch_key,graph_id,parent_run_id,child_run_id,operation_id,parent_operation_id,target) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[binding.tenant,binding.workspace,planned.idempotencyKey,g.id,parent.id,received.runId,admission.operationId,parent.operation_id,node]);
   children.push({runId:received.runId,operationId:admission.operationId,replayed:false});
  }
  if(!await parentEvidence(sql,parent,line.source,validatorKeys(options.validatorKeys??process.env.WORK_VALIDATOR_PUBLIC_KEYS_JSON),Date.now()))throw fail('Predecessor validation expired.',409);
  await sql.query('UPDATE workflow_trigger_holds SET resolved_at=clock_timestamp() WHERE graph_id=$1 AND run_id=$2 AND resolved_at IS NULL',[g.id,parent.id]);
  return {state:'queued',children};
 });}catch(error){
  const reason=[400,403,404,409].includes(error.status)?'authority-or-source-denied':'source-or-transaction-unavailable';
  await transaction(async sql=>{await sql.query('INSERT INTO workflow_trigger_holds(graph_id,run_id,reason) SELECT g.id,l.run_id,$3 FROM workflow_trigger_lineage l JOIN workflow_trigger_graphs g ON g.id=l.graph_id WHERE l.run_id=$1::uuid AND g.owner=$2 ON CONFLICT(graph_id,run_id) DO UPDATE SET reason=EXCLUDED.reason,at=clock_timestamp()',[parentRunId,owner,reason]);});
  return held(reason);
 }
}

export async function controlWorkflowTrigger(transaction,owner,{kind,id,action},options={}){
 enabled(options);z.enum(['schedule','graph']).parse(kind);z.uuid().parse(id);z.enum(['pause','resume','revoke']).parse(action);
 return transaction(async sql=>{
  const table=kind==='schedule'?'workflow_trigger_schedules':'workflow_trigger_graphs';
  const [row]=await sql.query(`SELECT * FROM ${table} WHERE id=$1 AND owner=$2 FOR UPDATE`,[id,owner]);if(!row)throw fail('Review unavailable.',404);
  const workflowId=kind==='schedule'?row.workflow_id:row.document.graph.root.id;await authority(sql,owner,workflowId,'workflow.manage');
  if(action==='resume'){
   if(row.state!=='paused')throw fail('Only an explicitly paused review can resume; denied work needs reconciliation.',409);
   finite(kind==='schedule'?row.binding:row.document,Date.now());
  }
  if(action==='resume'){
   const runs=await sql.query("SELECT * FROM workflow_runs WHERE document->'phase4'->>'reviewId'=$1::text AND document->>'status'='paused' AND document->>'phase4Hold'='paused' ORDER BY id FOR UPDATE",[id]);
   for(const r of runs){
    const p=r.document.phase4;
    if(timestamp(p.deadlineAt)<=Date.now()||timestamp(p.expiresAt)<=Date.now())throw fail('Held run deadline expired.',409);
    await target(sql,owner,p,r.workflow_id,p.workflowRevision,Date.now());
    if(kind==='graph'&&p.parentRunId){
     const [line]=await sql.query('SELECT * FROM workflow_trigger_lineage WHERE run_id=$1',[p.parentRunId]);
     const [parent]=await sql.query('SELECT * FROM workflow_runs WHERE id=$1',[p.parentRunId]);
     if(!line||!parent||!await parentEvidence(sql,parent,line.source,validatorKeys(options.validatorKeys??process.env.WORK_VALIDATOR_PUBLIC_KEYS_JSON),Date.now()))throw fail('Current predecessor validation required.',409);
    }
   }
   for(const r of runs)await sql.query("UPDATE workflow_runs SET document=(document-'phase4Hold')||'{\"status\":\"running\"}'::jsonb,revision=revision+1 WHERE id=$1",[r.id]);
  }
  const state=action==='resume'?'active':action==='pause'?'paused':'revoked';
  await sql.query(`UPDATE ${table} SET state=$2 WHERE id=$1`,[id,state]);
  // No lease, retry counter or completed receipt is reset. A held run cannot
  // accept a protected completion. Explicit resume checks every original binding.
  if(action!=='resume')await sql.query("UPDATE workflow_runs SET document=document||jsonb_build_object('status','paused','phase4Hold',$2::text),revision=revision+1 WHERE document->'phase4'->>'reviewId'=$1::text AND document->>'status'='running'",[id,state]);
  return {id,state};
 });
}

export async function tickWorkflowTriggers(transaction,owner,options={}){
 if(!(options.enabled??workflowTriggersEnabled()))return {state:'disabled'};
 const ids=await transaction(async sql=>{
  const schedules=await sql.query("SELECT s.id FROM workflow_trigger_schedules s JOIN workflow_definitions w ON w.id=s.workflow_id WHERE s.owner=$1 AND s.state='active' AND w.status<>'paused' ORDER BY s.next_due_at,s.id LIMIT 8",[owner]);
  const parents=await sql.query(`SELECT l.run_id FROM workflow_trigger_lineage l JOIN workflow_trigger_graphs g ON g.id=l.graph_id JOIN workflow_runs r ON r.id=l.run_id WHERE g.owner=$1 AND g.state='active' AND r.document->>'status'='completed'
   AND EXISTS(SELECT 1 FROM jsonb_array_elements(g.document->'graph'->'edges') e WHERE (e->'from'->>'kind')||':'||(e->'from'->>'id')=l.node_key
   AND NOT EXISTS(SELECT 1 FROM workflow_trigger_edges delivered WHERE delivered.graph_id=g.id AND delivered.parent_run_id=l.run_id AND delivered.target=e->'to'))
   ORDER BY l.last_checked_at NULLS FIRST,r.updated_at,l.run_id LIMIT 24`,[owner]);
  if(parents.length)await sql.query('UPDATE workflow_trigger_lineage SET last_checked_at=clock_timestamp() WHERE run_id=ANY($1::uuid[])',[parents.map(p=>p.run_id)]);
  return {schedules,parents};
 });
 const schedules=[];for(const row of ids.schedules){try{schedules.push(await tickWorkflowSchedule(transaction,owner,row.id,options));}catch{schedules.push(held('authority-unavailable'));}}
 const successors=[];for(const row of ids.parents)successors.push(await dispatchWorkflowSuccessors(transaction,owner,row.run_id,options));
 const escalated=await transaction(async sql=>{
  return sql.query(`WITH late AS (SELECT id,operation_id FROM workflow_runs WHERE document->'phase4'->>'owner'=$1
   AND document->>'status' IN('running','paused') AND (document->'phase4'->>'deadlineAt')::timestamptz<=clock_timestamp() AND NOT EXISTS(SELECT 1 FROM workflow_trigger_escalations e WHERE e.run_id=workflow_runs.id) ORDER BY updated_at LIMIT 24 FOR UPDATE),
   logged AS (INSERT INTO workflow_trigger_escalations(run_id,operation_id,reason) SELECT id,operation_id,'deadline-exceeded' FROM late ON CONFLICT DO NOTHING)
   UPDATE workflow_runs r SET document=document||'{"status":"paused","phase4Hold":"deadline-exceeded"}'::jsonb,revision=revision+1,updated_at=clock_timestamp() FROM late WHERE r.id=late.id RETURNING r.id`,[owner]);
 });
 return {state:'observed',schedules,successors,escalated:escalated.length};
}

export async function workflowTriggerBoard(transaction,owner,options={}){
 enabled(options);return transaction(async sql=>{
  const schedules=await sql.query('SELECT id,workflow_id,state,next_due_at,pending,attempts,last_error,last_receipt FROM workflow_trigger_schedules WHERE owner=$1 ORDER BY updated_at DESC LIMIT 50',[owner]);
  const visible=[];for(const row of schedules){try{await authority(sql,owner,row.workflow_id);visible.push(row);}catch{}}
  const graphs=await sql.query('SELECT id,root_run_id,state,document FROM workflow_trigger_graphs WHERE owner=$1 ORDER BY created_at DESC LIMIT 24',[owner]);
  const graphViews=[];for(const g of graphs){try{await authority(sql,owner,g.document.graph.root.id);graphViews.push({id:g.id,rootRunId:g.root_run_id,state:g.state,holds:await sql.query('SELECT run_id,reason,at,resolved_at FROM workflow_trigger_holds WHERE graph_id=$1 ORDER BY at DESC LIMIT 24',[g.id])});}catch{}}
  const overdue=await sql.query("SELECT e.run_id,e.operation_id,e.reason,e.at,r.workflow_id FROM workflow_trigger_escalations e JOIN workflow_runs r ON r.id=e.run_id WHERE r.document->'phase4'->>'owner'=$1 ORDER BY e.at DESC LIMIT 50",[owner]);
  const escalations=[];for(const row of overdue){try{await authority(sql,owner,row.workflow_id);escalations.push(row);}catch{}}
  return {schedules:visible,graphs:graphViews,escalations};
 });
}
