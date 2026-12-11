import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,verify,createPublicKey} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {withDaoAgentFixture,requestFor,completion,decide} from './fixtures/dao-pilot-agents.mjs';
import {applyDaoAgentUpdate} from '../staging/dao-pilot/agent-assignment-rest.mjs';
import {keys} from './fixtures/work-items.mjs';
import {canonical} from '../lib/device-roles-proof.mjs';
import {domains} from '../lib/work-contract.mjs';

test('actual protected CRM completion atomically records pending evidence and recovers one signed envelope after signing interruption',async t=>{
 const network=t.mock.method(globalThis,'fetch',()=>assert.fail('Unexpected outbound request'));
 const key=keys();
 const prior={flag:process.env.WORKFLOW_WORK_INTAKE_ENABLED,key:process.env.WORKFLOW_WORK_EVENT_PRIVATE_KEY};
 process.env.WORKFLOW_WORK_INTAKE_ENABLED='1';delete process.env.WORKFLOW_WORK_EVENT_PRIVATE_KEY;
 t.after(()=>{for(const [name,value] of [['WORKFLOW_WORK_INTAKE_ENABLED',prior.flag],['WORKFLOW_WORK_EVENT_PRIVATE_KEY',prior.key]])if(value===undefined)delete process.env[name];else process.env[name]=value;});
 await withDaoAgentFixture(async({a,sql,submitPrepared,token,crmKey,decisionKey,readCurrent,keys:rolesKeys,issueCrmProof})=>{
  await sql.exec(readFileSync(new URL('../migrations/006-work-intake.sql',import.meta.url),'utf8'));
  await sql.exec(readFileSync(new URL('../migrations/007-work-device-admission.sql',import.meta.url),'utf8'));
  const run=await submitPrepared(a);
  // Only this disposable test attaches work metadata to an already-authorized
  // staged assignment. The signed intake itself never enrolls or binds a device.
  const workId=randomUUID();
  await sql`UPDATE workflow_runs SET document=document||${{workId,workRevision:2,workExpiresAt:new Date(Date.now()+60000).toISOString()}}::jsonb WHERE id=${run.runId}`;
  const invoke=(update)=>applyDaoAgentUpdate({enabled:true,route:a,update,decision:decide(rolesKeys,a,update)},
   {sql,token,crmKey,decisionKey,readCurrent,refreshAuthority:async()=>{}});
  const claim=await invoke(requestFor(a,'claim'));
  const finish=completion(issueCrmProof,a,claim);
  await assert.rejects(invoke({...finish,crmProof:'e30'}),/CRM proof/);
  assert.deepEqual(await sql`SELECT run_id FROM workflow_work_completion_outbox`,[]);
  // Source verification and SQL completion succeed, then signing is unavailable.
  // The intent and original source receipt survive this unknown HTTP outcome.
  await assert.rejects(invoke(finish),/Work completion signing unavailable/);
  const [pending]=await sql`SELECT * FROM workflow_work_completion_outbox`;
  assert.equal(pending.run_id,run.runId);assert.equal(pending.envelope,null);
  assert.equal(pending.tuple.generatorPrincipal,a.pin.principal);
  assert.equal((await sql`SELECT document FROM workflow_runs WHERE id=${run.runId}`)[0].document.status,'completed');
  process.env.WORKFLOW_WORK_EVENT_PRIVATE_KEY=key.private;
  const restored=JSON.parse(JSON.stringify(finish));restored.kind='completion';
  const recovered=await invoke(restored);
  assert.equal(recovered.effect.operationId,finish.operationId);
  await invoke(finish);
  const [outbox]=await sql`SELECT * FROM workflow_work_completion_outbox`;
  assert.equal(outbox.tuple.workId,workId);assert.equal(outbox.envelope.event.resultDigest,finish.resultDigest);
  assert.ok(verify(null,Buffer.from(domains.completion+canonical(outbox.envelope.event)),createPublicKey(key.public),Buffer.from(outbox.envelope.signature,'base64')));
  assert.equal((await sql`SELECT count(*)::int AS n FROM workflow_work_completion_outbox`)[0].n,1);
  assert.deepEqual(await sql`SELECT attempts,state FROM workflow_device_jobs WHERE run_id=${run.runId}`,[{attempts:1,state:'completed'}]);
 });
 assert.equal(network.mock.callCount(),0);
});

test('ordinary run actions cannot advance governed work and shared history conceals its private source fields',async t=>{
 const {createHandler}=await import('../api/index.mjs');
 const {createHash}=await import('node:crypto');
 const previous=process.env.DATABASE_URL;process.env.DATABASE_URL='synthetic-only';
 t.after(()=>{if(previous===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=previous;});
 await withDaoAgentFixture(async({a,sql,owner})=>{
  const session=randomUUID(),runId=randomUUID();
  await sql`INSERT INTO workflow_sessions(hash,identity,expires_at) VALUES(${createHash('sha256').update(session).digest('hex')},${owner},now()+interval '10 minutes')`;
  await sql`INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document) VALUES(${runId},${a.intake.body.assignment.workflowId},'service:crm-work',${randomUUID()},${{workId:randomUUID(),acceptanceCriteria:[{statement:'Private source criteria'}],sourceRef:{id:randomUUID()},evidence:[{digest:'a'.repeat(64)}],workOwnerId:randomUUID(),workProjectId:randomUUID(),status:'paused',steps:[{mode:'human',status:'pending'}]}}::jsonb)`;
  const handler=createHandler({connect:()=>sql,connectAuthority:()=>sql,readAdministration:async()=>null,reportFailure:r=>t.diagnostic(JSON.stringify(r))});
  for(const action of ['resume','complete']){
   let status,data;
   await handler({url:'/api/runs/update',method:'POST',headers:{origin:process.env.APP_ORIGIN||'https://workflow.bittrees.org',cookie:'__Host-workflow='+session},body:{workflowId:a.intake.body.assignment.workflowId,runId,revision:1,action,stepIndex:0,note:'Not an independent receipt'}},
    {setHeader(){},status(s){status=s;return this;},json(d){data=d;}});
   assert.equal(status,409,JSON.stringify(data));assert.match(data.error,/Governed work requires verified source/);
  }
  assert.equal((await sql`SELECT document FROM workflow_runs WHERE id=${runId}`)[0].document.status,'paused');
  assert.deepEqual(await sql`SELECT id FROM workflow_device_jobs`,[]);
  await sql`UPDATE roles_authority_policies SET document=jsonb_set(document,'{roles,0,actions}',(document->'roles'->0->'actions')||'["workflow.history.read"]'::jsonb) WHERE digest=(SELECT digest FROM roles_authority_head WHERE singleton=true)`;
  let status,data;
  await handler({url:'/api/runs',method:'GET',headers:{cookie:'__Host-workflow='+session}},
   {setHeader(){},status(s){status=s;return this;},json(d){data=d;}});
  assert.equal(status,200,JSON.stringify(data));
  const visible=data.runs.find(r=>r.id===runId);assert.ok(visible);
  for(const field of ['acceptanceCriteria','sourceRef','evidence','workOwnerId','workProjectId'])assert.equal(visible[field],undefined,field);
  assert.ok((await sql`SELECT document FROM workflow_runs WHERE id=${runId}`)[0].document.acceptanceCriteria);
 });
});
