import {z} from 'zod';
import {randomUUID,createHash} from 'node:crypto';
import {authorityCte} from './storage.mjs';
import {fail} from './model.mjs';
import {correctionWorkflow} from './index-correction-definition.mjs';
export {correctionWorkflow};
export const correctionEvent=z.object({submissionId:z.uuid(),taskId:z.uuid(),workspaceId:z.uuid(),site:z.string().regex(/^[a-z0-9-]{1,64}$/),siteName:z.string().min(1).max(100),details:z.string().trim().min(10).max(3000),source:z.union([z.literal(''),z.url({protocol:/^https?$/}).max(500)])}).strict();
export async function receiveCorrection(sql,raw,reviewer){
 const event=correctionEvent.parse(raw);
 if(!/^0x[a-f0-9]{40}$/.test(reviewer||''))throw fail('Correction reviewer is not configured.',503);
 const digest=createHash('sha256').update(JSON.stringify(event)).digest('hex');
 const w=correctionWorkflow;
 const run={status:'running',name:`${w.name}: ${event.siteName}`,kind:'human',definitionRevision:1,correction:{...event,reviewer,approvalRequired:true},payloadHash:digest,steps:w.steps.map(s=>({...s,status:'pending'}))};
 const rows=await sql.query(`WITH ${authorityCte}, eligible AS (SELECT id,revision FROM workflow_definitions WHERE id=$3 AND status='active' AND document->>'control'='hub' AND document->>'kind'='human' AND document->'steps'=$8::jsonb FOR SHARE), inserted AS (
 INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document) SELECT $4::uuid,$3,'service:index-corrections',$5::uuid,jsonb_set($6::jsonb,'{definitionRevision}',to_jsonb(eligible.revision)) FROM authority,eligible
 ON CONFLICT(actor,operation_id) DO NOTHING RETURNING id), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id,run_id) SELECT $7::uuid,'service:index-corrections','correction.received',$3,id FROM inserted) SELECT id FROM inserted`,[reviewer,'workflow.execute',w.id,randomUUID(),event.submissionId,JSON.stringify(run),randomUUID(),JSON.stringify(w.steps)]);
 if(rows.length)return {runId:rows[0].id};
 // A retry never recreates or resets a cancelled/completed run.
 const old=await sql.query("SELECT id,document->>'payloadHash' hash FROM workflow_runs WHERE actor='service:index-corrections' AND operation_id=$1::uuid AND workflow_id=$2",[event.submissionId,w.id]);
 if(old.length){if(old[0].hash!==digest)throw fail('Correction reference reused with different content.',409);return {runId:old[0].id,replayed:true};}
 throw fail('Correction review is paused or current reviewer authority is unavailable.',409);
}
export function assertCorrectionApproval(run,actor,action,index){
 if(run.correction && action==='complete' && index===2 && actor!==run.correction.reviewer)throw fail('Only the assigned reviewer can approve publication. Sign in with the assigned Ethereum wallet.',403);
}
