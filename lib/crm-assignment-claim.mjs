import {createHash} from 'node:crypto';
import {z} from 'zod';
import {canonical} from './device-roles-proof.mjs';
import {deviceCall,deviceWorkerEnabled} from './device-worker.mjs';

const fail=(message,status)=>Object.assign(Error(message),{status});
export const crmAssignment=z.strictObject({
 assignmentId:z.uuid(),taskId:z.uuid(),taskRevision:z.int().positive(),projectId:z.uuid(),
 workflowId:z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),workflowRevision:z.int().positive(),
 principal:z.string().regex(/^agent:[a-f0-9-]{36}$/)
});
const request=z.strictObject({assignment:crmAssignment});
const headersSchema=z.object({
 'idempotency-key':z.uuid(),'x-bittrees-connection-id':z.uuid(),
 'x-bittrees-roles-decision':z.string().regex(/^[A-Za-z0-9_-]{1,16384}$/)
});
export const crmAssignmentClaimEnabled=(env=process.env)=>
 env.WORKFLOW_CRM_ASSIGNMENT_CLAIM_ENABLED==='1'&&deviceWorkerEnabled(env);

export async function claimCrmAssignment(sql,assignmentId,headers,raw,options){
 if(Object.hasOwn(headers,'cookie')||Object.hasOwn(headers,'origin'))throw fail('Use the protected assignment transport.',403);
 if(!raw||Buffer.byteLength(typeof raw==='string'?raw:JSON.stringify(raw))>4096)throw fail('Invalid assignment request size.',413);
 let assignment,proof,connectionId,operationId;
 try{
  ({assignment}=request.parse(typeof raw==='string'?JSON.parse(raw):raw));
  const parsed=headersSchema.parse(headers);
  connectionId=parsed['x-bittrees-connection-id'];
  operationId=parsed['idempotency-key'];
  proof=JSON.parse(Buffer.from(parsed['x-bittrees-roles-decision'],'base64url').toString('utf8'));
 }catch{throw fail('Invalid assignment claim request.',400);}
 if(assignment.assignmentId!==assignmentId)throw fail('Assignment path mismatch.',409);
 const assignmentDigest=createHash('sha256').update(canonical(assignment)).digest('hex');
 const result=await deviceCall(sql,headers,{operation:'claim',
  arguments:{connectionId,workflowId:assignment.workflowId,operationId,assignmentDigest},
  decision:proof},{...options,assignment});
 if(!result.job)throw fail('No current run matches this assignment.',409);
 return {assignmentDigest,runId:result.job.runId,leaseId:result.job.leaseId,expiresAt:new Date(result.job.leaseUntil).getTime()};
}
