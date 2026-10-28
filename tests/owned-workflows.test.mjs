import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {createOwnedWorkflows,personalDigest} from '../lib/owned-workflows.mjs';

const db=new PGlite();await db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
const sql=async(parts,...values)=>{let q=parts[0];values.forEach((v,i)=>q+='$'+(i+1)+parts[i+1]);return(await db.query(q,values)).rows;};
sql.query=async(q,values)=>(await db.query(q,values)).rows;
const actor='role-holder@example.org',other='other@example.org';
const role={id:'scope:'+ 'c'.repeat(64),project:'crm',roleId:'ecosystem.crm.researcher',name:'Researcher',expiresAt:Date.now()+4900};
let enabled=true,requests=[],calls=0,intercept=null,identityMismatch=false;
const readAuthority=async(identity,input)=>{
 requests.push({identity,...input});
 const at=Date.now();const result={identity:{kind:'email',value:identityMismatch?other:identity},authoritative:true,allowed:enabled,checkedAt:at,expiresAt:at+4900,policyDigest:'a'.repeat(64),reason:enabled?'current-role':'scope-denied',ownerOnly:true,grantsSourceAuthority:false,schedulesAllowed:false,executionAdapters:['human','roles-health'],scopes:enabled?[{...role,expiresAt:at+4900,project:input.project}]:[],request:{...input,identity:{kind:'email',value:identity}}};
 if(intercept)await intercept(result,input);
 return result;
};
const service=createOwnedWorkflows({sql,readAuthority,fetcher:async url=>{assert.equal(url,'https://roles.bittrees.org/api/health');calls++;return {ok:true,json:async()=>({ok:true,operations:{status:'healthy'}})};}});
const workflow={name:'Research my assigned project',description:'Review evidence within my assigned project role.',site:'crm',kind:'human',roles:['Researcher'],control:'hub',steps:[{title:'Review evidence',role:'Researcher',description:'Record the review evidence.',mode:'human'},{title:'Finish review',role:'Researcher',description:'Record the result.',mode:'human'}]};
const input=()=>({operationId:randomUUID(),scopeId:role.id,project:'crm',workflow:structuredClone(workflow)});
const body=(workflowId,more={})=>({workflowId,operationId:randomUUID(),...more});
let id,runId;

