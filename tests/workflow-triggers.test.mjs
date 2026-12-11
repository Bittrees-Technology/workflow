import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {triggerFixture} from './fixtures/workflow-triggers.mjs';
import {reviewWorkflowSchedule,tickWorkflowSchedule,reviewWorkflowGraph,dispatchWorkflowSuccessors,controlWorkflowTrigger,tickWorkflowTriggers,workflowTriggerBoard} from '../lib/workflow-triggers.mjs';
import {createWorkflowTriggerHost,withWorkflowTriggerTick,triggerOperator} from '../lib/workflow-trigger-host.mjs';

test('reviewed schedules persist occurrences, failure budgets and exact replay',async t=>{
 t.mock.method(globalThis,'fetch',()=>assert.fail('No network is authorized'));
 const f=await triggerFixture(t),tx=f.transaction;
 await t.test('default-off opens no source, database or scheduler',async()=>{
  const no=()=>assert.fail('Opened disabled port');assert.deepEqual(await createWorkflowTriggerHost({enabled:false,transaction:no,refreshAuthority:no}).tick(),{state:'disabled'});
  await assert.rejects(reviewWorkflowSchedule(no,f.owner,{}, {enabled:false}),{status:404});
 });
 await t.test('one stable occurrence after missed intervals, duplicate/race and dropped commit reply',async()=>{
  const n=await f.create(),b=f.schedule(n),anchor=Date.parse(b.spec.anchor);await reviewWorkflowSchedule(tx,f.owner,b);
  await assert.rejects(reviewWorkflowSchedule(tx,f.owner,{...b,workspace:'other'}));
  const now=anchor+180000;const first=await tickWorkflowSchedule(tx,f.owner,b.id,{now});assert.equal(first.state,'queued');
  const repeats=await Promise.all([tickWorkflowSchedule(tx,f.owner,b.id,{now}),tickWorkflowSchedule(tx,f.owner,b.id,{now})]);assert.ok(repeats.every(x=>x.state==='waiting'));
  assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_trigger_occurrences WHERE schedule_id=$1',[b.id]))[0].n,1);
  let dropped=false;const lossy=async fn=>{const result=await tx(fn);if(!dropped&&result?.state==='queued'){dropped=true;throw Error('lost commit reply');}return result;};
  const recovered=await tickWorkflowSchedule(lossy,f.owner,b.id,{now:now+60000});assert.equal(recovered.state,'queued');
  assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_runs WHERE workflow_id=$1',[n.workflowId]))[0].n,2);
  assert.equal((await tickWorkflowSchedule(tx,f.owner,b.id,{now:now+60000})).state,'waiting');
 });
 await t.test('transient failure retains original due and operation; denial does not retry',async()=>{
  const n=await f.create(),b=f.schedule(n);await reviewWorkflowSchedule(tx,f.owner,b);
  let once=true;f.setFault(q=>{if(once&&q.includes('inserted AS (INSERT INTO workflow_runs')){once=false;throw Error('synthetic transient');}});
  const failed=await tickWorkflowSchedule(tx,f.owner,b.id);assert.equal(failed.state,'retry');
  const [before]=await f.sql.query('SELECT * FROM workflow_trigger_schedules WHERE id=$1',[b.id]);assert.equal(new Date(before.next_due_at).getTime(),Date.parse(b.spec.anchor));
  f.setFault(null);const recovered=await tickWorkflowSchedule(tx,f.owner,b.id,{now:Date.parse(b.spec.anchor)+120000});assert.equal(recovered.operationId,before.pending.operationId);
  assert.equal((await f.sql.query('SELECT enqueue_attempts FROM workflow_trigger_occurrences WHERE operation_id=$1',[recovered.operationId]))[0].enqueue_attempts,2);
  assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_trigger_attempts WHERE operation_id=$1',[recovered.operationId]))[0].n,2);
  const m=await f.create(),denied=f.schedule(m);await reviewWorkflowSchedule(tx,f.owner,denied);let calls=0;
  f.setFault(q=>{if(q.includes('inserted AS (INSERT INTO workflow_runs')){calls++;throw Object.assign(Error('denied'),{status:403});}});
  assert.equal((await tickWorkflowSchedule(tx,f.owner,denied.id)).state,'denied');assert.equal((await tickWorkflowSchedule(tx,f.owner,denied.id)).state,'denied');assert.equal(calls,1);f.setFault(null);
 });
 await t.test('three transient failures exhaust one occurrence without resetting its identity',async()=>{
  const n=await f.create(),b=f.schedule(n);await reviewWorkflowSchedule(tx,f.owner,b);let calls=0;
  f.setFault(q=>{if(q.includes('inserted AS (INSERT INTO workflow_runs')){calls++;throw Error('bounded transient');}});
  const replies=[];for(let i=0;i<4;i++)replies.push(await tickWorkflowSchedule(tx,f.owner,b.id));f.setFault(null);
  assert.equal(calls,3);assert.equal(replies[2].state,'denied');assert.equal(replies[3].state,'denied');
  assert.equal(replies[0].occurrenceId,replies[1].occurrenceId);assert.equal(replies[1].occurrenceId,replies[2].occurrenceId);
  await assert.rejects(controlWorkflowTrigger(tx,f.owner,{kind:'schedule',id:b.id,action:'resume'}),{status:409});
  assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_runs WHERE workflow_id=$1',[n.workflowId]))[0].n,0);
 });
 await t.test('explicit pause/resume and paused/removed workflow create no new run',async()=>{
  const n=await f.create(),b=f.schedule(n);await reviewWorkflowSchedule(tx,f.owner,b);
  await controlWorkflowTrigger(tx,f.owner,{kind:'schedule',id:b.id,action:'pause'});assert.equal((await tickWorkflowSchedule(tx,f.owner,b.id)).state,'paused');
  await controlWorkflowTrigger(tx,f.owner,{kind:'schedule',id:b.id,action:'resume'});
  await f.sql.query("UPDATE workflow_definitions SET status='paused' WHERE id=$1",[n.workflowId]);assert.equal((await tickWorkflowSchedule(tx,f.owner,b.id)).reason,'workflow-paused');
  await f.sql.query("UPDATE workflow_definitions SET status='active' WHERE id=$1",[n.workflowId]);assert.equal((await tickWorkflowSchedule(tx,f.owner,b.id)).state,'queued');
  await f.sql.query("UPDATE workflow_definitions SET status='removed' WHERE id=$1",[n.workflowId]);assert.equal((await tickWorkflowSchedule(tx,f.owner,b.id,{now:Date.parse(b.spec.anchor)+60000})).state,'denied');
  assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_runs WHERE workflow_id=$1',[n.workflowId]))[0].n,1);
 });
 await t.test('deadline blocks protected effects and escalation deduplicates; explicit pause resumes original job only',async()=>{
  const n=await f.create(),b=f.schedule(n);await reviewWorkflowSchedule(tx,f.owner,b);const queued=await tickWorkflowSchedule(tx,f.owner,b.id);n.runId=queued.runId;
  const lease=await f.call(n,'claim',f.args(n));assert.ok(lease.job);
  await controlWorkflowTrigger(tx,f.owner,{kind:'schedule',id:b.id,action:'pause'});
  await assert.rejects(f.call(n,'renew',{...f.args(n),jobId:lease.job.id,leaseId:lease.job.leaseId}));
  await controlWorkflowTrigger(tx,f.owner,{kind:'schedule',id:b.id,action:'resume'});
  assert.equal((await f.call(n,'claim',f.args(n))).job.leaseId,lease.job.leaseId);
  await f.sql.query("UPDATE workflow_runs SET document=jsonb_set(document,'{phase4,deadlineAt}',to_jsonb((clock_timestamp()-interval '1 second')::text)) WHERE id=$1",[n.runId]);
  await assert.rejects(f.call(n,'renew',{...f.args(n),jobId:lease.job.id,leaseId:lease.job.leaseId}));
  await tickWorkflowTriggers(tx,f.owner);await tickWorkflowTriggers(tx,f.owner);
  assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_trigger_escalations WHERE run_id=$1',[n.runId]))[0].n,1);
  assert.equal((await workflowTriggerBoard(tx,f.owner)).escalations.find(e=>e.run_id===n.runId).reason,'deadline-exceeded');
  assert.equal((await f.sql.query('SELECT attempts FROM workflow_device_jobs WHERE run_id=$1',[n.runId]))[0].attempts,1);
 });
 await t.test('bounded host composes existing engine tick and requires fresh owner authentication for review',async()=>{
  const host=createWorkflowTriggerHost({transaction:tx,owner:f.owner,refreshAuthority:async()=>{}});let original=0;
  const engine=withWorkflowTriggerTick({store:{},async tick(){original++;return {processed:1};}},host);
  const result=await engine.tick();assert.equal(original,1);assert.equal(result.processed,1);assert.equal(result.workflowTriggers.state,'observed');
  await assert.rejects(triggerOperator(f.sql,'owner name'),{status:401});const session=createHash('sha256').update(randomUUID()).digest('hex');await f.sql.query("INSERT INTO workflow_sessions(hash,identity,expires_at,authenticated_at) VALUES($1,$2,clock_timestamp()+interval '10 minutes',clock_timestamp())",[createHash('sha256').update(session).digest('hex'),f.owner]);assert.equal(await triggerOperator(f.sql,session),f.owner);
  const board=await workflowTriggerBoard(tx,f.owner);assert.ok(board.schedules.length<=50);assert.ok(!JSON.stringify(board).includes('Fictional cited task'));
 });
});

