import {createHash,randomUUID,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {authorityCte} from './storage.mjs';
import {workDeviceGuard,workDeviceDeadline} from './work-admission.mjs';
import {phase4DeviceGuard,phase4Deadline} from './trigger-guards.mjs';
import {canonical,verifyDecision} from './device-roles-proof.mjs';
const fail=(message,status=403)=>Object.assign(Error(message),{status});
const hash=x=>createHash('sha256').update(canonical(x)).digest('hex');
const guardedDeadline=`LEAST(${workDeviceDeadline},${phase4Deadline},(r.document->'phase4'->>'expiresAt')::timestamptz)`;
export const deviceWorkerEnabled=(env=process.env)=>env.WORKFLOW_DEVICE_WORKER_ENABLED==='1'&&typeof env.WORKFLOW_MCP_DEVICE_TOKEN==='string'&&Buffer.byteLength(env.WORKFLOW_MCP_DEVICE_TOKEN)>=32&&Boolean(env.ROLES_MCP_DECISION_PUBLIC_KEY);
export const deviceInput=step=>({title:step.title,instruction:step.description});
const base={connectionId:z.uuid(),workflowId:z.string().min(1).max(128),operationId:z.uuid()};
export const deviceOperation=z.discriminatedUnion('operation',[
 z.object({operation:z.literal('claim'),arguments:z.object({...base,assignmentDigest:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict()}).strict(),
 z.object({operation:z.literal('renew'),arguments:z.object({...base,jobId:z.uuid(),leaseId:z.uuid()}).strict()}).strict(),
 z.object({operation:z.literal('complete'),arguments:z.object({...base,jobId:z.uuid(),leaseId:z.uuid(),evidence:z.object({model:z.string().min(1).max(160),modelDigest:z.string().min(1).max(160),inputHash:z.string().regex(/^[a-f0-9]{64}$/),output:z.string().min(1).max(16000)}).strict()}).strict()}).strict()
]);
export async function grantDevice(sql,owner,input){
 const v=z.object({id:z.uuid(),principal:z.string().regex(/^agent:[a-f0-9-]{36}$/),workflowId:z.string().min(1).max(128),tenant:z.string().min(1).max(128),workspace:z.string().min(1).max(128),label:z.string().trim().min(1).max(100),expiresAt:z.iso.datetime().nullable(),confirmed:z.literal(true)}).strict().parse(input);
 if(v.expiresAt!==null&&Date.parse(v.expiresAt)<=Date.now())throw fail('Choose a future expiry.');
 const rows=await sql.query(`WITH ${authorityCte}, saved AS (
 INSERT INTO workflow_devices(id,owner,principal,workflow_id,label,expires_at,tenant,workspace)
 SELECT $4::uuid,$1,$5,$3,$6,$7::timestamptz,$8,$9 FROM authority
 WHERE EXISTS(SELECT 1 FROM workflow_definitions WHERE id=$3 AND status='active' AND document->>'adapter'='local-ai')
 ON CONFLICT DO NOTHING RETURNING id,label,workflow_id,expires_at)
 SELECT * FROM saved`,[owner,'workflow.execute',v.workflowId,v.id,v.principal,v.label,v.expiresAt,v.tenant,v.workspace]);
 if(!rows.length)throw fail('Current workflow execution authority and a new connection are required.');
 return rows[0];
}
export async function startDeviceRun(sql,owner,w,input){
 const v=z.object({operationId:z.uuid(),connectionId:z.uuid()}).strict().parse(input),runId=randomUUID();
 const run={status:'running',name:w.name,kind:'automated',definitionRevision:w.revision,steps:w.steps.map(s=>({...s,status:'pending'})),executor:'local-ai'};
 const rows=await sql.query(`WITH ${authorityCte}, eligible AS (
 SELECT d.id FROM workflow_devices d JOIN workflow_definitions w ON w.id=d.workflow_id
 WHERE d.id=$4::uuid AND d.owner=$1 AND d.workflow_id=$3 AND d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at>now()) AND w.status='active' AND w.revision=$8 FOR SHARE OF d,w
 ), inserted AS (INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document)
 SELECT $5::uuid,$3,$1,$6::uuid,$7::jsonb FROM authority,eligible ON CONFLICT(actor,operation_id) DO NOTHING RETURNING id),
 queued AS (INSERT INTO workflow_device_jobs(id,run_id,connection_id,step_index)
 SELECT $9::uuid,id,$4::uuid,0 FROM inserted RETURNING id)
 SELECT id FROM inserted`,[owner,'workflow.execute',w.id,v.connectionId,runId,v.operationId,JSON.stringify(run),w.revision,randomUUID()]);
 if(rows.length)return {id:rows[0].id,status:'queued'};
 const [old]=await sql.query(`WITH ${authorityCte} SELECT r.id FROM workflow_runs r JOIN workflow_device_jobs j ON j.run_id=r.id WHERE r.actor=$1 AND r.operation_id=$4::uuid AND r.workflow_id=$3 AND j.connection_id=$5::uuid AND EXISTS(SELECT 1 FROM authority) LIMIT 1`,[owner,'workflow.execute',w.id,v.operationId,v.connectionId]);
 if(old)return {id:old.id,replayed:true};
 throw fail('Workflow, connection or authority changed.',409);
}
export async function deviceCall(sql,headers,body,{token,decisionKey,refreshAuthority,assignment,now=Date.now()}={}){
 const provided=Buffer.from(String(headers.authorization||'').replace(/^Bearer /,'')),expected=Buffer.from(token||'');
 if(expected.length<32||provided.length!==expected.length||!timingSafeEqual(provided,expected)||headers.cookie||headers.origin)throw fail('Gateway authentication required.',401);
 if(!body||Buffer.byteLength(JSON.stringify(body))>24000)throw fail('Request too large.',413);
 const {operation,arguments:a}=deviceOperation.parse({operation:body.operation,arguments:body.arguments});
 if((a.assignmentDigest!==undefined)!==Boolean(assignment)||assignment&&(operation!=='claim'||a.assignmentDigest!==hash(assignment)))throw fail('Assignment claim scope mismatch.');
 const request=body.decision?.decision?.request;
 let d;try{d=verifyDecision(body.decision,request,decisionKey,now);}catch{throw fail('Workflow authority decision rejected.');}
 if(!d.allowed||(assignment&&request.principal!==assignment.principal)||request.project!=='workflow'||request.resource!=='workflow:'+a.workflowId||request.action!=='workflow:'+operation||request.stage!=='execute'||request.operationId!==a.operationId||request.parametersDigest!==hash({tool:'workflow_'+operation,arguments:a}))throw fail('Workflow decision does not match.');
 const [connection]=await sql`SELECT * FROM workflow_devices WHERE id=${a.connectionId}::uuid`;
 if(!connection||connection.tenant!==request.tenant||connection.workspace!==request.workspace||connection.principal!==request.principal||connection.workflow_id!==a.workflowId)throw fail('Device is not connected to this workflow.');
 await refreshAuthority(connection.owner);
 // Current owner authority, source grant, workflow state/revision and one-use decision
 // are checked in the same statement as each lease or completion mutation.
 // Carry absolute deadlines through row locks. Transaction time is fixed before
 // a lock wait; only wall-clock checks after those locks can authorize a write.
 const guard=`${authorityCte}, source AS MATERIALIZED (
 SELECT d.id,LEAST(a.expires_at,d.expires_at,to_timestamp($7/1000.0)) AS expires_at
 FROM workflow_devices d JOIN workflow_definitions w ON w.id=d.workflow_id CROSS JOIN authority a
 WHERE d.id=$4::uuid AND d.owner=$1 AND d.principal=$5 AND d.workflow_id=$3 AND d.tenant=$8 AND d.workspace=$9 AND d.revoked_at IS NULL
 AND w.status='active' FOR SHARE OF d,w
 ), proof AS (INSERT INTO workflow_device_proofs(id,expires_at) SELECT $6::uuid,to_timestamp($7/1000.0) FROM source WHERE expires_at>clock_timestamp() ON CONFLICT DO NOTHING RETURNING id)`;
 const params=[connection.owner,'workflow.execute',a.workflowId,a.connectionId,request.principal,request.requestId,d.expiresAt,request.tenant,request.workspace];
 if(operation==='claim'){
  const lease=randomUUID();
  const rows=await sql.query(`WITH ${guard}, candidate AS (
   SELECT j.id,${guardedDeadline} AS expires_at FROM workflow_device_jobs j JOIN workflow_runs r ON r.id=j.run_id JOIN workflow_definitions w ON w.id=r.workflow_id CROSS JOIN source s
   WHERE j.connection_id=$4::uuid AND r.workflow_id=$3 AND r.document->>'status'='running' AND w.revision=(r.document->>'definitionRevision')::int
   ${workDeviceGuard}
   ${phase4DeviceGuard}
   AND (r.document->>'crmAssignmentDigest') IS NOT DISTINCT FROM $12::text
   AND ($13::int IS NULL OR w.revision=$13::int)
   AND ($12::text IS NULL OR (j.step_index=0 AND NOT EXISTS(
    SELECT 1 FROM workflow_runs duplicate WHERE duplicate.id<>r.id AND duplicate.document->>'crmAssignmentDigest'=$12::text)))
   AND (j.state='queued' OR (j.state='running' AND ((j.claim_operation=$10::uuid AND j.lease_until>clock_timestamp()) OR ($12::text IS NULL AND j.lease_until<clock_timestamp() AND j.claim_operation IS DISTINCT FROM $10::uuid))))
   AND (j.attempts<5 OR (j.claim_operation=$10::uuid AND j.lease_until>clock_timestamp()))
   AND EXISTS(SELECT 1 FROM proof) ORDER BY j.created_at,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
  ), claimed AS (UPDATE workflow_device_jobs j SET state='running',lease_id=CASE WHEN j.claim_operation=$10::uuid THEN j.lease_id ELSE $11::uuid END,
    lease_until=CASE WHEN j.claim_operation=$10::uuid THEN j.lease_until ELSE clock_timestamp()+interval '15 minutes' END,claim_operation=$10::uuid,attempts=j.attempts+CASE WHEN j.claim_operation=$10::uuid THEN 0 ELSE 1 END
    FROM candidate c WHERE j.id=c.id AND c.expires_at>clock_timestamp() RETURNING j.*)
   SELECT c.*,r.document->'steps'->c.step_index AS step,s.expires_at>clock_timestamp() AS authorized FROM proof p CROSS JOIN source s LEFT JOIN claimed c ON true LEFT JOIN workflow_runs r ON r.id=c.run_id`,[...params,a.operationId,lease,a.assignmentDigest??null,assignment?.workflowRevision??null]);
  if(!rows.length||(!rows[0].id&&!rows[0].authorized))throw fail('Authority changed or decision replayed.');
  if(!rows[0].id)return {job:null};
  const j=rows[0],input=deviceInput(j.step);return {job:{id:j.id,runId:j.run_id,stepIndex:j.step_index,leaseId:j.lease_id,leaseUntil:j.lease_until,input,inputHash:hash(input)}};
 }
 if(operation==='renew'){
  const rows=await sql.query(`WITH ${guard}, eligible AS MATERIALIZED (
   SELECT j.id,j.lease_until,${guardedDeadline} AS expires_at FROM workflow_device_jobs j JOIN workflow_runs r ON r.id=j.run_id JOIN workflow_definitions w ON w.id=r.workflow_id CROSS JOIN source s
   WHERE j.id=$10::uuid AND r.workflow_id=$3 AND j.connection_id=$4::uuid AND j.lease_id=$11::uuid AND j.state='running'
   ${workDeviceGuard}
   ${phase4DeviceGuard}
   AND r.document->>'crmAssignmentDigest' IS NULL AND r.document->>'status'='running' AND w.revision=(r.document->>'definitionRevision')::int AND EXISTS(SELECT 1 FROM proof) FOR UPDATE OF j,r
  ) UPDATE workflow_device_jobs j SET lease_until=clock_timestamp()+interval '15 minutes' FROM eligible e WHERE j.id=e.id AND e.lease_until>clock_timestamp() AND e.expires_at>clock_timestamp() RETURNING j.lease_until`,[...params,a.jobId,a.leaseId]);
  if(!rows.length)throw fail('Lease or authority changed.',409);return {leaseUntil:rows[0].lease_until};
 }
 const [job]=await sql`SELECT j.*,r.document FROM workflow_device_jobs j JOIN workflow_runs r ON r.id=j.run_id WHERE j.id=${a.jobId}::uuid AND j.connection_id=${a.connectionId}::uuid AND r.workflow_id=${a.workflowId}`;
 if(!job||job.document.crmAssignmentDigest!==undefined||hash(deviceInput(job.document.steps[job.step_index]))!==a.evidence.inputHash)throw fail('Completion evidence does not match the instruction.');
 const evidenceHash=hash(a.evidence),next=job.step_index+1,finished=next===job.document.steps.length;
 const rows=await sql.query(`WITH ${guard}, eligible AS MATERIALIZED (
 SELECT j.id,j.lease_until,${guardedDeadline} AS expires_at FROM workflow_device_jobs j JOIN workflow_runs r ON r.id=j.run_id JOIN workflow_definitions w ON w.id=r.workflow_id CROSS JOIN source s
 WHERE j.id=$10::uuid AND j.connection_id=$4::uuid AND j.lease_id=$11::uuid AND j.state='running'
 ${workDeviceGuard}
   ${phase4DeviceGuard}
 AND r.document->>'status'='running' AND w.revision=(r.document->>'definitionRevision')::int AND EXISTS(SELECT 1 FROM proof) FOR UPDATE OF j,r
 ), completed AS (UPDATE workflow_device_jobs j SET state='completed',evidence=$12::jsonb,evidence_hash=$13,completed_at=clock_timestamp() FROM eligible e WHERE j.id=e.id AND e.lease_until>clock_timestamp() AND e.expires_at>clock_timestamp() RETURNING j.*),
 updated AS (UPDATE workflow_runs r SET document=jsonb_set(jsonb_set(r.document,ARRAY['steps',$14::text,'status'],'"completed"'),'{status}',to_jsonb($15::text)),revision=revision+1,updated_at=now() FROM completed c WHERE r.id=c.run_id RETURNING r.id),
 next_job AS (INSERT INTO workflow_device_jobs(id,run_id,connection_id,step_index) SELECT $16::uuid,id,$4::uuid,$17::int FROM updated WHERE NOT $18::boolean ON CONFLICT(run_id,step_index) DO NOTHING RETURNING id)
 SELECT (SELECT id FROM updated) AS id,EXISTS(SELECT 1 FROM proof CROSS JOIN source s WHERE s.expires_at>clock_timestamp()
 AND EXISTS(SELECT 1 FROM workflow_device_jobs j JOIN workflow_runs r ON r.id=j.run_id JOIN workflow_definitions w ON w.id=r.workflow_id
 WHERE j.id=$10::uuid ${workDeviceGuard}
   ${phase4DeviceGuard} AND ${guardedDeadline}>clock_timestamp())) AS authorized`,[...params,a.jobId,a.leaseId,JSON.stringify(a.evidence),evidenceHash,String(job.step_index),finished?'completed':'running',randomUUID(),next,finished]);
 if(rows[0]?.id)return {completed:true,runId:rows[0].id,followUpQueued:!finished};
 const [old]=await sql`SELECT state,evidence_hash FROM workflow_device_jobs WHERE id=${a.jobId}::uuid AND connection_id=${a.connectionId}::uuid AND lease_id=${a.leaseId}::uuid`;
 if(rows[0]?.authorized&&old?.state==='completed'&&old.evidence_hash===evidenceHash)return {completed:true,replayed:true,runId:job.run_id,followUpQueued:!finished};
 throw fail('Completion rejected: lease, run, authority or evidence changed.',409);
}
