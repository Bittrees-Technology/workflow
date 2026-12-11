import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {authorityCte} from './storage.mjs';
import {digest} from './work-contract.mjs';
import {fail} from './model.mjs';

export const workAdmissionEnabled=(env=process.env)=>env.WORKFLOW_WORK_ADMISSION_ENABLED==='1';
const admission=z.object({
 runId:z.uuid(),workflowId:z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),workflowRevision:z.number().int().positive(),
 workId:z.uuid(),workRevision:z.number().int().positive(),connectionId:z.uuid(),
 principal:z.string().regex(/^agent:[a-f0-9-]{36}$/),tenant:z.string().min(1).max(128).refine(v=>!v.includes('*')),workspace:z.string().min(1).max(128).refine(v=>!v.includes('*')),
 approvedAt:z.iso.datetime(),expiresAt:z.iso.datetime(),confirmed:z.literal(true)
}).strict();

// Owner is supplied by the authenticated host, never by the request. This port
// queues only; it neither grants a device nor enables the worker or a scheduler.
export async function admitWorkRun(sql,owner,input,{enabled=workAdmissionEnabled(),now=Date.now()}={}){
 if(!enabled)throw fail('Not found.',404);
 const v=admission.parse(input),approved=Date.parse(v.approvedAt),expires=Date.parse(v.expiresAt);
 if(approved>now||expires<=now||expires<=approved||expires-approved>86400000)throw fail('A current finite reviewed approval of at most 24 hours is required.',409);
 const binding={version:1,owner,...v},fingerprint=digest(binding);
 try{
  const [row]=await sql.query(`WITH ${authorityCte}
   SELECT workflow_admit_work_run($4::jsonb,$5,$6::uuid,expires_at) AS admission FROM authority`,
  [owner,'workflow.execute',v.workflowId,binding,fingerprint,randomUUID()]);
  if(!row)throw fail('Current owner execution authority is required.',403);
  return row.admission;
 }catch(error){
  if(['23505','23514'].includes(error.code))throw fail('Reviewed work, device, approval or workflow binding changed.',409);
  throw error;
 }
}

// A work event is not execution permission. Enforce the reviewed binding again
// at every protected claim/renew/complete, including after a row-lock wait. CRM
// assignment runs retain their independent existing authorization path.
export const workDeviceGuard=`AND (NOT (r.document ? 'workId') OR r.document ? 'crmAssignmentDigest' OR (
 j.step_index=0 AND jsonb_array_length(r.document->'steps')=1
 AND r.document->'workDeviceAdmission'->>'runId'=r.id::text
 AND r.document->'workDeviceAdmission'->>'workflowId'=r.workflow_id
 AND (r.document->'workDeviceAdmission'->>'workflowRevision')::int=w.revision
 AND r.document->'workDeviceAdmission'->>'workId'=r.document->>'workId'
 AND r.document->'workDeviceAdmission'->>'workRevision'=r.document->>'workRevision'
 AND r.document->'workDeviceAdmission'->>'connectionId'=$4::text
 AND r.document->'workDeviceAdmission'->>'principal'=$5
 AND r.document->'workDeviceAdmission'->>'owner'=$1
 AND r.document->'workDeviceAdmission'->>'tenant'=$8
 AND r.document->'workDeviceAdmission'->>'workspace'=$9
 AND (r.document->'workDeviceAdmission'->>'approvedAt')::timestamptz<=clock_timestamp()
 AND (r.document->'workDeviceAdmission'->>'expiresAt')::timestamptz>clock_timestamp()
 AND (r.document->>'workExpiresAt' IS NULL OR (r.document->>'workExpiresAt')::timestamptz>clock_timestamp())
))`;

// Cap the deadline carried through row locks, not just the pre-lock predicate.
export const workDeviceDeadline=`LEAST(s.expires_at,CASE WHEN r.document ? 'workId' AND NOT (r.document ? 'crmAssignmentDigest') THEN
 LEAST((r.document->'workDeviceAdmission'->>'expiresAt')::timestamptz,(r.document->>'workExpiresAt')::timestamptz) ELSE s.expires_at END)`;
