import {createHash,randomUUID,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {crmAssignment,crmAssignmentClaimEnabled} from './crm-assignment-claim.mjs';
import {canonical,verifyDecision,verifyEd25519} from './device-roles-proof.mjs';
import {authorityCte} from './storage.mjs';

const fail=(message,status=403)=>Object.assign(Error(message),{status});
const digest=value=>createHash('sha256').update(canonical(value)).digest('hex');
const hex=z.string().regex(/^[0-9a-f]{64}$/);
const scope={
 version:z.literal(1),issuer:z.literal('https://crm.bittrees.org'),audience:z.literal('https://workflow.bittrees.org'),
 assignmentDigest:hex,connectionId:z.uuid(),issuedAt:z.int().positive(),expiresAt:z.int().positive()
};
const intakeProof=z.strictObject({...scope,kind:z.literal('assignment')});
const resultProof=z.strictObject({...scope,kind:z.literal('result-receipt'),runId:z.uuid(),leaseId:z.uuid(),crmOperationId:z.uuid(),resultDigest:hex});
const intakeBody=z.strictObject({assignment:crmAssignment});
const completionBody=z.strictObject({
 assignment:crmAssignment,
 claim:z.strictObject({assignmentDigest:hex,runId:z.uuid(),leaseId:z.uuid(),expiresAt:z.int().positive()}),
 crmOperationId:z.uuid(),resultDigest:hex
});
export const crmAssignmentLifecycleEnabled=(env=process.env)=>
 crmAssignmentClaimEnabled(env)&&env.WORKFLOW_CRM_ASSIGNMENT_LIFECYCLE_ENABLED==='1'&&Boolean(env.WORKFLOW_CRM_ASSIGNMENT_PUBLIC_KEY);
export const crmAssignmentProofMessage=proof=>'Bittrees CRM Workflows assignment proof v1\n'+canonical(proof);

function gateway(headers,token){
 const header=headers.authorization;
 const expected=Buffer.from('Bearer '+(token??''));
 const supplied=Buffer.from(typeof header==='string'?header:'');
 if(!token||Buffer.byteLength(token)<32||supplied.length!==expected.length||!timingSafeEqual(supplied,expected)||
    Object.hasOwn(headers,'cookie')||Object.hasOwn(headers,'origin'))throw fail('Protected gateway authentication required.',401);
}
function packet(header){
 if(typeof header!=='string'||!/^[A-Za-z0-9_-]{1,16384}$/.test(header))throw fail('Invalid signed packet.');
 try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(header,'base64url')));}
 catch{throw fail('Invalid signed packet.');}
}
function crmProof(headers,schema,crmKey,now){
 const envelope=z.strictObject({proof:schema,signature:z.string().min(1).max(128)}).safeParse(packet(headers['x-bittrees-crm-proof']));
 if(!envelope.success)throw fail('Invalid CRM proof.');
 const {proof,signature}=envelope.data;
 if(proof.issuedAt>now||proof.expiresAt<=now||proof.expiresAt<=proof.issuedAt||proof.expiresAt-proof.issuedAt>30000||
    !verifyEd25519(crmAssignmentProofMessage(proof),signature,crmKey))throw fail('CRM proof rejected.');
 return proof;
}
function parseBody(raw,schema){
 if(!raw||Buffer.byteLength(typeof raw==='string'?raw:JSON.stringify(raw))>8000)throw fail('Invalid assignment payload size.',413);
 try{return schema.parse(typeof raw==='string'?JSON.parse(raw):raw);}
 catch{throw fail('Invalid assignment payload.',400);}
}

