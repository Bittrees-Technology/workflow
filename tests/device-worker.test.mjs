import test from 'node:test';import assert from 'node:assert/strict';import {PGlite} from '@electric-sql/pglite';import {readFileSync} from 'node:fs';import {randomUUID,generateKeyPairSync,sign,createHash} from 'node:crypto';
import {grantDevice,startDeviceRun,deviceCall,deviceWorkerEnabled} from '../lib/device-worker.mjs';
import {canonical,decisionMessage} from '../lib/device-roles-proof.mjs';
import {claimCrmAssignment,crmAssignmentClaimEnabled} from '../lib/crm-assignment-claim.mjs';
import {intakeCrmAssignment,completeCrmAssignment,crmAssignmentProofMessage} from '../lib/crm-assignment-lifecycle.mjs';
import {createHandler} from '../api/index.mjs';
test('assignment claim route stays disabled before opening storage',async()=>{
 const previous=process.env.WORKFLOW_CRM_ASSIGNMENT_CLAIM_ENABLED;
 delete process.env.WORKFLOW_CRM_ASSIGNMENT_CLAIM_ENABLED;
 try{
  let status,opened=false;
  const handler=createHandler({connect:()=>{opened=true;throw Error('Storage opened');}});
  await handler({url:'/api/task-assignments/'+randomUUID()+'/claim',method:'POST',headers:{}},
   {setHeader(){},status(code){status=code;return this;},json(){}});
  assert.equal(status,503);
  assert.equal(opened,false);
 }finally{
  if(previous!==undefined)process.env.WORKFLOW_CRM_ASSIGNMENT_CLAIM_ENABLED=previous;
 }
});
test('central device queue completes ordered steps exactly once, retains evidence and stops on revocation',async()=>{
 const db=new PGlite();try{
 await db.exec(`CREATE TABLE roles_identity_links(identity text PRIMARY KEY,profile_id uuid NOT NULL);CREATE TABLE roles_authority_head(singleton boolean PRIMARY KEY,revision integer,digest text);CREATE TABLE roles_authority_policies(digest text PRIMARY KEY,document jsonb);`);
 await db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));await db.exec(readFileSync(new URL('../sql/partnership-contract.sql',import.meta.url),'utf8'));
 const sql=(ss,...args)=>db.query(ss.reduce((s,x,i)=>s+(i?'$'+i:'')+x,''),args).then(r=>r.rows);sql.query=(q,args)=>db.query(q,args).then(r=>r.rows);
 const owner='0x'+'a'.repeat(40),principal='agent:'+randomUUID(),id=randomUUID(),token='x'.repeat(40),keys=generateKeyPairSync('ed25519'),decisionKey=keys.publicKey.export({format:'pem',type:'spki'});
 const policy={expiresAt:new Date(Date.now()+600000).toISOString(),scopes:[{id:'workflow',mode:'roles-authoritative'}],roles:[{id:'admin',scope:'workflow',authentication:'wallet',actions:['workflow.manage']}],grants:[{role:'admin',principal:owner,resources:['registry'],expiresAt:new Date(Date.now()+500000).toISOString()}],suspensions:[]};
 await db.query('INSERT INTO roles_authority_policies VALUES($1,$2)',['policy',policy]);await db.exec("INSERT INTO roles_authority_head VALUES(true,1,'policy')");
 const w={id:'local-test',revision:1,name:'Two step local workflow',adapter:'local-ai',steps:[{title:'Draft',description:'Write the word ready.',mode:'automated'},{title:'Follow up',description:'Write the word complete.',mode:'automated'}]};
 await sql`INSERT INTO workflow_definitions(id,document) VALUES(${w.id},${JSON.stringify(w)}::jsonb)`;
 await grantDevice(sql,owner,{id,principal,tenant:'t',workspace:'w',workflowId:w.id,label:'Test Mac',expiresAt:null,confirmed:true});
 const start={operationId:randomUUID(),connectionId:id},run=await startDeviceRun(sql,owner,w,start);
 assert.equal((await startDeviceRun(sql,owner,w,start)).id,run.id);
 const args=()=>({connectionId:id,workflowId:w.id,operationId:randomUUID()});
 const envelope=(operation,a)=>{
 const request={version:1,source:'mcp.bittrees.org',audience:'https://roles.bittrees.org/api/authority/mcp-decision',requestId:randomUUID(),principal,credentialId:'c'.repeat(64),delegationId:randomUUID(),tenant:'t',workspace:'w',project:'workflow',resource:'workflow:'+w.id,action:'workflow:'+operation,operationId:a.operationId,stage:'execute',parametersDigest:createHash('sha256').update(canonical({tool:'workflow_'+operation,arguments:a})).digest('hex'),issuedAt:Date.now()};
 const signedAt=Date.now(),decision={version:1,issuer:'https://roles.bittrees.org',audience:'https://mcp.bittrees.org',request,allowed:true,requiresSourceAuthorization:true,checkedAt:signedAt,expiresAt:signedAt+5000};
 return {operation,arguments:a,decision:{decision,signature:sign(null,Buffer.from(decisionMessage(decision)),keys.privateKey).toString('base64')}};
 };
 const call=(op,a)=>deviceCall(sql,{authorization:'Bearer '+token},envelope(op,a),{token,decisionKey,refreshAuthority:async()=>{}});
 const ca=args(),first=await call('claim',ca);assert.equal(first.job.stepIndex,0);
 const replay=await call('claim',ca);assert.equal(replay.job.leaseId,first.job.leaseId);assert.equal(String(replay.job.leaseUntil),String(first.job.leaseUntil));
 const [beforeAttempts]=await sql`SELECT attempts FROM workflow_device_jobs WHERE id=${first.job.id}::uuid`;assert.equal(beforeAttempts.attempts,1);
 assert.equal((await call('claim',args())).job,null);
 const evidence={model:'fixture',modelDigest:'fixture-digest',inputHash:first.job.inputHash,output:'ready'};
 const done={...args(),jobId:first.job.id,leaseId:first.job.leaseId,evidence};
 assert.equal((await call('complete',done)).followUpQueued,true);
 const successors=await sql`SELECT connection_id FROM workflow_device_jobs WHERE run_id=${run.id}::uuid AND step_index=1`;
 assert.deepEqual(successors,[{connection_id:id}],'Generic completion queues one follow-up on the completing connection');
 assert.equal((await call('complete',{...done,operationId:randomUUID()})).replayed,true);
 await assert.rejects(call('complete',{...done,operationId:randomUUID(),evidence:{...evidence,output:'changed'}}));
 const secondArgs=args(),second=await call('claim',secondArgs);assert.equal(second.job.stepIndex,1);
 await sql`UPDATE workflow_device_jobs SET lease_until=now()-interval '1 second' WHERE id=${second.job.id}::uuid`;
 assert.equal((await call('claim',secondArgs)).job,null,'an expired claim cannot be revived by replay');
 const replacement=await call('claim',args());assert.equal(replacement.job.id,second.job.id);assert.notEqual(replacement.job.leaseId,second.job.leaseId);
 await assert.rejects(call('complete',{...args(),jobId:second.job.id,leaseId:second.job.leaseId,evidence:{...evidence,inputHash:second.job.inputHash,output:'stale'}}));
 await sql`UPDATE workflow_device_jobs SET attempts=5 WHERE id=${replacement.job.id}::uuid`;
 const [lastClaim]=await sql`SELECT claim_operation FROM workflow_device_jobs WHERE id=${replacement.job.id}::uuid`;
 assert.equal((await call('claim',{...args(),operationId:lastClaim.claim_operation})).job.leaseId,replacement.job.leaseId,'live final-attempt replay remains idempotent');
 await sql`UPDATE workflow_device_jobs SET lease_until=now()-interval '1 second' WHERE id=${replacement.job.id}::uuid`;
 assert.equal((await call('claim',args())).job,null,'five unique attempts exhaust the job');
 const assignment={assignmentId:randomUUID(),taskId:randomUUID(),taskRevision:1,projectId:randomUUID(),workflowId:w.id,workflowRevision:1,principal};
 const assignmentDigest=createHash('sha256').update(canonical(assignment)).digest('hex');
 const linked=await startDeviceRun(sql,owner,w,{...start,operationId:randomUUID()});
 await sql`UPDATE workflow_runs SET document=document||${JSON.stringify({crmAssignmentDigest:assignmentDigest})}::jsonb WHERE id=${linked.id}::uuid`;
 const claimArgs={...args(),assignmentDigest};
 const restHeaders=(a)=>({authorization:'Bearer '+token,'idempotency-key':a.operationId,'x-bittrees-connection-id':id,'x-bittrees-roles-decision':Buffer.from(JSON.stringify(envelope('claim',a).decision)).toString('base64url')});
 const options={token,decisionKey,refreshAuthority:async()=>{}};
 const restClaim=(a=claimArgs,body=assignment,headers=restHeaders(a))=>claimCrmAssignment(sql,assignment.assignmentId,headers,{assignment:body},options);
 assert.equal(crmAssignmentClaimEnabled({}),false);
 assert.equal((await call('claim',args())).job,null,'ordinary workers cannot claim linked assignments');
 await assert.rejects(call('claim',claimArgs),/scope mismatch/);
 await assert.rejects(restClaim(claimArgs,{...assignment,taskRevision:2}),/does not match/);
 await assert.rejects(restClaim(claimArgs,assignment,{...restHeaders(claimArgs),origin:''}),/protected assignment transport/);
 const assigned=await restClaim();assert.equal(assigned.runId,linked.id);
 assert.deepEqual(await restClaim(),assigned);
 const [linkedJob]=await sql`SELECT id FROM workflow_device_jobs WHERE run_id=${linked.id}::uuid`;
 await assert.rejects(call('renew',{...args(),jobId:linkedJob.id,leaseId:assigned.leaseId}));
 await assert.rejects(call('complete',{...args(),jobId:linkedJob.id,leaseId:assigned.leaseId,evidence}));
 await sql`UPDATE workflow_device_jobs SET lease_until=now()-interval '1 second' WHERE id=${linkedJob.id}::uuid`;
 await assert.rejects(restClaim({...claimArgs,operationId:randomUUID()}),/No current run/);
 const crmKeys=generateKeyPairSync('ed25519');
 const lifecycleOptions={...options,crmKey:crmKeys.publicKey.export({format:'pem',type:'spki'})};
 const single={...w,id:'crm-single',steps:[w.steps[0]]},singleConnection=randomUUID();
 await sql`INSERT INTO workflow_definitions(id,document) VALUES(${single.id},${JSON.stringify(single)}::jsonb)`;
 await grantDevice(sql,owner,{id:singleConnection,principal,tenant:'t',workspace:'w',workflowId:single.id,label:'Test CRM Mac',expiresAt:null,confirmed:true});
 const crmAssignment={...assignment,assignmentId:randomUUID(),workflowId:single.id};
 const crmDigest=createHash('sha256').update(canonical(crmAssignment)).digest('hex');
 const encoded=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
 const crmHeader=(fields,signer=crmKeys.privateKey)=>{
  const issuedAt=Date.now(),proof={version:1,issuer:'https://crm.bittrees.org',audience:'https://workflow.bittrees.org',
   assignmentDigest:crmDigest,connectionId:singleConnection,issuedAt,expiresAt:issuedAt+20000,...fields};
  return {'x-bittrees-crm-proof':encoded({proof,signature:sign(null,Buffer.from(crmAssignmentProofMessage(proof)),signer).toString('base64')})};
 };
 const intake=(headers=crmHeader({kind:'assignment'}),value=crmAssignment)=>
  intakeCrmAssignment(sql,value.assignmentId,{authorization:'Bearer '+token,...headers},{assignment:value},lifecycleOptions);
 await assert.rejects(intake(crmHeader({kind:'assignment'},keys.privateKey)),/proof rejected/);
 const [firstIntake,secondIntake]=await Promise.all([intake(),intake()]);
 assert.equal(firstIntake.runId,secondIntake.runId);
 assert.equal([firstIntake,secondIntake].filter(x=>!x.replayed).length,1);
 const [intakeJobs]=await sql`SELECT count(*)::int AS n FROM workflow_device_jobs WHERE run_id=${firstIntake.runId}::uuid`;
 assert.equal(intakeJobs.n,1);
 const changedAssignment={...crmAssignment,taskRevision:2};
 await assert.rejects(intake(crmHeader({kind:'assignment',assignmentDigest:createHash('sha256').update(canonical(changedAssignment)).digest('hex')}),changedAssignment),/changed/);
 const roles=(workflow,action,operationId,tool,args)=>{
  const issuedAt=Date.now();
  const request={version:1,source:'mcp.bittrees.org',audience:'https://roles.bittrees.org/api/authority/mcp-decision',
   requestId:randomUUID(),principal,credentialId:'c'.repeat(64),delegationId:randomUUID(),tenant:'t',workspace:'w',
   project:'workflow',resource:'workflow:'+workflow,action,operationId,stage:'execute',issuedAt,
   parametersDigest:createHash('sha256').update(canonical({tool,arguments:args})).digest('hex')};
  const decision={version:1,issuer:'https://roles.bittrees.org',audience:'https://mcp.bittrees.org',request,allowed:true,requiresSourceAuthorization:true,checkedAt:issuedAt,expiresAt:issuedAt+5000};
  return encoded({decision,signature:sign(null,Buffer.from(decisionMessage(decision)),keys.privateKey).toString('base64')});
 };
 const claimId=randomUUID();
 const lease=await claimCrmAssignment(sql,crmAssignment.assignmentId,{
  authorization:'Bearer '+token,'idempotency-key':claimId,'x-bittrees-connection-id':singleConnection,
  'x-bittrees-roles-decision':roles(single.id,'workflow:claim',claimId,'workflow_claim',{connectionId:singleConnection,workflowId:single.id,operationId:claimId,assignmentDigest:crmDigest})
 },{assignment:crmAssignment},options);
 const crmOperationId=randomUUID(),operationId=randomUUID(),resultDigest='b'.repeat(64);
 const complete=(method='PUT',digestOverride=resultDigest,signer=crmKeys.privateKey)=>{
  const fields={runId:lease.runId,leaseId:lease.leaseId,crmOperationId,resultDigest};
  return completeCrmAssignment(sql,lease.runId,operationId,method,{
   authorization:'Bearer '+token,'idempotency-key':operationId,...crmHeader({kind:'result-receipt',...fields},signer),
   'x-bittrees-roles-decision':roles(single.id,'workflow:complete',operationId,'workflow_crm_completion',
    {...fields,operationId,method,connectionId:singleConnection,assignmentDigest:crmDigest})
  },{assignment:crmAssignment,claim:lease,crmOperationId,resultDigest:digestOverride},lifecycleOptions);
 };
 await assert.rejects(complete('GET'),/changed/);
 await assert.rejects(complete('PUT','a'.repeat(64)),/receipt mismatch/);
 await assert.rejects(complete('PUT',resultDigest,keys.privateKey),/proof rejected/);
 assert.deepEqual(await complete(),{operationId,resultDigest});
 assert.deepEqual(await complete('GET'),{operationId,resultDigest});
 assert.deepEqual(await complete(),{operationId,resultDigest});
 const [doneRun]=await sql`SELECT document,revision FROM workflow_runs WHERE id=${lease.runId}::uuid`;
 assert.equal(doneRun.document.status,'completed');assert.equal(doneRun.revision,2);
 await sql`UPDATE workflow_devices SET revoked_at=now() WHERE id=${singleConnection}::uuid`;
 await assert.rejects(complete('GET'),/changed/);
 await sql`UPDATE workflow_devices SET revoked_at=now() WHERE id=${id}::uuid`;
 await assert.rejects(restClaim(),/Authority changed/);
 await assert.rejects(call('complete',{...args(),jobId:second.job.id,leaseId:second.job.leaseId,evidence:{...evidence,inputHash:second.job.inputHash,output:'complete'}}));
 const [r]=await sql`SELECT document FROM workflow_runs WHERE id=${run.id}::uuid`;assert.equal(r.document.status,'running');
 const [count]=await sql`SELECT count(*)::int AS n FROM workflow_device_jobs`;assert.equal(count.n,4);
 }finally{await db.close();}
});

 test('device runtime is opt-in and requires both server credentials',()=>{
 const valid={WORKFLOW_DEVICE_WORKER_ENABLED:'1',WORKFLOW_MCP_DEVICE_TOKEN:'x'.repeat(40),ROLES_MCP_DECISION_PUBLIC_KEY:'configured'};
 assert.equal(deviceWorkerEnabled({}),false);assert.equal(deviceWorkerEnabled(valid),true);
 for(const key of Object.keys(valid))assert.equal(deviceWorkerEnabled({...valid,[key]:''}),false);
 });
 test('malformed gateway tokens and invalid proofs fail before database or authority calls',async()=>{
 const sql=()=>{throw Error('unexpected SQL')};sql.query=sql;
 for(const headers of [{authorization:'Bearer '+'é'.repeat(40)},{authorization:'Bearer '+'x'.repeat(40),origin:'https://untrusted.example'},{authorization:'Bearer '+'x'.repeat(40),cookie:'browser=1'}]){
 await assert.rejects(deviceCall(sql,headers,{}, {token:'x'.repeat(40)}),error=>error.status===401);
 }
 const args={connectionId:randomUUID(),workflowId:'test',operationId:randomUUID()};
 await assert.rejects(deviceCall(sql,{authorization:'Bearer '+'x'.repeat(40)},{operation:'claim',arguments:args,decision:{}},{token:'x'.repeat(40)}),error=>error.status===403);
 });

test('additive device migration preserves legacy sessions and is repeatable without activation',async()=>{
 const db=new PGlite();try{await db.exec(`CREATE TABLE workflow_definitions(id text PRIMARY KEY);CREATE TABLE workflow_runs(id uuid PRIMARY KEY);CREATE TABLE workflow_sessions(hash text PRIMARY KEY,identity text NOT NULL,expires_at timestamptz NOT NULL);INSERT INTO workflow_sessions VALUES('legacy','owner@example.invalid','2030-01-01T00:00:00Z');`);
 const before=(await db.query('SELECT hash,identity,expires_at FROM workflow_sessions')).rows;
 const migration=readFileSync(new URL('../migrations/002-device-worker.sql',import.meta.url),'utf8');await db.exec(migration);await db.exec(migration);
 assert.deepEqual((await db.query('SELECT hash,identity,expires_at FROM workflow_sessions')).rows,before);assert.equal((await db.query('SELECT authenticated_at FROM workflow_sessions')).rows[0].authenticated_at,null);
 for(const table of ['workflow_devices','workflow_device_jobs','workflow_device_proofs'])assert.equal((await db.query('SELECT count(*)::int AS n FROM '+table)).rows[0].n,0);
 }finally{await db.close();}
});
