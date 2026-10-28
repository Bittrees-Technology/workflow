import {randomUUID,sign} from 'node:crypto';
import {PERSONAL_WORKFLOW_ENDPOINT,validatePersonalWorkflowRequest,personalWorkflowRequestMessage,verifyPersonalWorkflowDecision} from '../shared/personal-workflow-authority.mjs';

// The identity is taken only from this app's validated HttpOnly session.
export async function readScopedAuthority(identity,input,{env=process.env,fetcher=fetch,now=Date.now}={}){
 const unavailable=()=>Object.assign(Error('Personal workflow authority is temporarily unavailable.'),{status:503});
 if(!env.ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY||!env.ROLES_ECOSYSTEM_DECISION_PUBLIC_KEY)throw unavailable();
 const issuedAt=now();
 const request={version:1,source:'workflow.bittrees.org',audience:PERSONAL_WORKFLOW_ENDPOINT,identity:{kind:/^0x[a-f0-9]{40}$/.test(identity)?'wallet':'email',value:identity},...input,issuedAt,requestId:randomUUID()};
 validatePersonalWorkflowRequest(request,issuedAt);
 const signature=sign(null,Buffer.from(personalWorkflowRequestMessage(request)),env.ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY).toString('base64');
 const response=await fetcher(PERSONAL_WORKFLOW_ENDPOINT,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({request,signature}),cache:'no-store',redirect:'error',signal:AbortSignal.timeout(12000)});
 if(!response.ok)throw unavailable();
 try{return verifyPersonalWorkflowDecision(await response.json(),request,env.ROLES_ECOSYSTEM_DECISION_PUBLIC_KEY,now());}catch{throw unavailable();}
}