export async function intakeCrmAssignment(sql,id,headers,raw,{token,crmKey,refreshAuthority,now=Date.now(),predecessorRunId=null}){
 gateway(headers,token);
 const {assignment}=parseBody(raw,intakeBody);
 const proof=crmProof(headers,intakeProof,crmKey,now);
 if(assignment.assignmentId!==id||digest(assignment)!==proof.assignmentDigest)throw fail('CRM assignment proof mismatch.',409);
 const [connection]=await sql`SELECT owner FROM workflow_devices WHERE id=${proof.connectionId}::uuid`;
 if(!connection)throw fail('CRM assignment device unavailable.');
 await refreshAuthority(connection.owner);
 // Only the protected staging scheduler supplies predecessorRunId, while
 // holding A's run lock after a fresh receipt verification. Never read it
 // from request headers or body. Ordinary intake may only recover a guarded
 // run once the associated handoff has committed.
 const params=[connection.owner,'workflow.execute',assignment.workflowId,proof.connectionId,assignment.principal,assignment.workflowRevision,proof.expiresAt,assignment.assignmentId,proof.assignmentDigest,
  predecessorRunId,assignment];
 const eligible=`${authorityCte}, eligible AS MATERIALIZED (
 SELECT w.document, p.id AS predecessor_id, p.document->'daoChain' AS handoff,
 LEAST(a.expires_at,d.expires_at,to_timestamp($7/1000.0)) AS expires_at
 FROM workflow_devices d JOIN workflow_definitions w ON w.id=d.workflow_id CROSS JOIN authority a
 LEFT JOIN workflow_runs p ON w.document ? 'daoPredecessor' AND p.actor=$1
  AND p.operation_id::text=w.document->'daoPredecessor'->>'assignmentId'
  AND p.document->>'status'='completed'
  AND p.document->'crmCompletionReceipt'=p.document->'daoChain'->'receipt'
  AND p.document->'daoChain'->'next'->>'routeId'=w.document->'daoPredecessor'->>'targetRouteId'
  AND p.document->'daoChain'->'next'->'intake'->'body'->'assignment'=$11::jsonb
  AND p.document->'daoChain'->'next'->'pin'->>'connectionId'=$4::text
  AND p.document->'daoChain'->'next'->'pin'->>'tenant'=d.tenant
  AND p.document->'daoChain'->'next'->'pin'->>'workspace'=d.workspace
  AND p.document->'daoChain'->'next'->'pin'->>'policyDigest'=a.digest
 WHERE d.id=$4::uuid AND d.owner=$1 AND d.principal=$5 AND w.id=$3 AND d.revoked_at IS NULL
 AND w.status='active' AND w.revision=$6 AND w.document->>'adapter'='local-ai'
 AND jsonb_array_length(w.document->'steps')=1 FOR SHARE OF d,w
 )`;
 const [created]=await sql.query(`WITH ${eligible}, inserted AS (
 INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document)
 SELECT $12::uuid,$3,$1,$8::uuid,jsonb_build_object('status','running','kind','automated','executor','local-ai',
 'name',document->'name','definitionRevision',$6::int,'steps',jsonb_build_array((document->'steps'->0)||'{"status":"pending"}'::jsonb),
 'crmAssignmentId',$8::text,'crmAssignmentDigest',$9::text)
 FROM eligible WHERE expires_at>clock_timestamp()
 AND (($10::uuid IS NULL AND NOT (document ? 'daoPredecessor'))
  OR (predecessor_id=$10::uuid AND handoff->>'state' IN ('pending','held')))
 ON CONFLICT DO NOTHING RETURNING id
 ), queued AS (
 INSERT INTO workflow_device_jobs(id,run_id,connection_id,step_index)
 SELECT $13::uuid,id,$4::uuid,0 FROM inserted RETURNING run_id
 ) SELECT run_id AS id FROM queued`,[...params,randomUUID(),randomUUID()]);
 if(created)return {runId:created.id,replayed:false};
 const [old]=await sql.query(`WITH ${eligible}
 SELECT r.id FROM workflow_runs r JOIN workflow_device_jobs j ON j.run_id=r.id
 WHERE r.actor=$1 AND r.workflow_id=$3 AND r.document->>'crmAssignmentId'=$8::text
 AND r.document->>'crmAssignmentDigest'=$9::text AND j.connection_id=$4::uuid AND j.step_index=0
 AND EXISTS(SELECT 1 FROM eligible WHERE expires_at>clock_timestamp() AND $10::uuid IS NULL
  AND (NOT (document ? 'daoPredecessor') OR (handoff->>'state'='dispatched'
   AND handoff->'predecessor'->>'referenceId' IS NOT NULL AND handoff->>'targetRunId'=r.id::text)))`,params);
 if(old)return {runId:old.id,replayed:true};
 throw fail('Assignment, workflow or authority changed.',409);
}