test('reviewed three-node chain dispatches only after independent validation and preserves original operations',async t=>{
 t.mock.method(globalThis,'fetch',()=>assert.fail('No network is authorized'));
 const f=await triggerFixture(t),tx=f.transaction,{nodes,review}=await f.chain();
 assert.deepEqual(await reviewWorkflowGraph(tx,f.owner,review),{id:review.graph.id,replayed:false});
 assert.equal(await f.receive(nodes[0]),nodes[0].runId,'the signed event trigger deduplicates the original root');
 assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_runs'))[0].n,1);
 assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId)).state,'held');
 const a=await f.complete(nodes[0]);assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId)).state,'held');
 assert.equal((await f.validate(nodes[0],a.envelope)).status,200);
 const race=await Promise.all([dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId),dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId)]);
 assert.equal(race[0].state,'queued');assert.equal(race[1].state,'queued');nodes[1].runId=race[0].children[0].runId;assert.equal(race[1].children[0].runId,nodes[1].runId);
 assert.equal(race[0].children[0].operationId,nodes[1].runId);
 const wrong={...f.args(nodes[1]),operationId:randomUUID()};await assert.rejects(f.call(nodes[1],'claim',wrong,{principal:nodes[0].scope.principal}),{status:403});
 const claimRace=await Promise.all([f.call(nodes[1],'claim',f.args(nodes[1])),f.call(nodes[1],'claim',wrong)]);assert.equal(claimRace.filter(x=>x.job).length,1);
 const b=await f.complete(nodes[1]);assert.equal((await f.validate(nodes[1],b.envelope)).status,200);
 const child=await dispatchWorkflowSuccessors(tx,f.owner,nodes[1].runId);assert.equal(child.state,'queued');nodes[2].runId=child.children[0].runId;
 const c=await f.complete(nodes[2]);assert.equal((await f.validate(nodes[2],c.envelope)).status,200);
 assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[2].runId)).state,'terminal');
 const rows=await f.sql.query('SELECT r.id,r.operation_id,j.attempts,r.document FROM workflow_runs r JOIN workflow_device_jobs j ON j.run_id=r.id ORDER BY r.id');
 assert.equal(rows.length,3);assert.ok(rows.every(r=>r.id===r.operation_id&&r.attempts===1&&r.document.status==='completed'));
 assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_work_validations'))[0].n,3);
 assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_trigger_edges'))[0].n,2);
 assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId)).children[0].runId,nodes[1].runId);
 t.diagnostic(JSON.stringify({graphId:review.graph.id,runIds:nodes.map(n=>n.runId),operations:rows.map(r=>r.operation_id),validations:3,attempts:rows.map(r=>r.attempts)}));
});

