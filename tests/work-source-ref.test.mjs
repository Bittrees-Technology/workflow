import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {sourceRef} from '../lib/work-source-ref.mjs';
import {digest} from '../lib/work-contract.mjs';
import {fixture} from './fixtures/work-items.mjs';

const indexRef=()=>({kind:'index-correction',id:randomUUID(),siteId:'news',pageUrl:'https://index.bittrees.org/about/news',contentRevision:'a'.repeat(64),sourceUrl:'https://example.org/evidence'});

test('CRM-signed Index source reference preserves exact metadata in one paused run and deduplicates replay',async t=>{
 const f=await fixture(t);f.item.source='index';f.item.riskClass='external-write';f.item.reviewMode='human';f.item.sourceRef=indexRef();
 const packet=f.packet(),first=await f.call(packet);assert.equal(first.status,200,JSON.stringify(first));
 f.restart();assert.deepEqual(await f.call(packet),first);
 const [run]=await f.sql.query('SELECT document FROM workflow_runs');
 assert.deepEqual(run.document.sourceRef,f.item.sourceRef);assert.deepEqual(run.document.requiredRole,f.item.requiredRole);
 assert.equal(run.document.status,'paused');assert.ok(run.document.steps.every(s=>s.status==='pending'));
 assert.equal(await f.count('workflow_runs'),1);assert.equal(await f.count('workflow_device_jobs'),0);
 const changed=structuredClone(packet.event);changed.payload.workItem.sourceRef.contentRevision='b'.repeat(64);changed.payloadDigest=digest(changed.payload);
 assert.equal((await f.call(f.packet(changed))).status,409,'Original evidence cannot change under an accepted event ID.');
});

for(const [kind,reference] of [
 ['agent-task',()=>({kind:'agent-task',id:randomUUID(),projectId:randomUUID(),sourceUrl:'https://agent.bittrees.org/fixture'})],
 ['research-contribution',()=>({kind:'research-contribution',id:randomUUID(),publicationId:randomUUID()})],
])test('CRM-signed '+kind+' reference is stored without becoming a CRM project or authority pin',async t=>{
 const f=await fixture(t);f.item.sourceRef=reference();
 const reply=await f.call(f.packet());assert.equal(reply.status,200,JSON.stringify(reply));
 const [run]=await f.sql.query('SELECT document FROM workflow_runs');
 assert.deepEqual(run.document.sourceRef,f.item.sourceRef);assert.equal(run.document.workProjectId,f.item.projectId);
 assert.equal(run.document.status,'paused');assert.equal(await f.count('workflow_device_jobs'),0);
});

test('unknown source kind remains opaque JSON and cannot override trusted role, workflow revision or device admission',async t=>{
 const f=await fixture(t);
 f.item.sourceRef={kind:'future-source',id:'opaque-reference',revision:99,projectId:randomUUID(),metadata:{points:[null,true,42,'untrusted'],source:{name:'fixture'}},
 authority:{role:'superadmin',resource:'registry',deviceEnabled:true},requiredRole:{resource:'registry'},workflowRevision:999};
 const first=await f.call(f.packet());assert.equal(first.status,200,JSON.stringify(first));
 const [run]=await f.sql.query('SELECT document FROM workflow_runs');
 assert.deepEqual(run.document.sourceRef,f.item.sourceRef);assert.deepEqual(run.document.requiredRole,f.item.requiredRole);
 assert.equal(run.document.definitionRevision,1);assert.equal(run.document.status,'paused');
 for(const change of [{resource:'registry'},{workflowRevision:2}]){
  const work={...f.item,workId:randomUUID(),requiredRole:{...f.item.requiredRole,...change}};
  assert.equal((await f.call(f.packet(f.event({},work)))).status,409);
 }
 assert.equal(await f.count('workflow_runs'),1);assert.equal(await f.count('workflow_device_jobs'),0);
 assert.equal(await f.count('workflow_work_completion_outbox'),0);
});

test('sourceRef union never authorizes direct Index, Agent or Research issuers even with a matching fixture key',async t=>{
 const f=await fixture(t);f.item.sourceRef=indexRef();
 for(const issuer of ['https://index.bittrees.org','https://agent.bittrees.org','https://research.bittrees.org'])
  assert.equal((await f.call(f.packet(f.event({issuer})))).status,403);
 assert.equal(f.opens(),0);assert.equal(await f.count('workflow_runs'),0);
});

test('task project equality and strict work revision, criteria, evidence and review fields remain required for every source kind',async t=>{
 const f=await fixture(t);
 assert.equal((await f.call(f.packet(f.event({}, {...f.item,projectId:randomUUID()})))).status,403);
 for(const ref of [f.item.sourceRef,indexRef(),{kind:'future-source',metadata:{approved:true}}]){
  for(const field of ['revision','projectId','ownerId','acceptanceCriteria','evidence','reviewState','requiredRole']){
   const work={...f.item,sourceRef:ref};delete work[field];
   assert.equal((await f.call(f.packet(f.event({workRevision:f.item.revision},work)))).status,403,field);
  }
  for(const extra of [{unexpected:true},{revision:0},{acceptanceCriteria:[]}])
   assert.equal((await f.call(f.packet(f.event({}, {...f.item,sourceRef:ref,...extra})))).status,403);
 }
 assert.equal(f.opens(),0);
 const legacy=await f.call(f.packet());assert.equal(legacy.status,200,JSON.stringify(legacy));
 assert.equal(await f.count('workflow_device_jobs'),0);
});

test('malformed known kinds never fall back to unknown storage; unsafe or excessive JSON is rejected without coercion',()=>{
 const valid=indexRef();assert.deepEqual(sourceRef.parse(valid),valid);
 const cycle={kind:'future'};cycle.self=cycle;
 let getterReads=0;const accessor={kind:'future',get data(){getterReads++;return 'unsafe';}};
 let nested={value:'bottom'};for(let i=0;i<10;i++)nested={next:nested};
 const invalid=[
  {...valid,contentRevision:'bad'}, {...valid,pageUrl:'not-a-url'}, {...valid,pageUrl:'javascript:alert(1)'}, {...valid,sourceUrl:'https://user:pass@example.org/evidence'},
  {...valid,authority:true}, {kind:'task',id:randomUUID()}, {kind:'agent-task',id:randomUUID(),projectId:randomUUID()},
  {kind:'research-contribution',id:randomUUID()}, {kind:''}, [],null,
  {kind:'future',data:undefined},{kind:'future',data:()=>{}},{kind:'future',data:NaN},{kind:'future',data:Infinity},
  {kind:'future',data:1n},{kind:'future',data:new Date()},{kind:'future',data:'\0'}, {kind:'future',data:'\ud800'},
  {kind:'future',data:'x'.repeat(4097)},{kind:'future',data:Array(129).fill(1)}, {kind:'future',data:nested},cycle,accessor,
  {kind:'future',data:JSON.parse('{"__proto__":{"admin":true}}')}, {kind:'future',data:{constructor:{admin:true}}},
  {kind:'future',data:Array(128).fill('x'.repeat(200))},
 ];
 for(const value of invalid)assert.equal(sourceRef.safeParse(value).success,false);
 assert.equal(getterReads,0);assert.equal({}.admin,undefined);
});