export async function completeCrmAssignment(sql,runId,operationId,method,headers,raw,{token,crmKey,decisionKey,refreshAuthority,now=Date.now()}){
 gateway(headers,token);
 const proof=crmProof(headers,resultProof,crmKey,now);
 if(proof.runId!==runId)throw fail('CRM receipt run mismatch.',409);
 if(!['GET','PUT'].includes(method))throw fail('Unsupported completion method.',405);
 const write=method==='PUT';
 if(write&&headers['idempotency-key']!==operationId)throw fail('Completion operation mismatch.',409);
 const body=write?parseBody(raw,completionBody):null;
 if(body&&(digest(body.assignment)!==proof.assignmentDigest||body.claim.assignmentDigest!==proof.assignmentDigest||
    body.claim.runId!==runId||body.claim.leaseId!==proof.leaseId||
    body.crmOperationId!==proof.crmOperationId||body.resultDigest!==proof.resultDigest))throw fail('CRM writeback receipt mismatch.',409);
 const envelope=packet(headers['x-bittrees-roles-decision']);
 const req=envelope?.decision?.request;
 let decision;
 try{decision=verifyDecision(envelope,req,decisionKey,now);}catch{throw fail('Workflow decision rejected.');}
 const args={runId,operationId,method,connectionId:proof.connectionId,assignmentDigest:proof.assignmentDigest,
  leaseId:proof.leaseId,crmOperationId:proof.crmOperationId,resultDigest:proof.resultDigest};
 if(!decision.allowed||!z.uuid().safeParse(req.requestId).success||req.project!=='workflow'||req.stage!=='execute'||
    req.operationId!==operationId||req.action!=='workflow:complete'||req.parametersDigest!==digest({tool:'workflow_crm_completion',arguments:args}))throw fail('Workflow decision does not match.');
 const [connection]=await sql`SELECT owner,principal,workflow_id,tenant,workspace FROM workflow_devices WHERE id=${proof.connectionId}::uuid`;
 if(!connection||req.resource!=='workflow:'+connection.workflow_id||req.principal!==connection.principal||
    req.tenant!==connection.tenant||req.workspace!==connection.workspace)throw fail('Workflow device binding changed.');
 await refreshAuthority(connection.owner);
 const receipt={operationId,resultDigest:proof.resultDigest};
 const stored={...receipt,crmOperationId:proof.crmOperationId};
 const params=[connection.owner,'workflow.execute',connection.workflow_id,proof.connectionId,req.principal,req.tenant,req.workspace,
  req.requestId,Math.min(decision.expiresAt,proof.expiresAt),runId,proof.leaseId,proof.assignmentDigest,JSON.stringify(stored),body?.claim.expiresAt??null];
 const [confirmed]=await sql.query(`WITH ${authorityCte}, eligible AS MATERIALIZED (
 SELECT j.id,j.lease_until,j.state, r.document,LEAST(a.expires_at,d.expires_at,to_timestamp($9/1000.0)) AS expires_at
 FROM workflow_runs r JOIN workflow_device_jobs j ON j.run_id=r.id
 JOIN workflow_devices d ON d.id=j.connection_id JOIN workflow_definitions w ON w.id=r.workflow_id CROSS JOIN authority a
 WHERE r.id=$10::uuid AND r.actor=$1 AND w.id=$3 AND d.id=$4::uuid AND d.owner=$1 AND d.workflow_id=$3
 AND d.principal=$5 AND d.tenant=$6 AND d.workspace=$7 AND d.revoked_at IS NULL
 AND j.step_index=0 AND j.lease_id=$11::uuid AND r.document->>'crmAssignmentDigest'=$12
 AND w.status='active' AND w.revision=(r.document->>'definitionRevision')::int AND jsonb_array_length(r.document->'steps')=1
 FOR UPDATE OF r,j FOR SHARE OF d,w
 ), used AS (
 INSERT INTO workflow_device_proofs(id,expires_at) SELECT $8::uuid,to_timestamp($9/1000.0) FROM eligible WHERE expires_at>clock_timestamp()
 ON CONFLICT DO NOTHING RETURNING id
 ), changed AS (
 UPDATE workflow_device_jobs j SET state='completed',completed_at=clock_timestamp(),evidence_hash=$15
 FROM eligible e WHERE $16::boolean AND j.id=e.id AND e.state='running' AND e.document->>'status'='running'
 AND e.lease_until>clock_timestamp() AND floor(extract(epoch FROM e.lease_until)*1000)::bigint=$14::bigint
 AND e.expires_at>clock_timestamp() AND EXISTS(SELECT 1 FROM used) RETURNING j.run_id
 ), saved AS (
 UPDATE workflow_runs r SET document=jsonb_set(jsonb_set(r.document,'{steps,0,status}','"completed"'),'{status}','"completed"')||
 jsonb_build_object('crmCompletionReceipt',$13::jsonb),revision=revision+1,updated_at=clock_timestamp()
 FROM changed WHERE r.id=changed.run_id RETURNING r.id
 ) SELECT id FROM saved UNION ALL SELECT $10::uuid FROM eligible e
 WHERE e.state='completed' AND e.document->'crmCompletionReceipt'=$13::jsonb AND e.expires_at>clock_timestamp()
 AND EXISTS(SELECT 1 FROM used)`,[...params,proof.resultDigest,write]);
 if(!confirmed)throw fail('Completion, lease or authority changed.',409);
 return receipt;
}