test('ordinary role holder can create, inspect and run an owner-bound workflow without an admin grant',async()=>{
 const b=input(),created=await service.create(actor,b);id=created.id;
 const replay=await service.create(actor,b);assert.equal(replay.id,id);assert.equal(replay.replayed,true);
 await assert.rejects(service.create(actor,{...b,workflow:{...b.workflow,name:'Changed replay'}}),e=>e.status===409);
 const snapshot=await service.workspace(actor,'crm');assert.equal(snapshot.workflows.length,1);assert.equal(snapshot.workflows[0].ownership.owner,actor);
 const start=body(id);const a=await service.start(actor,start);runId=a.id;const duplicate=await service.start(actor,start);assert.equal(duplicate.id,runId);assert.equal(duplicate.replayed,true);
 assert.equal((await service.workspace(actor,'crm')).runs.length,1);
 assert.ok(requests.every(q=>q.identity===actor));assert.ok(requests.some(q=>q.action==='create'&&q.parametersDigest===personalDigest(b)));
});
test('same-role holder cannot see or act on another owner workflow or private history',async()=>{
 const snapshot=await service.workspace(other,'crm');assert.deepEqual(snapshot.workflows,[]);assert.deepEqual(snapshot.runs,[]);
 for(const action of ['start','status','update'])await assert.rejects(service[action](other,body(id,action==='status'?{revision:1,status:'paused'}:action==='update'?{runId,revision:1,action:'complete',stepIndex:0,note:'Private note'}:{})),e=>e.status===404);
});
test('forged project, role, step authority, ownership, and unapproved adapters are rejected',async()=>{
 for(const change of [w=>w.site='research',w=>w.roles=['Admin'],w=>w.steps[0].role='Admin',w=>w.control='source',w=>w.ownership={owner:other}]){
  const b=input();change(b.workflow);await assert.rejects(service.create(actor,b));
 }
 const b=input();b.workflow={...b.workflow,kind:'automated',adapter:'local-ai',steps:[{...b.workflow.steps[0],mode:'automated'}]};await assert.rejects(service.create(actor,b),e=>e.status===403);
 identityMismatch=true;try{await assert.rejects(service.create(actor,input()),e=>e.status===503);}finally{identityMismatch=false;}
 assert.equal(calls,0);
});
test('role removal, suspended/expired authority, and outages deny reads and every new action',async()=>{
 enabled=false;
 try{
  assert.deepEqual((await service.workspace(actor,'crm')).workflows,[]);
  await assert.rejects(service.create(actor,input()),e=>e.status===403);
  await assert.rejects(service.start(actor,body(id)),e=>e.status===403);
  await assert.rejects(service.status(actor,body(id,{status:'paused',revision:1})),e=>e.status===403);
  await assert.rejects(service.update(actor,body(id,{runId,revision:1,action:'complete',stepIndex:0,note:'Denied evidence'})),e=>e.status===403);
 }finally{enabled=true;}
 intercept=d=>d.expiresAt=Date.now()-1;try{await assert.rejects(service.start(actor,body(id)),e=>e.status===503);}finally{intercept=null;}
 intercept=()=>{throw Error('source unavailable');};try{await assert.rejects(service.workspace(actor,'crm'),/source unavailable/);}finally{intercept=null;}
 assert.equal((await db.query('SELECT document FROM workflow_runs WHERE id=$1',[runId])).rows[0].document.steps[0].status,'pending');
});
test('database denies a proof expiring after server verification but before the actual mutation',async()=>{
 const lateSql=Object.assign(sql,{query:async(q,v)=>{if(q.includes('INSERT INTO workflow_definitions'))v[1]=Date.now()-1000;return(await db.query(q,v)).rows;}});
 const late=createOwnedWorkflows({sql:lateSql,readAuthority});await assert.rejects(late.create(actor,input()),e=>e.status===409);
 sql.query=async(q,v)=>(await db.query(q,v)).rows;
});
test('a recreated membership with the same role cannot revive its prior workflows or history',async()=>{
 const before=(await db.query('SELECT revision,document FROM workflow_runs WHERE id=$1',[runId])).rows[0];
 intercept=d=>{d.scopes[0].id='scope:'+'d'.repeat(64);};
 try{
  const snapshot=await service.workspace(actor,'crm');assert.deepEqual(snapshot.workflows,[]);assert.deepEqual(snapshot.runs,[]);
  await assert.rejects(service.start(actor,body(id)),e=>e.status===403);
  await assert.rejects(service.status(actor,body(id,{status:'paused',revision:1})),e=>e.status===403);
  await assert.rejects(service.update(actor,body(id,{runId,revision:1,action:'complete',stepIndex:0,note:'Recreated membership'})),e=>e.status===403);
  assert.deepEqual((await db.query('SELECT revision,document FROM workflow_runs WHERE id=$1',[runId])).rows[0],before);
 }finally{intercept=null;}
});
test('ordered steps, definition pause, optimistic revisions and preserved evidence work for the owner',async()=>{
 await assert.rejects(service.update(actor,body(id,{runId,revision:1,action:'complete',stepIndex:1,note:'Too early'})),e=>e.status===409);
 await service.update(actor,body(id,{runId,revision:1,action:'complete',stepIndex:0,note:'Evidence checked'}));
 await assert.rejects(service.update(actor,body(id,{runId,revision:1,action:'complete',stepIndex:0,note:'Stale retry'})),e=>e.status===409);
 await service.status(actor,body(id,{status:'paused',revision:1}));
 await assert.rejects(service.start(actor,body(id)),e=>e.status===409);
 await assert.rejects(service.update(actor,body(id,{runId,revision:2,action:'complete',stepIndex:1,note:'Paused definition'})),e=>e.status===409);
 await service.status(actor,body(id,{status:'active',revision:2}));
 await service.update(actor,body(id,{runId,revision:2,action:'pause'}));
 await service.update(actor,body(id,{runId,revision:3,action:'resume'}));
 await service.update(actor,body(id,{runId,revision:4,action:'complete',stepIndex:1,note:'Review finished'}));
 const r=(await service.workspace(actor,'crm')).runs.find(r=>r.id===runId);assert.equal(r.status,'completed');assert.equal(r.steps[0].note,'Evidence checked');
});
test('fixed automation dispatches once and rechecks scoped authority before saving its receipt',async()=>{
 const b=input();b.workflow={...b.workflow,kind:'automated',adapter:'roles-health',steps:[{...b.workflow.steps[0],mode:'automated'}]};const w=await service.create(actor,b),op=body(w.id);
 const before=calls,a=await service.start(actor,op),again=await service.start(actor,op);assert.equal(again.id,a.id);assert.equal(calls-before,1);
 assert.equal((await service.workspace(actor,'crm')).runs.find(r=>r.id===a.id).status,'completed');
 const another=await service.create(actor,input());
 await assert.rejects(service.start(actor,{workflowId:another.id,operationId:op.operationId}),e=>e.status===409);
 const w2=await service.create(actor,{...b,operationId:randomUUID()});
 intercept=(_d,q)=>{if(q.action==='execute'&&requests.filter(r=>r.workflowId===w2.id&&r.action==='execute').length===2)throw Error('Role revoked after dispatch');};
 try{const result=await service.start(actor,body(w2.id));assert.match(result.notice,/not committed/);const row=(await db.query('SELECT document FROM workflow_runs WHERE id=$1',[result.id])).rows[0];assert.equal(row.document.status,'running');}finally{intercept=null;}
});
test('removal cancels owned pending runs and retains saved history rather than deleting records',async()=>{
 const w=await service.create(actor,input()),r=await service.start(actor,body(w.id));await service.status(actor,body(w.id,{status:'removed',revision:1}));
 assert.equal((await db.query('SELECT document FROM workflow_runs WHERE id=$1',[r.id])).rows[0].document.status,'cancelled');
 assert.equal((await db.query('SELECT status FROM workflow_definitions WHERE id=$1',[w.id])).rows[0].status,'removed');
  const snapshot=await service.workspace(actor,'crm');assert.ok(!snapshot.workflows.some(x=>x.id===w.id));assert.equal(snapshot.runs.find(x=>x.id===r.id).status,'cancelled');
 await assert.rejects(service.start(actor,body(w.id)),e=>e.status===404);
});
test('replayed status and step updates acknowledge the original operation without repeating changes',async()=>{
 const w=await service.create(actor,input()),r=await service.start(actor,body(w.id));
 const complete=body(w.id,{runId:r.id,revision:1,action:'complete',stepIndex:0,note:'Durable evidence'});
 await service.update(actor,complete);assert.equal((await service.update(actor,complete)).replayed,true);
 await assert.rejects(service.update(actor,{...complete,note:'Changed replay'}),e=>e.status===409);
 const pause=body(w.id,{revision:1,status:'paused'});await service.status(actor,pause);assert.equal((await service.status(actor,pause)).replayed,true);
 await assert.rejects(service.status(actor,{...pause,status:'active'}),e=>e.status===409);
 const stored=(await db.query('SELECT document,revision FROM workflow_runs WHERE id=$1',[r.id])).rows[0];assert.equal(stored.revision,2);assert.equal(stored.document.steps[0].note,'Durable evidence');
});
test.after(()=>db.close());
