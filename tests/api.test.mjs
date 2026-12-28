import test from 'node:test';import assert from 'node:assert/strict';import {PGlite} from '@electric-sql/pglite';import {readFileSync} from 'node:fs';import {createHash,randomUUID} from 'node:crypto';import {createHandler} from '../api/index.mjs';import {privateKeyToAccount,generatePrivateKey} from 'viem/accounts';import {createSiweMessage} from 'viem/siwe';
process.env.DATABASE_URL='postgres://isolated-test';process.env.APP_ORIGIN='https://workflow.bittrees.org';
const db=new PGlite();await db.exec(`CREATE TABLE roles_identity_links(identity text PRIMARY KEY,profile_id uuid NOT NULL);CREATE TABLE roles_authority_head(singleton boolean PRIMARY KEY,revision integer,digest text);CREATE TABLE roles_authority_policies(digest text PRIMARY KEY,document jsonb);`);await db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));await db.exec(readFileSync(new URL('../sql/partnership-contract.sql',import.meta.url),'utf8'));
let definitionReads=0;
const sql=async(parts,...values)=>{let q=parts[0];values.forEach((v,i)=>q+='$'+(i+1)+parts[i+1]);if(q.includes('SELECT id,document,status,revision,updated_at FROM workflow_definitions'))definitionReads++;return (await db.query(q,values)).rows;};sql.query=async(q,values)=>(await db.query(q,values)).rows;
const actor='0x'+'a'.repeat(40),session='test-session',hash=v=>createHash('sha256').update(v).digest('hex');
const policy={expiresAt:new Date(Date.now()+600000).toISOString(),scopes:[{id:'workflow',mode:'roles-authoritative'}],roles:[{id:'admin',scope:'workflow',authentication:'wallet',actions:['workflow.manage']}],grants:[{role:'admin',principal:actor,resources:['registry'],expiresAt:new Date(Date.now()+500000).toISOString()}],suspensions:[]};
await db.query('INSERT INTO roles_authority_policies VALUES($1,$2)',['p1',policy]);await db.exec("INSERT INTO roles_authority_head VALUES(true,1,'p1')");await db.query("INSERT INTO workflow_sessions VALUES($1,$2,now()+interval '1 hour')",[hash(session),actor]);
let probeCount=0,sourceReads=0,probe=async()=>({ok:true,json:async()=>({ok:true,operations:{status:'healthy'}})});
const handler=createHandler({connect:()=>sql,sources:async()=>{sourceReads++;return {workflows:[],sources:[]};},fetcher:async(url)=>{assert.equal(url,'https://roles.bittrees.org/api/health');probeCount++;return probe();}});
async function call(route,body,opts={}){let status,data,headers={};const before={sourceReads,definitionReads};const res={setHeader(k,v){headers[k]=v;},status(n){status=n;return this;},json(v){data=v;}};await handler({url:'/api/'+route,method:body===undefined?'GET':'POST',headers:{origin:process.env.APP_ORIGIN,cookie:opts.cookie===undefined?'__Host-workflow='+session:opts.cookie,...opts.headers},body},res);if(!opts.concurrent){if(route!=='catalogue'||body!==undefined)assert.equal(sourceReads,before.sourceReads,'only catalogue refreshes may read source metadata');if(body!==undefined)assert.equal(definitionReads,before.definitionReads,'writes must not scan the hub catalogue');}return {status,data,headers};}
const input={name:'Review synthetic work',description:'Complete a locally managed process in order.',site:'roles',kind:'human',roles:['Reviewer'],control:'hub',steps:[{title:'Review evidence',role:'Reviewer',description:'Read the synthetic evidence.',mode:'human'},{title:'Confirm outcome',role:'Reviewer',description:'Record the review outcome.',mode:'human'}]};let workflowId,runId;
test('anonymous catalogue and private history are denied, as are cross-origin writes',async()=>{assert.equal((await call('catalogue',undefined,{cookie:''})).status,401);assert.equal((await call('workflows/create',{workflow:input},{cookie:''})).status,401);assert.equal((await call('workflows/create',{workflow:input},{headers:{origin:'https://attacker.example'}})).status,403);assert.equal((await call('runs',undefined,{cookie:''})).status,401);});
test('administrator can register a durable ordered workflow',async()=>{const r=await call('workflows/create',{workflow:input});assert.equal(r.status,200);workflowId=r.data.id;const c=await call('catalogue');assert.equal(c.data.workflows[0].steps.length,2);assert.equal((await call('me')).data.admin,true);});
test('starting a workflow is idempotent even with repeated delivery',async()=>{const op=randomUUID();const a=await call('runs/start',{workflowId,operationId:op});assert.equal(a.status,200);runId=a.data.id;const b=await call('runs/start',{workflowId,operationId:op});assert.equal(b.data.id,runId);assert.equal(b.data.replayed,true);const history=(await call('runs')).data.runs;assert.equal(history.length,1);assert.equal(history[0].manualCompletion,true);assert.equal(history[0].canPause,true);assert.equal(history[0].canResume,false);});
test('step completion rejects out-of-order and stale updates',async()=>{assert.equal((await call('runs/update',{workflowId,runId,revision:1,action:'complete',stepIndex:1,note:'Evidence'})).status,409);const a=await call('runs/update',{workflowId,runId,revision:1,action:'complete',stepIndex:0,note:'Evidence checked'});assert.equal(a.status,200);assert.equal((await call('runs/update',{workflowId,runId,revision:1,action:'complete',stepIndex:0,note:'Repeated'})).status,409);});
test('paused hub definitions block new runs and completion until resumed',async()=>{assert.equal((await call('workflows/status',{workflowId,revision:1,status:'paused'})).status,200);const paused=(await call('runs')).data.runs[0];assert.equal(paused.canPause,false);assert.equal(paused.canResume,false);assert.equal((await call('runs/start',{workflowId,operationId:randomUUID()})).status,409);assert.equal((await call('runs/update',{workflowId,runId,revision:2,action:'complete',stepIndex:1,note:'Cannot advance yet'})).status,409);assert.equal((await call('workflows/status',{workflowId,revision:2,status:'active'})).status,200);});
test('run pause/resume and completion retain evidence',async()=>{assert.equal((await call('runs/update',{workflowId,runId,revision:2,action:'pause'})).status,200);assert.equal((await call('runs/update',{workflowId,runId,revision:3,action:'complete',stepIndex:1,note:'Paused cannot advance'})).status,409);assert.equal((await call('runs/update',{workflowId,runId,revision:3,action:'resume'})).status,200);assert.equal((await call('runs/update',{workflowId,runId,revision:4,action:'complete',stepIndex:1,note:'Review accepted'})).status,200);const r=(await call('runs')).data.runs[0];assert.equal(r.status,'completed');assert.equal(r.steps[1].note,'Review accepted');});
test('policy suspension prevents writes immediately without clearing the session',async()=>{await db.query('UPDATE roles_authority_policies SET document=$1',[{...policy,suspensions:[{principal:actor,scope:'workflow'}]}]);assert.equal((await call('me')).data.admin,false);assert.equal((await call('workflows/create',{workflow:input})).status,403);assert.equal((await call('runs')).status,403);await db.query('UPDATE roles_authority_policies SET document=$1',[policy]);});
test('source workflow cannot be falsely triggered through the hub',async()=>{const r=await call('workflows/create',{workflow:{...input,control:'source'}});assert.equal((await call('runs/start',{workflowId:r.data.id,operationId:randomUUID()})).status,409);});
test('fixed automation retains a real service receipt and repeated request does not redispatch',async()=>{const w={...input,kind:'automated',adapter:'roles-health',steps:[{...input.steps[0],mode:'automated'}]};const r=await call('workflows/create',{workflow:w});const op=randomUUID();const a=await call('runs/start',{workflowId:r.data.id,operationId:op});assert.equal(a.status,200);const b=await call('runs/start',{workflowId:r.data.id,operationId:op});assert.equal(b.data.id,a.data.id);assert.equal(probeCount,1);const history=(await call('runs')).data.runs.find(x=>x.id===a.data.id);assert.equal(history.status,'completed');assert.equal(history.steps[0].status,'completed');});
test('a full signed-in refresh reads each source once, with no source reads for session or hub history',async()=>{const before=sourceReads;assert.equal((await call('me')).status,200);assert.equal((await call('catalogue')).status,200);assert.equal((await call('runs')).status,200);assert.equal(sourceReads-before,1);});
test('concurrent delivery preserves the operation ID and dispatches only once while a receipt is pending',async()=>{
 const w={...input,kind:'automated',adapter:'roles-health',steps:[{...input.steps[0],mode:'automated'}]};const r=await call('workflows/create',{workflow:w});const operationId=randomUUID(),before=probeCount;
 let entered,release;const started=new Promise(resolve=>entered=resolve),blocked=new Promise(resolve=>release=resolve);const healthy=probe;probe=async()=>{entered();await blocked;return healthy();};
 const first=call('runs/start',{workflowId:r.data.id,operationId},{concurrent:true});
 try{await started;const replay=await call('runs/start',{workflowId:r.data.id,operationId},{concurrent:true});assert.equal(replay.status,200);assert.equal(replay.data.replayed,true);assert.equal(probeCount-before,1);
 // Reusing this identity for a different workflow cannot dispatch another action.
 assert.equal((await call('runs/start',{workflowId,operationId},{concurrent:true})).status,409);
 release();assert.equal((await first).data.id,replay.data.id);
 }finally{release();await first;probe=healthy;}
});
test('failed automation has a single attempt and replay returns its saved receipt without retrying',async()=>{
 const w={...input,kind:'automated',adapter:'roles-health',steps:[{...input.steps[0],mode:'automated'}]};const r=await call('workflows/create',{workflow:w});const operationId=randomUUID(),before=probeCount,healthy=probe;probe=async()=>{throw Error('synthetic timeout');};
 try{const first=await call('runs/start',{workflowId:r.data.id,operationId});const replay=await call('runs/start',{workflowId:r.data.id,operationId});assert.equal(first.status,200);assert.equal(replay.data.id,first.data.id);assert.equal(replay.data.replayed,true);assert.equal(probeCount-before,1);const receipt=(await call('runs')).data.runs.find(x=>x.id===first.data.id);assert.equal(receipt.status,'failed');assert.ok(receipt.steps.every(s=>s.status==='failed'));}finally{probe=healthy;}
});
test('revoked authority blocks replay and holds an in-flight receipt for review instead of redispatching',async()=>{
 const w={...input,kind:'automated',adapter:'roles-health',steps:[{...input.steps[0],mode:'automated'}]};const r=await call('workflows/create',{workflow:w});const operationId=randomUUID(),before=probeCount,healthy=probe;
 let entered,release;const started=new Promise(resolve=>entered=resolve),blocked=new Promise(resolve=>release=resolve);probe=async()=>{entered();await blocked;return healthy();};const first=call('runs/start',{workflowId:r.data.id,operationId},{concurrent:true});
 try{await started;await db.query('UPDATE roles_authority_policies SET document=$1',[{...policy,suspensions:[{principal:actor,scope:'workflow'}]}]);assert.equal((await call('runs/start',{workflowId:r.data.id,operationId},{concurrent:true})).status,404);release();const held=await first;assert.equal(held.data.status,'running');assert.match(held.data.notice,/Receipt not committed/);assert.equal(probeCount-before,1);const row=(await db.query('SELECT document FROM workflow_runs WHERE id=$1',[held.data.id])).rows[0];assert.equal(row.document.status,'running');}finally{release();await first;probe=healthy;await db.query('UPDATE roles_authority_policies SET document=$1',[policy]);}
});
test('removal cancels open runs, hides definitions and keeps historical runs',async()=>{const r=await call('runs/start',{workflowId,operationId:randomUUID()});assert.equal((await call('workflows/status',{workflowId,revision:3,status:'removed'})).status,200);assert.equal((await call('catalogue')).data.workflows.some(w=>w.id===workflowId),false);const history=(await call('runs')).data.runs;assert.equal(history.find(x=>x.id===r.data.id).status,'cancelled');assert.equal(history.find(x=>x.id===runId).status,'completed');});
test('wallet challenges are host-bound, signed and single-use',async()=>{const account=privateKeyToAccount(generatePrivateKey());const nonce=await call('auth/nonce',{}, {cookie:''});const cookie=nonce.headers['Set-Cookie'].split(';')[0];const issuedAt=new Date();const message=createSiweMessage({address:account.address,domain:nonce.data.domain,uri:nonce.data.uri,chainId:1,version:'1',nonce:nonce.data.nonce,issuedAt,expirationTime:new Date(Date.now()+240000)});const signature=await account.signMessage({message});const r=await call('auth/wallet',{message,signature},{cookie});assert.equal(r.status,200);assert.ok(r.headers['Set-Cookie'].includes('HttpOnly; Secure; SameSite=Lax; Path=/'));assert.equal((await call('auth/wallet',{message,signature},{cookie})).status,401);});
test('local AI definitions can be prepared while device grants and execution stay disabled',async()=>{
 assert.equal((await call('me')).data.deviceWorkerEnabled,false);
 assert.deepEqual((await call('devices')).data,{enabled:false,devices:[]});
 assert.equal((await call('devices/grant',{confirmed:true})).status,503);
 assert.equal((await call('device/call',{})).status,503);
 const local={...input,kind:'automated',adapter:'local-ai',steps:[{...input.steps[0],mode:'automated'}]};
 const prepared=await call('workflows/create',{workflow:local});assert.equal(prepared.status,200);const id=prepared.data.id;
 const saved=(await db.query('SELECT document FROM workflow_definitions WHERE id=$1',[id])).rows[0];assert.equal(saved.document.adapter,'local-ai');
 assert.equal((await call('workflows/create',{workflow:local},{cookie:''})).status,401);
 await db.query('UPDATE roles_authority_policies SET document=$1',[{...policy,suspensions:[{principal:actor,scope:'workflow'}]}]);
 try{assert.equal((await call('workflows/create',{workflow:local})).status,403);}finally{await db.query('UPDATE roles_authority_policies SET document=$1',[policy]);}
 assert.equal((await call('runs/start',{workflowId:id,operationId:randomUUID(),connectionId:randomUUID()})).status,503);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM workflow_devices')).rows[0].n,0);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM workflow_device_jobs')).rows[0].n,0);
});
test.after(async()=>db.close());

