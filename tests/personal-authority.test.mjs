import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {readScopedAuthority} from '../adapters/personal-authority.mjs';
import {PERSONAL_WORKFLOW_ENDPOINT,personalWorkflowRequestMessage,personalWorkflowDecisionMessage,verifyPersonalWorkflowSignature} from '../shared/personal-workflow-authority.mjs';

const pair=()=>{const p=generateKeyPairSync('ed25519');return {private:p.privateKey.export({type:'pkcs8',format:'pem'}),public:p.publicKey.export({type:'spki',format:'pem'})};};
const source=pair(),issuer=pair(),other=pair(),now=Date.now();
const env={ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY:source.private,ROLES_ECOSYSTEM_DECISION_PUBLIC_KEY:issuer.public};
const scopeId='scope:'+'a'.repeat(64),identity='role-holder@example.org';
const input={action:'create',project:'crm',scopeId,workflowId:null,operationId:randomUUID(),parametersDigest:'b'.repeat(64)};
let tamper=null;
const fetcher=async(url,options)=>{
 assert.equal(url,PERSONAL_WORKFLOW_ENDPOINT);assert.equal(options.redirect,'error');assert.equal(options.cache,'no-store');
 const envelope=JSON.parse(options.body),q=envelope.request;assert.ok(verifyPersonalWorkflowSignature(personalWorkflowRequestMessage(q),envelope.signature,source.public));
 assert.deepEqual(q.identity,{kind:'email',value:identity});
 const d={version:1,issuer:'https://roles.bittrees.org',audience:'workflow.bittrees.org',identity:q.identity,request:q,authoritative:true,allowed:true,reason:'current-role',checkedAt:now,expiresAt:now+4900,policyDigest:'c'.repeat(64),scopes:[{id:scopeId,project:'crm',roleId:'ecosystem.crm.researcher',name:'Researcher',expiresAt:now+4900,provenance:[{source:'policy',action:'role.researcher',resource:'project:crm'}]}],ownerOnly:true,grantsSourceAuthority:false,schedulesAllowed:false,executionAdapters:['human','roles-health']};
 if(tamper)tamper(d);
 const signature=sign(null,Buffer.from(personalWorkflowDecisionMessage(d)),issuer.private).toString('base64');
 return {ok:true,json:async()=>({decision:d,signature})};
};
test('server signs the real session identity and verifies the exact current role decision',async()=>{const d=await readScopedAuthority(identity,input,{env,fetcher,now:()=>now});assert.equal(d.allowed,true);assert.equal(d.scopes[0].project,'crm');});
test('response substitutions, extra authority and overlong or expired scopes are rejected',async()=>{
 for(const change of [d=>d.identity.value='another@example.org',d=>d.request={...d.request,parametersDigest:'d'.repeat(64)},d=>d.request={...d.request,operationId:randomUUID()},d=>d.scopes[0].project='wallet',d=>d.grantsSourceAuthority=true,d=>d.schedulesAllowed=true,d=>d.ownerOnly=false,d=>d.scopes[0].expiresAt=now+6000,d=>d.expiresAt=now-1,d=>d.executionAdapters.push('arbitrary-shell')]){
  tamper=change;try{await assert.rejects(readScopedAuthority(identity,input,{env,fetcher,now:()=>now}),e=>e.status===503);}finally{tamper=null;}
 }
});
test('a signature from another key and a missing authority configuration fail closed',async()=>{
 await assert.rejects(readScopedAuthority(identity,input,{env:{...env,ROLES_ECOSYSTEM_DECISION_PUBLIC_KEY:other.public},fetcher,now:()=>now}),e=>e.status===503);
 await assert.rejects(readScopedAuthority(identity,input,{env:{},fetcher,now:()=>now}),e=>e.status===503);
});
test('valid signed policy-pending denials are preserved for the UI without creating scopes',async()=>{
 tamper=d=>{d.allowed=false;d.authoritative=false;d.reason='policy-pending';d.scopes=[];};
 try{const d=await readScopedAuthority(identity,input,{env,fetcher,now:()=>now});assert.equal(d.allowed,false);assert.equal(d.reason,'policy-pending');assert.deepEqual(d.scopes,[]);}finally{tamper=null;}
});
const nativeScope=d=>Object.assign(d.scopes[0],{roleId:'native.crm.workspace.viewer',name:'CRM workspace viewer · opaque-ref',provenance:[{source:'native-app',action:'workflow.personal.qualify',resource:'workspace:'+'a'.repeat(64)+':membership:'+'b'.repeat(64)+':restrictions:'+'c'.repeat(64)}]});
test('a verified native workspace role qualifies only for the same bounded owner workflow capabilities',async()=>{
 tamper=nativeScope;
 try{
  const d=await readScopedAuthority(identity,input,{env,fetcher,now:()=>now});assert.equal(d.allowed,true);assert.equal(d.scopes[0].roleId,'native.crm.workspace.viewer');
  assert.equal(d.ownerOnly,true);assert.equal(d.grantsSourceAuthority,false);assert.equal(d.schedulesAllowed,false);assert.deepEqual(d.executionAdapters,['human','roles-health']);
 }finally{tamper=null;}
});
test('signed native provenance cannot substitute another project, role or source capability',async()=>{
 for(const change of [s=>s.roleId='native.autonote.workspace.viewer',s=>s.roleId='native.crm.workspace.superadmin',s=>s.provenance[0].action='crm.records.write',s=>s.provenance[0].resource='workspace:private-name',s=>s.provenance[0].source='observed-role-feed']){
  tamper=d=>{nativeScope(d);change(d.scopes[0]);};
  try{await assert.rejects(readScopedAuthority(identity,input,{env,fetcher,now:()=>now}),e=>e.status===503);}finally{tamper=null;}
 }
});
