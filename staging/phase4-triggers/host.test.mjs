import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {triggerFixture} from '../../tests/fixtures/workflow-triggers.mjs';
import {reviewWorkflowSchedule,reviewWorkflowGraph} from '../../lib/workflow-triggers.mjs';
import {createWorkflowTriggerHost,withWorkflowTriggerTick} from '../../lib/workflow-trigger-host.mjs';

test('existing MCP Operations tick drives a reviewed occurrence and three-node validated chain once',async t=>{
 const root=process.env.PHASE4_MCP_REPO;assert.ok(root,'Set PHASE4_MCP_REPO to the existing approved MCP checkout');
 const path=resolve(root,'src/service/operations.mjs'),{Operations}=await import(pathToFileURL(path).href);
 const f=await triggerFixture(t),n=await f.create(),schedule=f.schedule(n);
 await reviewWorkflowSchedule(f.transaction,f.owner,schedule);
 const {nodes,review}=await f.chain();await reviewWorkflowGraph(f.transaction,f.owner,review);
 const state={runs:{},operations:{}};let baseTicks=0,refreshes=0;
 // The existing Operations implementation owns tick serialization/status. Its
 // base gateway engine is synthetic here; no live actor resolver or tool runs.
 const engine={store:{async transaction(fn){return fn(state);}},async tick(){baseTicks++;return {processed:0};}};
 const host=createWorkflowTriggerHost({transaction:f.transaction,owner:f.owner,refreshAuthority:async()=>{refreshes++;}});
 const operations=new Operations(withWorkflowTriggerTick(engine,host));
 const first=await operations.tick(()=>assert.fail('No real gateway actor'),'staging-fixture');
 assert.equal(first.workflowTriggers.schedules.filter(s=>s.state==='queued').length,1);
 for(let i=0;i<3;i++){
  const result=await f.complete(nodes[i]);assert.equal((await f.validate(nodes[i],result.envelope)).status,200);
  const tick=await operations.tick(()=>assert.fail('No real gateway actor'),'staging-fixture');
  if(i<2){const [line]=await f.sql.query('SELECT run_id FROM workflow_trigger_lineage WHERE graph_id=$1 AND node_key=$2',[review.graph.id,'workflow:'+nodes[i+1].workflowId]);assert.ok(line);nodes[i+1].runId=line.run_id;}
  assert.equal(tick.workflowTriggers.state,'observed');
 }
 await operations.tick(()=>assert.fail('No real gateway actor'),'staging-fixture');
 assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_trigger_occurrences'))[0].n,1);
 assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_trigger_edges'))[0].n,2);
 assert.equal((await f.sql.query('SELECT count(*)::int AS n FROM workflow_work_validations'))[0].n,3);
 assert.equal((await operations.snapshot()).lastScheduledSuccessAt,null,'staging/manual invocations never manufacture natural scheduled liveness');
 assert.equal(baseTicks,5);assert.equal(refreshes,5);
 t.diagnostic(JSON.stringify({operationsSourceSha256:createHash('sha256').update(readFileSync(path)).digest('hex'),scheduleId:schedule.id,graphId:review.graph.id,runs:nodes.map(n=>n.runId),baseTicks}));
});
