import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {randomUUID,createHash,sign} from 'node:crypto';
import {fixture,keys} from './work-items.mjs';
import {createHandler} from '../../api/index.mjs';
import {grantDevice,deviceCall} from '../../lib/device-worker.mjs';
import {admitWorkRun} from '../../lib/work-admission.mjs';
import {canonical,decisionMessage} from '../../lib/device-roles-proof.mjs';

export async function admissionFixture(t){
 const f=await fixture(t),owner='0x'+'a'.repeat(40),principal='agent:'+randomUUID(),connectionId=randomUUID(),roles=keys(),token='fixture-'+randomUUID();
 const sql=(parts,...args)=>sql.query(parts.reduce((q,p,i)=>q+(i?'$'+i:'')+p,''),args);sql.query=f.sql.query;
 await f.db.exec(readFileSync(new URL('../../migrations/007-work-device-admission.sql',import.meta.url),'utf8'));
 await f.db.exec(readFileSync(new URL('../../migrations/007-work-device-admission.sql',import.meta.url),'utf8'));
 // The authority refresh reads the policy and council before admitting work.
 await f.db.exec(`CREATE TABLE roles_identity_links(identity text PRIMARY KEY,profile_id uuid);
  CREATE VIEW roles_authority_policies AS SELECT * FROM fixture_policy;
  CREATE TABLE roles_partnership_councils(document jsonb);`);
 f.policy.roles.push({id:'owner',scope:'workflow',authentication:'wallet',actions:['workflow.execute']});
 f.policy.grants.push({role:'owner',principal:owner,resources:['fixture-work'],expiresAt:f.policy.expiresAt});f.policy.suspensions=[];
 await sql.query('UPDATE fixture_policy SET document=$1',[f.policy]);await sql.query("INSERT INTO roles_authority_head VALUES(true,'fixture')");
 await grantDevice(sql,owner,{id:connectionId,principal,workflowId:'fixture-work',tenant:'fixture-tenant',workspace:'fixture-workspace',label:'Disposable only',expiresAt:f.policy.expiresAt,confirmed:true});
 const saved={DATABASE_URL:process.env.DATABASE_URL,WORKFLOW_WORK_ADMISSION_ENABLED:process.env.WORKFLOW_WORK_ADMISSION_ENABLED,WORKFLOW_DEVICE_WORKER_ENABLED:process.env.WORKFLOW_DEVICE_WORKER_ENABLED};
 Object.assign(process.env,{DATABASE_URL:'fixture-only',WORKFLOW_WORK_ADMISSION_ENABLED:'1',WORKFLOW_DEVICE_WORKER_ENABLED:'0'});
 t.after(()=>{for(const [k,v] of Object.entries(saved))if(v===undefined)delete process.env[k];else process.env[k]=v;});
 const session=randomUUID();await sql.query("INSERT INTO workflow_sessions(hash,identity,expires_at,authenticated_at) VALUES($1,$2,now()+interval '10 minutes',clock_timestamp())",[createHash('sha256').update(session).digest('hex'),owner]);
 const handler=()=>createHandler({connect:()=>sql,connectAuthority:()=>sql,readAdministration:async()=>null,reportFailure:r=>t.diagnostic(JSON.stringify(r))});
 let http=handler();
 const route=async(body,headers={},path='work-runs/admit')=>{
  let status,data;await http({url:'/api/'+path,method:'POST',headers:{origin:'https://workflow.bittrees.org',cookie:'__Host-workflow='+session,...headers},body},
   {setHeader(){},status(s){status=s;return this;},json(d){data=d;}});return {status,data};
 };
 const fresh=async()=>{
  f.item.workId=randomUUID();const response=await f.call(f.packet());assert.equal(response.status,200,JSON.stringify(response));
  return {runId:response.data.runId,workflowId:'fixture-work',workflowRevision:1,workId:f.item.workId,workRevision:f.item.revision,connectionId,principal,
   tenant:'fixture-tenant',workspace:'fixture-workspace',approvedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString(),confirmed:true};
 };
 const admit=v=>admitWorkRun(sql,owner,v);
 const call=(operation,a)=>{
  const now=Date.now(),request={version:1,source:'mcp.bittrees.org',audience:'https://roles.bittrees.org/api/authority/mcp-decision',requestId:randomUUID(),principal,credentialId:'c'.repeat(64),delegationId:randomUUID(),tenant:'fixture-tenant',workspace:'fixture-workspace',project:'workflow',resource:'workflow:fixture-work',action:'workflow:'+operation,operationId:a.operationId,stage:'execute',parametersDigest:createHash('sha256').update(canonical({tool:'workflow_'+operation,arguments:a})).digest('hex'),issuedAt:now};
  const decision={version:1,issuer:'https://roles.bittrees.org',audience:'https://mcp.bittrees.org',request,allowed:true,requiresSourceAuthorization:true,checkedAt:now,expiresAt:now+5000};
  return deviceCall(sql,{authorization:'Bearer '+token},{operation,arguments:a,decision:{decision,signature:sign(null,Buffer.from(decisionMessage(decision)),roles.private).toString('base64')}},
   {token,decisionKey:roles.public,refreshAuthority:async()=>{}});
 };
 const args=v=>({workflowId:v.workflowId,connectionId:v.connectionId,operationId:randomUUID()});
 return {...f,sql,owner,principal,connectionId,roles,token,session,route,restart:()=>{http=handler();},fresh,admit,call,args};
}