import {startBinding} from '../lib/hub-start-reference.mjs';
test('exact start status is scoped, history-authorized and read only',async()=>{
 const w={id:(await call('workflows/create',{workflow:input})).data.id,revision:1};
 const operationId=randomUUID(),binding=startBinding(actor,w,operationId);
 const headers={'x-workflow-operation':operationId,'x-workflow-binding':binding};
 const get=(extra={},opts={})=>call('runs/start-status',undefined,{headers:{...headers,...extra},...opts});
 const missing=await get();
 assert.equal(missing.status,404);
 assert.equal((await get({},{cookie:''})).status,401);
 assert.equal((await call('runs/start-status',{})).status,405);
 const post={workflowId:w.id,operationId,binding};
 assert.equal((await call('runs/start',{...post,binding:startBinding(actor,{...w,revision:2},operationId)})).status,409);
 const start=await call('runs/start',post);
 assert.equal(start.status,200);
 const snapshot=async()=>[definitionReads,probeCount,(await db.query('SELECT count(*)::int AS runs,(SELECT count(*) FROM workflow_events) AS events,(SELECT sum(count) FROM workflow_rate_limits) AS writes FROM workflow_runs')).rows[0]];
 const before=await snapshot();
 for(let i=0;i<2;i++){
  const r=await get();
  assert.equal(r.status,200);assert.equal(r.headers['Cache-Control'],'no-store');
  assert.deepEqual(r.data,{id:start.data.id,workflowId:w.id,operationId,binding});
 }
 const denied=async(...args)=>{const r=await get(...args);assert.equal(r.status,404);assert.deepEqual(r.data,missing.data);};
 await denied({'x-workflow-operation':randomUUID()});
 await denied({'x-workflow-binding':startBinding(actor,{...w,id:'other'},operationId)});
 await denied({'x-workflow-binding':startBinding(actor,{...w,revision:2},operationId)});
 await denied({'x-workflow-binding':startBinding(actor,w,operationId,randomUUID())});
 const other='0x'+'b'.repeat(40);
 await db.query("INSERT INTO workflow_sessions VALUES($1,$2,now()+interval '1 hour')",[hash('other-tab'),other]);
 const setPolicy=document=>db.query('UPDATE roles_authority_policies SET document=$1',[document]);
 try{
  await setPolicy({...policy,grants:[...policy.grants,{...policy.grants[0],principal:other}]});
  await denied({'x-workflow-binding':startBinding(other,w,operationId)},{cookie:'__Host-workflow=other-tab'});
  for(const actions of [['workflow.execute'],['workflow.history.read','workflow.read']]){
   await setPolicy({...policy,roles:[{...policy.roles[0],actions}],grants:[{...policy.grants[0],resources:[w.id]}]});
   await denied();
  }
  await setPolicy({...policy,suspensions:[{scope:'workflow',principal:actor}]});
  await denied();
 }finally{await setPolicy(policy);}
 await db.query('UPDATE workflow_definitions SET revision=2 WHERE id=$1',[w.id]);
 await denied();await denied({'x-workflow-binding':startBinding(actor,{...w,revision:2},operationId)});
 assert.deepEqual(await snapshot(),before);
});
test('start status requires the exact original step-zero device and current owner',async()=>{
 const w={id:randomUUID(),revision:1,adapter:'local-ai'};
 const id=randomUUID(),op=randomUUID(),device=randomUUID();
 const get=(connection=device)=>call('runs/start-status',undefined,{headers:{
  'x-workflow-operation':op,'x-workflow-binding':startBinding(actor,w,op,connection)}});
 await db.query('INSERT INTO workflow_definitions(id,document) VALUES($1,$2)',[w.id,{...input,adapter:w.adapter,kind:'automated'}]);
 await db.query('INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document) VALUES($1,$2,$3,$4,$5)',[id,w.id,actor,op,{executor:w.adapter,definitionRevision:1}]);
 await db.query("INSERT INTO workflow_devices(id,owner,workflow_id,principal,tenant,workspace,label) VALUES($1,$2,$3,'fixture','fixture','fixture','fixture')",[device,actor,w.id]);
 await db.query('INSERT INTO workflow_device_jobs(id,run_id,connection_id,step_index) VALUES($1,$2,$3,0)',[randomUUID(),id,device]);
 assert.equal((await get()).status,404);
 // Only this disposable Node test process. No worker, action or credential.
 const env={WORKFLOW_DEVICE_WORKER_ENABLED:'1',WORKFLOW_MCP_DEVICE_TOKEN:'x'.repeat(32),ROLES_MCP_DECISION_PUBLIC_KEY:'synthetic'};
 const saved=Object.keys(env).map(key=>[key,process.env[key]]);
 try{
  Object.assign(process.env,env);
  assert.equal((await get()).data.id,id);
  assert.equal((await get(randomUUID())).status,404);
  for(const change of ["owner='other'","revoked_at=now()","expires_at=now()-interval '1 hour'"]){
   await db.query('UPDATE workflow_devices SET '+change+' WHERE id=$1',[device]);
   assert.equal((await get()).status,404);
   await db.query('UPDATE workflow_devices SET owner=$2,revoked_at=NULL,expires_at=NULL WHERE id=$1',[device,actor]);
  }
  await db.query("UPDATE workflow_runs SET document=document||'{\"workId\":\"private\"}'::jsonb WHERE id=$1",[id]);
  assert.equal((await get()).status,404);
 }finally{for(const [key,value] of saved)if(value===undefined)delete process.env[key];else process.env[key]=value;}
});
