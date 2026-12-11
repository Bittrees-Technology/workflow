import {randomUUID,createPublicKey} from 'node:crypto';
import {fail} from './model.mjs';
import {roleResource} from './access.mjs';
import {digest,domains,publicKeyId,signWorkPayload,workCompletion,verifyWorkEvent,verifyWorkValidation,validatorKeys} from './work-contract.mjs';
export const workIntakeEnabled=(env=process.env)=>env.WORKFLOW_WORK_INTAKE_ENABLED==='1';
export function parseWorkBody(raw){
 if(Buffer.byteLength(typeof raw==='string'?raw:JSON.stringify(raw??{}))>256000)throw fail('Request too large.',413);
 try{return typeof raw==='string'?JSON.parse(raw):raw;}catch{throw fail('Invalid JSON.',400);}
}
const conflict=()=>fail('Work event, revision or authority binding unavailable.',409);
export async function receiveWorkEvent(sql,packet){
 const e=packet.event,w=e.payload.workItem;
 const [workflow]=await sql.query('SELECT document FROM workflow_definitions WHERE id=$1',[w.requiredRole.workflowId]);
 if(!workflow||!Array.isArray(workflow.document.roles)||!Array.isArray(workflow.document.steps)||!workflow.document.steps.length)throw conflict();
 const resources=workflow.document.roles.map(role=>roleResource(workflow.document.site,role));
 try{
 const [row]=await sql.query('SELECT workflow_receive_work_event($1::jsonb,$2,$3,$4::jsonb,$5::jsonb,$6::uuid) AS response',
 [e,digest({event:e,keyId:packet.keyId}),digest(w),resources,workflow.document,randomUUID()]);
 return row.response;
 }catch(error){if(['23505','23514'].includes(error.code))throw conflict();throw error;}
}
// Signed validation is evidence only. It never completes a run, dispatches work,
// changes CRM status or treats a reviewer key as device/execution authority.
export async function receiveWorkValidation(sql,packet){
 const v=packet.event;
 const [source]=await sql.query(`SELECT o.tuple,o.receipt,r.document FROM workflow_work_completion_outbox o
 JOIN workflow_runs r ON r.id=o.run_id WHERE o.run_id=$1::uuid AND r.document->>'status'='completed'
 AND (r.document->>'workExpiresAt' IS NULL OR (r.document->>'workExpiresAt')::timestamptz>clock_timestamp())`,[v.runId]);
 if(!source)throw conflict();
 const tuple=source.tuple,criteria=source.document.acceptanceCriteria;
 if(v.workId!==tuple.workId||v.workRevision!==tuple.workRevision||v.workflowId!==tuple.workflowId||v.workflowRevision!==tuple.workflowRevision||
 v.resultDigest!==tuple.resultDigest||v.evidenceDigest!==digest(source.receipt)||v.generatorPrincipal!==tuple.generatorPrincipal||
 (source.document.reviewMode==='human'&&v.validatorKind!=='human')||v.criteriaResults.length!==criteria.length||
 criteria.some(c=>!v.criteriaResults.some(r=>r.criterionId===c.id&&(v.decision!=='accepted'||!c.required||r.met))))throw conflict();
 const summary={workId:v.workId,workRevision:v.workRevision,workflowId:v.workflowId,workflowRevision:v.workflowRevision,runId:v.runId,
 decision:v.decision,resultDigest:v.resultDigest,evidenceDigest:v.evidenceDigest,validatorId:v.validatorId,validatorRevision:v.validatorRevision,
 validatorKind:v.validatorKind,validatorPrincipal:v.validatorPrincipal,generatorPrincipal:v.generatorPrincipal,approvalRef:v.approvalRef,
 criteriaDigest:digest(v.criteriaResults),keyId:packet.keyId,decidedAt:v.decidedAt,expiresAt:v.expiresAt};
 const fingerprint=digest({event:v,keyId:packet.keyId});
 const [saved]=await sql.query(`INSERT INTO workflow_work_validations(run_id,validator_id,validator_revision,decision_digest,summary)
 SELECT r.id,$2,$3,$4,$5::jsonb FROM workflow_runs r JOIN workflow_work_completion_outbox o ON o.run_id=r.id
 WHERE r.id=$1::uuid AND r.document->>'status'='completed' AND o.tuple=$6::jsonb AND o.receipt=$7::jsonb
 AND to_timestamp($8::double precision/1000)>clock_timestamp()
 AND (r.document->>'workExpiresAt' IS NULL OR (r.document->>'workExpiresAt')::timestamptz>clock_timestamp())
 ON CONFLICT(run_id,validator_id,validator_revision) DO UPDATE SET decision_digest=workflow_work_validations.decision_digest
 WHERE workflow_work_validations.decision_digest=EXCLUDED.decision_digest RETURNING summary`,
 [v.runId,v.validatorId,v.validatorRevision,fingerprint,summary,tuple,source.receipt,v.expiresAt]);
 if(!saved)throw conflict();return {runId:v.runId,validatorId:v.validatorId,validatorRevision:v.validatorRevision,decision:saved.summary.decision};
}
// Called only after a verified CRM result or reviewed device completion commits. A lost
// signing reply recovers the immutable original envelope on authenticated retry.
// This port never accepts caller-supplied result fields or marks a run complete.
export async function emitWorkCompletion(sql,runId,pem){
 const [pending]=await sql.query("SELECT o.tuple,o.receipt,o.envelope,r.document->>'workExpiresAt' AS deadline FROM workflow_work_completion_outbox o JOIN workflow_runs r ON r.id=o.run_id WHERE o.run_id=$1::uuid",[runId]);
 if(!pending)return null;
 if(pending.envelope)return pending.envelope;
 if(pending.deadline!==null&&Date.parse(pending.deadline)<=Date.now())throw conflict();
 let keyId;try{keyId=publicKeyId(createPublicKey(pem).export({format:'pem',type:'spki'}));}catch{throw fail('Work completion signing unavailable.',503);}
 const {generatorPrincipal,...tuple}=pending.tuple;
 const now=Date.now();
 if(Date.parse(tuple.completedAt)>now)throw fail('Source completion clock is ahead; reconciliation required.',503);
 const completion=workCompletion.parse({version:1,kind:'work-completion',issuer:'https://workflow.bittrees.org',audience:'https://crm.bittrees.org',
 ...tuple,evidenceDigest:digest(pending.receipt),issuedAt:now,expiresAt:now+300000,keyId});
 const envelope=signWorkPayload(completion,domains.completion,pem);
 const [saved]=await sql.query(`UPDATE workflow_work_completion_outbox o SET envelope=COALESCE(o.envelope,$2::jsonb),signed_at=COALESCE(o.signed_at,clock_timestamp())
 FROM workflow_runs r WHERE o.run_id=$1::uuid AND r.id=o.run_id AND r.document->>'status'='completed'
 AND o.tuple=$3::jsonb AND o.receipt=$4::jsonb
 AND (r.document->>'workExpiresAt' IS NULL OR (r.document->>'workExpiresAt')::timestamptz>clock_timestamp()) RETURNING o.envelope`,[runId,envelope,pending.tuple,pending.receipt]);
 if(!saved)throw conflict();return saved.envelope;
}
export function authenticateWorkRequest(route,body,env=process.env){
 if(!workIntakeEnabled(env))throw fail('Not found.',404);
 const raw=parseWorkBody(body);
 if(route==='triggers/work'){
  if(!env.CRM_WORK_EVENT_PUBLIC_KEY)throw fail('CRM work event key unavailable.',503);
  return verifyWorkEvent(raw,env.CRM_WORK_EVENT_PUBLIC_KEY);
 }
 return verifyWorkValidation(raw,validatorKeys(env.WORK_VALIDATOR_PUBLIC_KEYS_JSON));
}