test('rejected, changed, revoked or expired reviews cannot dispatch a successor',async t=>{
 const f=await triggerFixture(t),tx=f.transaction;
 await t.test('rejection and unvalidated completion produce no child',async()=>{
  const {nodes,review}=await f.chain();await reviewWorkflowGraph(tx,f.owner,review);const done=await f.complete(nodes[0]);
  assert.equal((await f.validate(nodes[0],done.envelope,'rejected')).status,200);
  assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId)).state,'held');
  assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_trigger_edges'))[0].n,0);
 });
 await t.test('changed graph and revoked recipient hold without any child',async()=>{
  const {nodes,review}=await f.chain();await reviewWorkflowGraph(tx,f.owner,review);const done=await f.complete(nodes[0]);await f.validate(nodes[0],done.envelope);
  await assert.rejects(reviewWorkflowGraph(tx,f.owner,{...review,slaMs:review.slaMs+1}),{status:409});
  await f.sql.query('UPDATE workflow_devices SET revoked_at=clock_timestamp() WHERE id=$1',[nodes[1].scope.connectionId]);
  assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId)).state,'held');
  assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_trigger_edges'))[0].n,0);
  await f.sql.query('UPDATE workflow_devices SET revoked_at=NULL WHERE id=$1',[nodes[1].scope.connectionId]);
  const child=await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId);nodes[1].runId=child.children[0].runId;
  await controlWorkflowTrigger(tx,f.owner,{kind:'graph',id:review.graph.id,action:'revoke'});
  assert.equal((await f.call(nodes[1],'claim',f.args(nodes[1]))).job,null);
 });
 await t.test('expired validator decision holds',async()=>{
  const {nodes,review}=await f.chain();await reviewWorkflowGraph(tx,f.owner,review);const done=await f.complete(nodes[0]);await f.validate(nodes[0],done.envelope);
  await f.sql.query("UPDATE workflow_work_validations SET summary=jsonb_set(summary,'{expiresAt}',to_jsonb(1::bigint)) WHERE run_id=$1",[nodes[0].runId]);
  assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId)).state,'held');
 });
 await t.test('fan-out rollback leaves zero children; retry uses the original parent operation',async()=>{
  const {nodes,review}=await f.chain();review.graph.edges[1].from=review.graph.root;
  await reviewWorkflowGraph(tx,f.owner,review);const done=await f.complete(nodes[0]);await f.validate(nodes[0],done.envelope);
  let inserted=0;f.setFault(q=>{if(q.startsWith('INSERT INTO workflow_trigger_edges')&&++inserted===2)throw Error('second child commit failure');});
  assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId)).state,'held');f.setFault(null);
  assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_trigger_edges WHERE graph_id=$1',[review.graph.id]))[0].n,0);
  assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_runs WHERE workflow_id=ANY($1::text[])',[nodes.slice(1).map(n=>n.workflowId)]))[0].n,0);
  const recovered=await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId);assert.equal(recovered.children.length,2);
  assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId)).children.length,2);
  assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_trigger_holds WHERE graph_id=$1',[review.graph.id]))[0].n,1,'held evidence is retained after recovery');
 });
 await t.test('stale CRM source, invalid graph depth/children/nodes and joins cannot create children',async()=>{
  const {review}=await f.chain();
  for(const [count,fanout,join] of [[6,false,false],[6,true,false],[25,true,false],[4,true,true]]){
   const nodes=Array.from({length:count},()=>({kind:'workflow',id:randomUUID(),revision:1}));
   const edges=nodes.slice(1).map((node,i)=>({from:fanout?nodes[0]:nodes[i],to:node}));
   if(join)edges.push({from:nodes[1],to:nodes[2]});
   await assert.rejects(reviewWorkflowGraph(()=>assert.fail('invalid graph opened storage'),f.owner,{...review,graph:{id:randomUUID(),revision:1,root:nodes[0],nodes,edges},targets:[]}));
  }
  const bad=structuredClone(review);bad.targets[0].packet.event.issuedAt=Date.now()-960000;
  await assert.rejects(reviewWorkflowGraph(tx,f.owner,bad));
 });
 await t.test('parent-device, owner and validator-key revocation stop dispatch',async()=>{
  const {nodes,review}=await f.chain();await reviewWorkflowGraph(tx,f.owner,review);const done=await f.complete(nodes[0]);await f.validate(nodes[0],done.envelope);
  await f.sql.query('UPDATE workflow_devices SET revoked_at=clock_timestamp() WHERE id=$1',[nodes[0].scope.connectionId]);
  assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId)).state,'held');
  await f.sql.query('UPDATE workflow_devices SET revoked_at=NULL WHERE id=$1',[nodes[0].scope.connectionId]);
  f.policy.suspensions=[{scope:'workflow',principal:f.owner}];await f.sql.query('UPDATE fixture_policy SET document=$1',[f.policy]);
  assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId)).state,'held');
  f.policy.suspensions=[];await f.sql.query('UPDATE fixture_policy SET document=$1',[f.policy]);
  const registry=process.env.WORK_VALIDATOR_PUBLIC_KEYS_JSON;process.env.WORK_VALIDATOR_PUBLIC_KEYS_JSON='{}';
  try{assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId)).state,'held');}finally{process.env.WORK_VALIDATOR_PUBLIC_KEYS_JSON=registry;}
  assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_trigger_edges WHERE graph_id=$1',[review.graph.id]))[0].n,0);
 });
 await t.test('an exact CRM task node uses the existing work intake, without deriving authority from its source reference',async()=>{
  const {nodes,review}=await f.chain();nodes[1].item.sourceRef={...nodes[1].item.sourceRef,id:randomUUID(),revision:3};
  nodes[1].packet=f.packet(f.event({},nodes[1].item));
  const task={kind:'task',id:nodes[1].item.sourceRef.id,revision:3};
  review.graph.nodes[1]=task;review.graph.edges[0].to=task;review.graph.edges[1].from=task;
  review.targets[0]={node:task,packet:nodes[1].packet,...nodes[1].scope};
  await reviewWorkflowGraph(tx,f.owner,review);const a=await f.complete(nodes[0]);await f.validate(nodes[0],a.envelope);
  const child=await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId);assert.equal(child.state,'queued');nodes[1].runId=child.children[0].runId;
  const b=await f.complete(nodes[1]);await f.validate(nodes[1],b.envelope);
  assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[1].runId)).state,'queued');
 });
 await t.test('source-level extra prerequisites cannot masquerade as an any-one tree edge',async()=>{
  const {nodes,review}=await f.chain();nodes[1].item.dependsOn=[nodes[0].item.workId,randomUUID()];
  review.targets[0].packet=f.packet(f.event({},nodes[1].item));
  await assert.rejects(reviewWorkflowGraph(tx,f.owner,review),{status:409});
  assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_trigger_graphs WHERE id=$1',[review.graph.id]))[0].n,0);
 });
 await t.test('existing intake off and later rejection cannot release or execute children',async()=>{
  const {nodes,review}=await f.chain();await reviewWorkflowGraph(tx,f.owner,review);const done=await f.complete(nodes[0]);await f.validate(nodes[0],done.envelope);
  const flag=process.env.WORKFLOW_WORK_INTAKE_ENABLED;process.env.WORKFLOW_WORK_INTAKE_ENABLED='0';
  try{assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId)).state,'held');}finally{process.env.WORKFLOW_WORK_INTAKE_ENABLED=flag;}
  const child=await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId);nodes[1].runId=child.children[0].runId;
  assert.equal((await f.validate(nodes[0],done.envelope,'rejected',{validatorRevision:2})).status,200);
  assert.equal((await f.call(nodes[1],'claim',f.args(nodes[1]))).job,null);
  assert.equal((await dispatchWorkflowSuccessors(tx,f.owner,nodes[0].runId)).state,'held');
  assert.equal((await f.sql.query('SELECT state FROM workflow_trigger_graphs WHERE id=$1',[review.graph.id]))[0].state,'paused');
 });
});
