import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,verify,createPublicKey,generateKeyPairSync} from 'node:crypto';
import {fixture,keys} from './fixtures/work-items.mjs';
import {digest,domains,signWorkPayload,workCompletion,verifyWorkEvent} from '../lib/work-contract.mjs';
import {canonical} from '../lib/device-roles-proof.mjs';
import {emitWorkCompletion} from '../lib/work-intake.mjs';

test('work endpoint is off by default and rejects wrong method, query, oversized and invalid JSON before storage',async t=>{
 const f=await fixture(t);delete process.env.WORKFLOW_WORK_INTAKE_ENABLED;
 assert.equal((await f.call(f.packet())).status,404);assert.equal(f.opens(),0);
 process.env.WORKFLOW_WORK_INTAKE_ENABLED='1';
 for(const [body,path,method,status] of [[{},'triggers/work','GET',405],[{},'triggers/work?x=1','POST',400],['x'.repeat(256001),'triggers/work','POST',413],['{','triggers/work','POST',400]])assert.equal((await f.call(body,path,method)).status,status);
 assert.equal(f.opens(),0);
});
test('strict pinned Ed25519 verification denies unsigned, unknown key, tamper, issuer/audience, fields and key type',async t=>{
 const f=await fixture(t),p=f.packet();
 const cases=[{},p.event,{...p,signature:'x'},{...p,keyId:'f'.repeat(64)},f.packet(f.event(),keys()),{...p,event:{...p.event,workRevision:9}},
 f.packet(f.event({audience:'https://evil.invalid'})),f.packet(f.event({issuer:'https://evil.invalid'})),f.packet(f.event({unknown:true})),
 f.packet(f.event({payload:{...p.event.payload,unknown:true}})),f.packet(f.event({payloadDigest:'f'.repeat(64)})),f.packet(f.event({workId:randomUUID()})),
 {...p,key:'untrusted'},f.packet(f.event({}, {...f.item,unknown:true}))];
 for(const packet of cases)assert.equal((await f.call(packet)).status,403);
 assert.equal(f.opens(),0);delete process.env.CRM_WORK_EVENT_PUBLIC_KEY;assert.equal((await f.call(p)).status,503);
 process.env.CRM_WORK_EVENT_PUBLIC_KEY=generateKeyPairSync('ec',{namedCurve:'prime256v1'}).publicKey.export({type:'spki',format:'pem'});
 assert.equal((await f.call(p)).status,403);
 process.env.CRM_WORK_EVENT_PUBLIC_KEY='invalid';assert.equal((await f.call(p)).status,403);assert.equal(f.opens(),0);
});
test('receipt freshness and event/item deadlines deny stale, future, overlong and expired evidence',async t=>{
 const f=await fixture(t),now=Date.now();
 for(const change of [{issuedAt:now-900001},{issuedAt:now+60000},{expiresAt:now-1},{expiresAt:now+86460000},{occurredAt:new Date(now+60000).toISOString()}])assert.equal((await f.call(f.packet(f.event(change)))).status,403);
 assert.equal((await f.call(f.packet(f.event({}, {...f.item,expiresAt:new Date(now-1).toISOString()})))).status,403);
 const p=f.packet();assert.throws(()=>verifyWorkEvent(p,f.crm.public,p.event.issuedAt+900001));assert.equal(f.opens(),0);
});
test('signed approval creates one paused run with exact references and no device dispatch',async t=>{
 const f=await fixture(t),p=f.packet(),first=await f.call(p);assert.equal(first.status,200,JSON.stringify(first));
 const [run]=await f.sql.query('SELECT * FROM workflow_runs');
 for(const field of ['workId','acceptanceCriteria','riskClass','requiredRole','sourceRef','evidence'])assert.deepEqual(run.document[field],f.item[field]);
 assert.equal(run.document.workRevision,2);assert.equal(run.document.status,'paused');assert.ok(run.document.steps.every(s=>s.status==='pending'));
 assert.equal(await f.count('workflow_device_jobs'),0);assert.equal(await f.count('workflow_work_completion_outbox'),0);
 await assert.rejects(f.db.query('INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document) VALUES($1,$2,$3,$4,$5)',[randomUUID(),run.workflow_id,'other-service',randomUUID(),run.document]),{code:'23505'});
 assert.equal(run.operation_id,run.id);assert.equal(run.actor,'service:crm-work');assert.equal(run.document.workOwnerId,f.item.ownerId);
});
test('lost reply, parallel replay and fresh handler recover one original run; changed event ID payload conflicts',async t=>{
 const f=await fixture(t),p=f.packet();await f.call(p); // Intentionally discard the committed response.
 f.restart();const replies=await Promise.all([f.call(p),f.call(p),f.call(f.packet(f.event()))]);
 for(const reply of replies)assert.equal(reply.status,200,JSON.stringify(reply));
 assert.equal(replies[0].data.runId,replies[1].data.runId);assert.equal(replies[0].data.runId,replies[2].data.runId);
 const changed=structuredClone(p.event);changed.payload.workItem.description='Changed payload under original ID';changed.payloadDigest=digest(changed.payload);
 assert.equal((await f.call(f.packet(changed))).status,409);
 assert.equal(await f.count('workflow_runs'),1);assert.equal(await f.count('workflow_events'),1);assert.equal(await f.count('workflow_work_events'),2);
 await f.db.exec("UPDATE workflow_definitions SET status='paused'");assert.equal((await f.call(p)).status,409,'Replay retains current definition checks.');
 process.env.CRM_WORK_EVENT_PUBLIC_KEY=keys().public;assert.equal((await f.call(p)).status,403,'Revoked key cannot recover a receipt.');
});
test('created event only starts with explicit autoStart and pins work revisions rather than overwriting them',async t=>{
 const f=await fixture(t),item={...f.item,status:'open'},e=f.event({eventType:'work.created'},item);
 assert.equal((await f.call(f.packet(e))).data.runId,null);assert.equal(await f.count('workflow_runs'),0);
 e.eventId=randomUUID();e.payload.autoStart=true;e.payloadDigest=digest(e.payload);
 const started=await f.call(f.packet(e));assert.equal(started.status,200);assert.ok(started.data.runId);
 const changed=f.event({}, {...f.item,revision:3});assert.equal((await f.call(f.packet(changed))).status,409);assert.equal(await f.count('workflow_runs'),1);
});
test('missing/paused/removed definitions, revision mismatch, unknown and mismatched resource or expired Roles policy create no run',async t=>{
 const f=await fixture(t);
 const changeItem=change=>({...f.item,requiredRole:{...f.item.requiredRole,...change}});
 for(const role of [{workflowId:'absent'},{workflowRevision:2},{resource:'project:news:role:evidence-reviewer'},{resource:'project:crm:role:unknown'}])assert.equal((await f.call(f.packet(f.event({},changeItem(role))))).status,409);
 for(const status of ['paused','removed']){await f.db.query('UPDATE workflow_definitions SET status=$1',[status]);assert.equal((await f.call(f.packet())).status,409);}
 await f.db.exec("UPDATE workflow_definitions SET status='active'");
 await f.db.query('UPDATE fixture_policy SET document=$1',[{...f.policy,grants:[]}]);assert.equal((await f.call(f.packet())).status,409);
 await f.db.query('UPDATE fixture_policy SET document=$1',[{...f.policy,expiresAt:null}]);assert.equal((await f.call(f.packet())).status,409);
 await f.db.query('UPDATE fixture_policy SET document=$1',[{...f.policy,expiresAt:new Date(Date.now()-1000).toISOString()}]);assert.equal((await f.call(f.packet())).status,409);
 assert.equal(await f.count('workflow_runs'),0);assert.equal(await f.count('workflow_work_events'),0);
});
test('source and project pins, review risk and unknown nested fields are never inferred from text',async t=>{
 const f=await fixture(t);
 for(const change of [{projectId:randomUUID()},{riskClass:'financial'},{acceptanceCriteria:[...f.item.acceptanceCriteria,...f.item.acceptanceCriteria]},{sourceRef:{...f.item.sourceRef,command:'run'}},{dependsOn:[f.item.workId]}])assert.equal((await f.call(f.packet(f.event({}, {...f.item,...change})))).status,403);
 assert.equal(f.opens(),0);
});
test('completion intent requires a verified source result; signed outbox survives response loss and no second row',async t=>{
 const f=await fixture(t),r=await f.call(f.packet()),runId=r.data.runId;
 assert.equal(await emitWorkCompletion(f.sql,runId,null),null);
 await assert.rejects(f.db.query("UPDATE workflow_runs SET document=document||'{\"status\":\"completed\"}'::jsonb WHERE id=$1",[runId]),{code:'23514'});
 const source=await f.complete(runId);
 assert.equal(await f.count('workflow_work_completion_outbox'),1);
 await assert.rejects(emitWorkCompletion(f.sql,runId,null),{status:503});
 const first=await emitWorkCompletion(f.sql,runId,f.workflow.private);f.restart();
 const retry=await Promise.all([emitWorkCompletion(f.sql,runId,f.workflow.private),emitWorkCompletion(f.sql,runId,f.workflow.private)]);
 assert.deepEqual(retry,[first,first]);assert.equal(await f.count('workflow_work_completion_outbox'),1);
 assert.ok(workCompletion.safeParse(first.event).success);assert.equal(first.event.workId,f.item.workId);assert.equal(first.event.workRevision,f.item.revision);
 assert.equal(first.event.evidenceDigest,digest(source.receipt));assert.equal(first.event.runId,runId);assert.equal(first.event.expiresAt-first.event.issuedAt,300000);
 assert.ok(verify(null,Buffer.from(domains.completion+canonical(first.event)),createPublicKey(f.workflow.public),Buffer.from(first.signature,'base64')));
});
test('signed independent validation is pinned to source receipt and stores summary only, never raw model content',async t=>{
 const f=await fixture(t),runId=(await f.call(f.packet())).data.runId;
 const missing=f.validation(runId,{receipt:{resultDigest:'d'.repeat(64)},generatorPrincipal:'agent:'+randomUUID()});
 const submit=v=>f.call(signWorkPayload(v,domains.validation,f.validator.private),'triggers/work-validation');
 assert.equal((await submit(missing)).status,409);
 const source=await f.complete(runId),v=f.validation(runId,source);
 const invalid=[{validatorPrincipal:v.generatorPrincipal},{validatorPrincipal:'agent:'+v.generatorPrincipal.slice(6).toUpperCase()},{generatorPrincipal:'agent:'+randomUUID()},{workRevision:3},{resultDigest:'f'.repeat(64)},{evidenceDigest:'f'.repeat(64)},{validatorId:'absent'},{keyId:'f'.repeat(64)},{expiresAt:Date.now()-1},{rawModelText:'forbidden'},
 {criteriaResults:[{criterionId:'other',met:true,evidenceDigest:'e'.repeat(64)}]},{criteriaResults:[{criterionId:'receipt',met:false,evidenceDigest:'e'.repeat(64)}]},{validatorKind:'human',validatorPrincipal:'person:'+randomUUID(),approvalRef:null}];
 for(const change of invalid)assert.ok([403,409].includes((await submit({...v,...change})).status),JSON.stringify(change));
 assert.equal(await f.count('workflow_work_validations'),0);
 const first=await submit(v);assert.equal(first.status,200,JSON.stringify(first));f.restart();assert.deepEqual(await submit(v),first);
 assert.equal((await submit({...v,decision:'rejected'})).status,409);
 const [row]=await f.sql.query('SELECT summary FROM workflow_work_validations');assert.equal(row.summary.validatorPrincipal,v.validatorPrincipal);assert.equal(row.summary.criteriaResults,undefined);assert.equal(row.summary.criteriaDigest,digest(v.criteriaResults));
 assert.equal(await f.count('workflow_work_validations'),1);
 process.env.WORK_VALIDATOR_PUBLIC_KEYS_JSON='{}';assert.equal((await submit(v)).status,403);
});
test('high-risk work requires independent human-service attestation with an approval reference and rejected validation never completes work',async t=>{
 const f=await fixture(t);f.item.riskClass='financial';f.item.reviewMode='human';
 const runId=(await f.call(f.packet())).data.runId,source=await f.complete(runId);
 const submit=v=>f.call(signWorkPayload(v,domains.validation,f.validator.private),'triggers/work-validation');
 assert.equal((await submit(f.validation(runId,source))).status,409);
 const human=f.validation(runId,source,{validatorKind:'human',validatorPrincipal:'person:'+randomUUID(),approvalRef:randomUUID(),decision:'rejected',criteriaResults:[{criterionId:'receipt',met:false,evidenceDigest:'e'.repeat(64)}]});
 assert.equal((await submit(human)).status,200);assert.equal((await f.sql.query('SELECT document FROM workflow_runs WHERE id=$1',[runId]))[0].document.status,'completed');
 assert.equal(await f.count('workflow_device_jobs'),1); // Only the explicit synthetic completion fixture seeded this job.
});
