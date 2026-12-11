import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,verify,createPublicKey} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {admissionFixture} from './fixtures/work-admission.mjs';
import {workAdmissionEnabled,admitWorkRun} from '../lib/work-admission.mjs';
import {emitWorkCompletion} from '../lib/work-intake.mjs';
import {workCompletion,domains,digest} from '../lib/work-contract.mjs';
import {canonical} from '../lib/device-roles-proof.mjs';

test('reviewed work admission and general completion preserve one original operation',async t=>{
 t.mock.method(globalThis,'fetch',()=>assert.fail('No network is authorized'));
 const f=await admissionFixture(t),{sql}=f;
 const jobs=runId=>sql.query('SELECT * FROM workflow_device_jobs WHERE run_id=$1',[runId]);
 await t.test('disabled preparation port opens no storage',async()=>{
  assert.equal(workAdmissionEnabled({}),false);
  await assert.rejects(admitWorkRun({query(){assert.fail('storage opened');}},f.owner,{}, {enabled:false}),{status:404});
 });
 await t.test('authenticated owner route queues once with execution disabled; lost reply and restart recover exact job',async()=>{
  const v=await f.fresh();assert.equal(process.env.WORKFLOW_DEVICE_WORKER_ENABLED,'0');
  assert.equal((await f.route({}, {},'device/call')).status,503);
  assert.equal((await f.route(v,{cookie:''})).status,401);assert.equal((await f.route(v,{origin:'https://evil.invalid'})).status,403);
  assert.equal((await f.route({...v,owner:f.owner})).status,400);
  assert.equal((await f.route({...v,tenant:'*'})).status,400);
  await sql.query("UPDATE workflow_sessions SET authenticated_at=clock_timestamp()-interval '11 minutes'");
  assert.equal((await f.route(v)).status,403);
  await sql.query('UPDATE workflow_sessions SET authenticated_at=clock_timestamp()');
  assert.equal((await f.route(v,{},'work-runs/admit?changed=1')).status,400);
  const first=await f.route(v);assert.equal(first.status,200,JSON.stringify(first));f.restart();
  const replay=await f.route(v);assert.equal(replay.status,200,JSON.stringify(replay));assert.equal(replay.data.jobId,first.data.jobId);assert.equal(replay.data.replayed,true);
  assert.equal((await jobs(v.runId)).length,1);assert.equal((await jobs(v.runId))[0].attempts,0);
  const concurrent=await Promise.all([f.admit(v),f.admit(v)]);assert.ok(concurrent.every(x=>x.jobId===first.data.jobId));assert.equal((await jobs(v.runId)).length,1);
  const [r]=await sql.query('SELECT * FROM workflow_runs WHERE id=$1',[v.runId]);assert.equal(r.operation_id,v.runId);assert.equal(r.actor,'service:crm-work');
  await assert.rejects(f.admit({...v,expiresAt:new Date(Date.parse(v.expiresAt)+1000).toISOString()}),{status:409});
 });
 for(const [name,change] of [
  ['unknown device',v=>({...v,connectionId:randomUUID()})],['wrong principal',v=>({...v,principal:'agent:'+randomUUID()})],
  ['wrong workflow',v=>({...v,workflowId:'other'})],['wrong workflow revision',v=>({...v,workflowRevision:2})],
  ['wrong work revision',v=>({...v,workRevision:99})],['wrong work ID',v=>({...v,workId:randomUUID()})],
  ['wrong tenant',v=>({...v,tenant:'other'})],['wrong workspace',v=>({...v,workspace:'other'})],
  ['expired approval',v=>({...v,expiresAt:new Date(Date.now()-1).toISOString()})],
  ['unbounded approval',v=>({...v,expiresAt:new Date(Date.now()+90000000).toISOString()})]
 ])await t.test(name+' cannot admit a job',async()=>{
  const v=await f.fresh();await assert.rejects(f.admit(change(v)),e=>[403,409].includes(e.status));assert.equal((await jobs(v.runId)).length,0);
 });
 for(const [name,mutate,restore] of [
  ['revoked device',"UPDATE workflow_devices SET revoked_at=clock_timestamp()","UPDATE workflow_devices SET revoked_at=NULL"],
  ['expired device',"UPDATE workflow_devices SET expires_at=clock_timestamp()-interval '1 second'","UPDATE workflow_devices SET expires_at=NULL"],
  ['paused workflow',"UPDATE workflow_definitions SET status='paused'","UPDATE workflow_definitions SET status='active'"],
  ['changed definition',"UPDATE workflow_definitions SET revision=2","UPDATE workflow_definitions SET revision=1"],
  ['revoked owner',"UPDATE fixture_policy SET document=jsonb_set(document,'{suspensions}','[{\"scope\":\"workflow\",\"principal\":\""+f.owner+"\"}]')","UPDATE fixture_policy SET document=jsonb_set(document,'{suspensions}','[]')"]
 ])await t.test(name+' cannot admit or replay',async()=>{
  const v=await f.fresh();await sql.query(mutate);try{await assert.rejects(f.admit(v),e=>[403,409].includes(e.status));}finally{await sql.query(restore);}
  assert.equal((await jobs(v.runId)).length,0);
 });
 for(const state of ['running','completed','non-work','existing-job'])await t.test(state+' run cannot acquire a new job',async()=>{
  const v=await f.fresh();
  if(state==='non-work')await sql.query("UPDATE workflow_runs SET document=document-'workId' WHERE id=$1",[v.runId]);
  else if(state==='existing-job')await sql.query('INSERT INTO workflow_device_jobs(id,run_id,connection_id,step_index) VALUES($1,$2,$3,0)',[randomUUID(),v.runId,f.connectionId]);
  else if(state==='completed'){
   // A completion update without a job is itself rejected by the trigger.
   await assert.rejects(sql.query("UPDATE workflow_runs SET document=jsonb_set(document,'{status}','\"completed\"') WHERE id=$1",[v.runId]),{code:'23514'});return;
  }else await sql.query("UPDATE workflow_runs SET document=jsonb_set(document,'{status}','\"running\"') WHERE id=$1",[v.runId]);
  await assert.rejects(f.admit(v),{status:409});assert.equal((await jobs(v.runId)).length,state==='existing-job'?1:0);
 });
 for(const mismatch of ['owner','workflow'])await t.test('device with wrong '+mismatch+' cannot be admitted',async()=>{
  const v=await f.fresh(),other=randomUUID();
  if(mismatch==='workflow')await sql.query("INSERT INTO workflow_definitions(id,document) VALUES('other-fixture',$1)",[f.definition]);
  await sql.query('INSERT INTO workflow_devices(id,owner,principal,tenant,workspace,workflow_id,label) VALUES($1,$2,$3,$4,$5,$6,$7)',
   [other,mismatch==='owner'?'0x'+'b'.repeat(40):f.owner,f.principal,v.tenant,v.workspace,mismatch==='workflow'?'other-fixture':v.workflowId,'Wrong binding']);
  await assert.rejects(f.admit({...v,connectionId:other}),{status:409});assert.equal((await jobs(v.runId)).length,0);
 });
 await t.test('unreviewed multi-step work cannot implicitly queue a successor',async()=>{
  const v=await f.fresh();
  await sql.query("UPDATE workflow_definitions SET document=jsonb_set(document,'{steps}',(document->'steps')||(document->'steps')) WHERE id=$1",[v.workflowId]);
  try{await assert.rejects(f.admit(v),{status:409});assert.equal((await jobs(v.runId)).length,0);}
  finally{await sql.query("UPDATE workflow_definitions SET document=jsonb_set(document,'{steps}',jsonb_build_array(document->'steps'->0)) WHERE id=$1",[v.workflowId]);}
 });
 await t.test('wrong connection or incomplete job cannot produce a completion intent',async()=>{
  const v=await f.fresh();await f.admit(v);
  const complete=()=>sql.query("UPDATE workflow_runs SET document=jsonb_set(jsonb_set(document,'{status}','\"completed\"'),'{steps,0,status}','\"completed\"') WHERE id=$1",[v.runId]);
  await assert.rejects(complete(),{code:'23514'});
  const other=randomUUID();await sql.query('INSERT INTO workflow_devices SELECT $1,owner,principal,tenant,workspace,workflow_id,label,expires_at,revoked_at,created_at FROM workflow_devices WHERE id=$2',[other,f.connectionId]);
  await sql.query("UPDATE workflow_device_jobs SET connection_id=$2,state='completed',lease_id=$3,claim_operation=$4,completed_at=clock_timestamp(),evidence_hash=$5 WHERE run_id=$1",[v.runId,other,randomUUID(),randomUUID(),'a'.repeat(64)]);
  await assert.rejects(complete(),{code:'23514'});assert.equal((await sql.query('SELECT * FROM workflow_work_completion_outbox WHERE run_id=$1',[v.runId])).length,0);
 });
 await t.test('claim/renew/complete uses existing worker; signing interruption and restart produce one envelope',async()=>{
  // Isolate eligible work from earlier cases without selecting another device.
  await sql.query("UPDATE workflow_runs SET document=jsonb_set(document,'{status}','\"paused\"') WHERE document->>'status'='running'");
  const v=await f.fresh();await f.admit(v);const a={...f.args(v),operationId:v.runId};
  const claimed=await f.call('claim',a);assert.ok(claimed.job);assert.equal(claimed.job.runId,v.runId);
  assert.equal((await f.call('claim',a)).job.leaseId,claimed.job.leaseId);
  const bound={...f.args(v),jobId:claimed.job.id,leaseId:claimed.job.leaseId};await f.call('renew',bound);
  const evidence={model:'deterministic-fixture',modelDigest:'fixture-no-model-invocation',inputHash:claimed.job.inputHash,output:'Fictional reviewed result only'};
  const done=await f.call('complete',{...bound,evidence});assert.equal(done.runId,v.runId);assert.equal(done.followUpQueued,false);
  assert.equal((await f.call('complete',{...bound,evidence})).replayed,true);
  await assert.rejects(f.call('complete',{...bound,evidence:{...evidence,output:'tampered'}}));
  await assert.rejects(emitWorkCompletion(sql,v.runId,''),/signing unavailable/);
  const [pending]=await sql.query('SELECT * FROM workflow_work_completion_outbox WHERE run_id=$1',[v.runId]);
  assert.equal(pending.envelope,null);assert.equal(pending.tuple.resultDigest,digest(evidence));assert.equal(pending.tuple.generatorPrincipal,f.principal);
  assert.equal(pending.receipt.jobId,claimed.job.id);assert.equal(pending.receipt.connectionId,v.connectionId);assert.equal(pending.receipt.operationId,v.runId);
  assert.ok(!JSON.stringify(pending).includes(evidence.output));f.restart();
  const envelope=await emitWorkCompletion(sql,v.runId,f.workflow.private);assert.deepEqual(workCompletion.parse(envelope.event),envelope.event);assert.ok(verify(null,Buffer.from(domains.completion+canonical(envelope.event)),createPublicKey(f.workflow.public),Buffer.from(envelope.signature,'base64')));
  assert.deepEqual(await emitWorkCompletion(sql,v.runId,f.workflow.private),envelope);
  await sql.query("UPDATE workflow_runs SET document=jsonb_set(document,'{workDeviceAdmission,expiresAt}',to_jsonb((clock_timestamp()-interval '1 second')::text)) WHERE id=$1",[v.runId]);
  await assert.rejects(f.call('complete',{...bound,evidence}),{status:409},'expired admission cannot authorize completion readback');
  assert.equal((await jobs(v.runId)).length,1);assert.equal((await jobs(v.runId))[0].attempts,1);
  assert.equal((await sql.query('SELECT count(*)::int AS n FROM workflow_work_completion_outbox WHERE run_id=$1',[v.runId]))[0].n,1);
 });
 for(const [name,sqlChange,restore] of [
  ['approval expiry',"UPDATE workflow_runs SET document=jsonb_set(document,'{workDeviceAdmission,expiresAt}',to_jsonb((clock_timestamp()-interval '1 second')::text)) WHERE id=$1",null],
  ['device revocation',"UPDATE workflow_devices SET revoked_at=clock_timestamp() WHERE id=$1","UPDATE workflow_devices SET revoked_at=NULL"],
  ['workflow revocation',"UPDATE workflow_definitions SET status='paused' WHERE id=$1","UPDATE workflow_definitions SET status='active'"]
 ])await t.test(name+' prevents the next protected device effect',async()=>{
  const v=await f.fresh();await f.admit(v);
  const a={...f.args(v),operationId:v.runId},claimed=await f.call('claim',a);assert.ok(claimed.job);
  const id=name==='approval expiry'?v.runId:name==='device revocation'?v.connectionId:v.workflowId;
  await sql.query(sqlChange,[id]);
  try{
   const call=()=>f.call('claim',a);
   if(name==='approval expiry')assert.equal((await call()).job,null);else await assert.rejects(call());
   const bound={...f.args(v),jobId:claimed.job.id,leaseId:claimed.job.leaseId};
   await assert.rejects(f.call('renew',bound));
   await assert.rejects(f.call('complete',{...bound,evidence:{model:'fixture',modelDigest:'fixture',inputHash:claimed.job.inputHash,output:'Must not commit'}}));
   assert.equal((await jobs(v.runId))[0].attempts,1);assert.equal((await jobs(v.runId))[0].state,'running');
   assert.equal((await sql.query('SELECT * FROM workflow_work_completion_outbox WHERE run_id=$1',[v.runId])).length,0);
  }finally{if(restore)await sql.query(restore);await sql.query("UPDATE workflow_runs SET document=jsonb_set(document,'{status}','\"paused\"') WHERE id=$1",[v.runId]);}
 });
 await t.test('007 can be reapplied and leaves the CRM branch unchanged',async()=>{
  await f.db.exec(readFileSync(new URL('../migrations/007-work-device-admission.sql',import.meta.url),'utf8'));
  const v=await f.fresh(),source=await f.complete(v.runId);
  const [pending]=await sql.query('SELECT * FROM workflow_work_completion_outbox WHERE run_id=$1',[v.runId]);assert.deepEqual(pending.receipt,source.receipt);
  assert.equal(pending.tuple.generatorPrincipal,source.generatorPrincipal);assert.equal(pending.tuple.resultDigest,source.receipt.resultDigest);
 });
});
