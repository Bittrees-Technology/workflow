// Exercise the real drawer and status/start handlers with synthetic sessions,
// deferred transport, in-memory SQL and no model, device or external service.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {createHandler} from '../api/index.mjs';
import {createHubStartIntents} from '../src/hub-start-intents.mjs';
import {startBinding,tabKey} from '../lib/hub-start-reference.mjs';

const src=readFileSync(new URL('../src/main.jsx',import.meta.url),'utf8');

test('reviewed retry after a tab reload',async t=>{
 const db=new PGlite('memory://');
 const env={DATABASE_URL:'postgres://isolated-test',APP_ORIGIN:'https://workflow.bittrees.org',
  WORKFLOW_DEVICE_WORKER_ENABLED:'1',WORKFLOW_MCP_DEVICE_TOKEN:'x'.repeat(32),ROLES_MCP_DECISION_PUBLIC_KEY:'synthetic'};
 const saved=Object.keys(env).map(key=>[key,process.env[key]]);
 const network=globalThis.fetch;
 t.after(async()=>{
  globalThis.fetch=network;
  for(const [key,value] of saved)if(value===undefined)delete process.env[key];else process.env[key]=value;
  await db.close();
 });
 globalThis.fetch=()=>assert.fail('unexpected external request');
 Object.assign(process.env,env);
 await db.exec(`CREATE TABLE roles_identity_links(identity text PRIMARY KEY,profile_id uuid NOT NULL);
  CREATE TABLE roles_authority_head(singleton boolean PRIMARY KEY,revision integer,digest text);
  CREATE TABLE roles_authority_policies(digest text PRIMARY KEY,document jsonb);`);
 for(const path of ['../schema.sql','../sql/partnership-contract.sql'])
  await db.exec(readFileSync(new URL(path,import.meta.url),'utf8'));
 const query=async(q,args=[])=>(await db.query(q,args)).rows;
 const sql=(parts,...args)=>query(parts.reduce((q,part,i)=>q+'$'+i+part),args);
 sql.query=query;
 const actor='0x'+'a'.repeat(40),session='test-session';
 const expiresAt=new Date(Date.now()+600000).toISOString();
 const policy={expiresAt,scopes:[{id:'workflow',mode:'roles-authoritative'}],suspensions:[],
  roles:[{id:'admin',scope:'workflow',authentication:'wallet',actions:['workflow.manage']}],
  grants:[{role:'admin',principal:actor,resources:['registry'],expiresAt}]};
 await query('INSERT INTO roles_authority_policies VALUES($1,$2)',['p1',policy]);
 await query("INSERT INTO roles_authority_head VALUES(true,1,'p1')");
 await query("INSERT INTO workflow_sessions VALUES($1,$2,now()+interval '1 hour')",
  [createHash('sha256').update(session).digest('hex'),actor]);
 let probe=0;
 const backend=createHandler({connect:()=>sql,connectAuthority:()=>sql,readAdministration:async()=>null,fetcher:async url=>{
  assert.equal(url,'https://roles.bittrees.org/api/health');probe++;
  return {ok:true,json:async()=>({ok:true,operations:{status:'healthy'}})};
 },sources:async()=>{throw Error('catalogue')}});
 // The compiled-browser suite covers rendering. Here extract the same plain JS
 // entry points to pause a submission before its first transport microtask.
 const slice=(from,to)=>{let a=src.indexOf(from),b=src.indexOf(to,a);assert(a>=0&&b>a);return src.slice(a,b)};
 const handler=slice('function beginWorkflow(', ' function requestStart(');
 const label=slice('function startLabel(', 'function WorkflowControls(');

 const getLine=prefix=>src.split('\n').find(l=>l.trim().startsWith(prefix));
 const uiSrc=getLine('async function api(')+'\n'+getLine('async function run(').replace('function run(','function runImpl(')+'\nfunction run(...args){return record(runImpl(...args))}\n'+handler+'\n'+label+'\nreturn {beginWorkflow,startLabel}';
 const noop=()=>{},all=[];
 for(const adapter of ['roles-health','local-ai']){
   const id='fixture-'+adapter,dev=adapter==='local-ai'?randomUUID():null;
   const w={id,status:'active',control:'hub',revision:7,adapter,site:'workflow',roles:[],name:'Synthetic only',kind:'automated',steps:[{title:'Synthetic only',mode:'automated'}]};
   await query('INSERT INTO workflow_definitions(id,revision,document) VALUES($1,7,$2)',[id,w]);
   if(dev)await query("INSERT INTO workflow_devices(id,owner,workflow_id,principal,tenant,workspace,label) VALUES($1,$2,$3,'fixture','test','test','synthetic')",[dev,actor,id]);
   let next=0;
   for(const scenario of ['retry','cancel','lost-reply','old-marker','transient','missing','denied','malformed','contradiction','auth','actor','revision','paused','revoked','no-history','no-execute','review-revoked','precommit-revoked','stale-page','two-tabs','observed-before-confirm','observed-after-confirm','uncertain-after-post','after-404','after-malformed','bad-ack','second-malformed','second-401','changed-scope','changed-session','changed-marker','before-consume','same-tab-clicks',...(dev?['revoked-device','expired-device','wrong-device','device-disabled','device-revoked-at-post']:[])]){
    await t.test(adapter+' / '+scenario,async()=>{
     const op='6205c884-6964-41b6-8800-'+(dev?'1':'0')+String(++next).padStart(11,'0');
     let ids=0,reads=0,posts=0,confirms=0,seen=[],errors=[],unexpected=[],idsOfRuns=[],original=probe;
     const expected=startBinding(actor,w,op,dev);
     const key=tabKey(actor,id);
     const setPolicy=doc=>query('UPDATE roles_authority_policies SET document=$1',[doc]);
     const revoke=()=>setPolicy({...policy,suspensions:[{scope:'workflow',principal:actor}]});
     let open;const barrier=new Promise(r=>open=r);
     async function actual(method,url,headers,body){
      let status,data;
      const res={setHeader(){},status(s){status=s;return this},json(x){data=x}};
      await backend({url,method,headers:{cookie:'__Host-workflow='+session,origin:process.env.APP_ORIGIN,...headers},body},res);
      return {status,data}
     }
     const body={workflowId:id,operationId:op,binding:expected,...(dev?{connectionId:dev}:{})};
     async function otherTab(){
      const r=await actual('POST','/api/runs/start',{},body);
      assert.equal(r.status,200);idsOfRuns.push(r.data.id);
     }
     function page(data=new Map(),identity=actor){
      let task;
      const storage=()=>({getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)});
      const store=createHubStartIntents(()=>{ids++;return op},storage);store.identify(identity);store.restore(w);
      const fetch=async(url,{method,headers,body:payload})=>{
       const isPost=method==='POST';
       if(isPost){
        ++posts;seen.push(JSON.parse(payload));
        if(scenario==='two-tabs'){if(posts===2)open();await barrier}
        if(scenario==='precommit-revoked')await revoke();
        if(scenario==='device-revoked-at-post')await query('UPDATE workflow_devices SET revoked_at=now() WHERE id=$1',[dev]);
       }else{
        reads++;
        if(scenario==='review-revoked'&&reads===2)await revoke();
        if(scenario==='observed-after-confirm'&&reads===2)await otherTab();
        if(scenario==='auth'||(scenario==='second-401'&&reads===2))headers.cookie='';
        if(scenario==='changed-session'&&reads===2)await query("UPDATE workflow_sessions SET identity='switch@example.invalid'");
        if(scenario==='changed-marker'&&reads===2)data.set(key,JSON.stringify({operationId:op,binding:'wrong'}));
        if(scenario==='before-consume'&&reads===2)store.invalidate();
        if(scenario==='changed-scope'&&reads===2)await query('UPDATE workflow_definitions SET revision=8 WHERE id=$1',[id]);
        if(scenario==='transient')throw Error('synthetic offline');
       }
       let {status,data:result}=await actual(method,url,headers,payload);
       if(status===503&&scenario!=='device-disabled')unexpected.push(result);
       if(isPost&&result.id)idsOfRuns.push(result.id);
       if(isPost&&scenario==='bad-ack')result={id:'bad'};
       if(!isPost){
        if(scenario==='after-404'&&reads===3){status=404;result={error:'hidden'}}
        if(scenario==='after-malformed'&&reads===3)result={...result,operationId:'wrong'};
        if(scenario==='second-malformed'&&reads===2)result={...result,raw:'extra'};
        if(scenario==='missing'||scenario==='denied'){status=scenario==='missing'?404:403;result={error:'hidden'}}
        if(scenario==='malformed')result={...result,raw:'extra'};
        if(scenario==='contradiction')result={...result,binding:'wrong'};
        if(scenario==='stale-page')store.invalidate();
       }
       if(isPost&&['lost-reply','uncertain-after-post'].includes(scenario))throw Error('ACK lost');
       return {ok:status===200,status,json:async()=>result};
      };
      const env={window:{confirm:text=>{confirms++;if(!text.includes(op)||!text.includes(actor)||(dev&&!text.includes(dev)))unexpected.push(text);return scenario!=='cancel'}},
       record:t=>task=t,busy:false,me:{identity,permissions:[id]},workspaceRequest:{current:1},hubStarts:{current:store},
       deviceConnection:ids===1&&scenario==='wrong-device'?randomUUID():dev,fetch,load:async()=>{},invalidateHubSession:()=>store.invalidate(),
       clearPrivate:noop,clearActions:noop,setAuthorityError:noop,setMe:noop,setBusy:noop,setError:noop,setActionError:x=>{if(x)errors.push(x)},setNotice:noop,setModal:noop,setStartTarget:noop,setSelected:noop,setSection:noop};
      const u=Function(...Object.keys(env),uiSrc)(...Object.values(env));
      return {store,data,label:()=>u.startLabel(store.intent(id),'Start'),go:()=>{u.beginWorkflow(w,'drawer',store.intent(id));return task}};
     }
     // Persist the intent, then abandon the page before send (except for lost ACK).
     const first=page();
     const t=first.go();
     if(scenario!=='lost-reply')first.store.invalidate();
     await t;
     let raw=first.data.get(key);
     assert.deepEqual(JSON.parse(raw),{operationId:op,binding:expected,...(scenario==='lost-reply'?{}:{prepared:true})});
     if(scenario==='old-marker')first.data.set(key,JSON.stringify({operationId:op,binding:expected}));
     if(scenario==='revision')await query('UPDATE workflow_definitions SET revision=8 WHERE id=$1',[id]);
     if(scenario==='paused')await query("UPDATE workflow_definitions SET status='paused' WHERE id=$1",[id]);
     if(scenario==='revoked')await revoke();
     if(scenario==='no-history'||scenario==='no-execute')await setPolicy({...policy,roles:[{...policy.roles[0],actions:scenario==='no-history'?['workflow.execute']:['workflow.read','workflow.history.read']}],grants:[{...policy.grants[0],resources:[id]}]});
     if(scenario==='revoked-device')await query('UPDATE workflow_devices SET revoked_at=now() WHERE id=$1',[dev]);
     if(scenario==='expired-device')await query('UPDATE workflow_devices SET expires_at=now() WHERE id=$1',[dev]);
     if(scenario==='device-disabled')process.env.WORKFLOW_DEVICE_WORKER_ENABLED='0';
     if(scenario==='observed-before-confirm')await otherTab();
     const a=page(first.data,scenario==='actor'?'different@example.invalid':actor);
     const b=page(new Map(first.data));
     if(scenario==='actor')assert.equal(a.store.intent(id),undefined);
     else if(scenario==='two-tabs'){
      await Promise.race([Promise.all([a.go(),b.go()]),new Promise((_,reject)=>setTimeout(()=>reject(Error('barrier')),1200).unref())]);
      for(const p of [a,b])if(p.store.acknowledged().length===0)await p.go();
      assert.equal(b.store.acknowledged()[0]?.result.id,a.store.acknowledged()[0]?.result.id)
     }else if(scenario==='same-tab-clicks')await Promise.all([a.go(),a.go()]);else await a.go();
     if(['uncertain-after-post','after-404','after-malformed','bad-ack'].includes(scenario)){assert.ok(errors.some(e=>e.startsWith('Retry unconfirmed.')));assert.equal(a.label(),'Check previous start');await a.go()}
     const rows=await query('SELECT r.id, r.operation_id, j.id AS job FROM workflow_runs r LEFT JOIN workflow_device_jobs j ON j.run_id=r.id WHERE r.actor=$1 AND r.operation_id=$2',[actor,op]);
     const ok=['retry','lost-reply','two-tabs','observed-before-confirm','observed-after-confirm','uncertain-after-post','after-404','after-malformed','bad-ack','same-tab-clicks'].includes(scenario);
     const actualPosts=scenario==='two-tabs'?2:['retry','lost-reply','precommit-revoked','device-revoked-at-post','uncertain-after-post','after-404','after-malformed','bad-ack','same-tab-clicks'].includes(scenario)?1:0;
     const summary={adapter,scenario,ids,reads,posts,confirms,effects:probe-original+rows.filter(r=>r.job).length,runs:rows.length};
     const why=JSON.stringify({...summary,errors,unexpected,seen});
     assert.deepEqual(unexpected,[],why);
     assert.equal(posts,actualPosts,why);
     assert.equal(ids,1,why);assert.equal(rows.length,+ok,why);
     assert.equal(summary.effects,+ok,why);
     assert.equal(a.store.acknowledged().length,+ok,why);
     if(ok){
      assert.equal(rows[0].id,a.store.acknowledged()[0].result.id,why);
      assert.ok(idsOfRuns.every(i=>i===rows[0].id),why);
      assert.equal(a.label(),'Start another run',why)
     }
     for(const x of seen)assert.deepEqual(x,scenario==='lost-reply'?body:{...body,reviewedRetry:true},why);
     assert.equal(JSON.parse(first.data.get(key)).operationId,op);
     if(['old-marker','denied','missing','transient','malformed','contradiction','revoked','wrong-device','lost-reply','observed-before-confirm','actor','stale-page'].includes(scenario))assert.equal(confirms,0,why);
     all.push(summary);
     if(scenario==='retry'){
      assert.deepEqual([reads,confirms,posts],[3,1,1],why);
      assert.equal(rows[0].operation_id,op);
      assert.equal(Boolean(rows[0].job),Boolean(dev));
     }
     if(scenario==='review-revoked')assert.deepEqual([reads,confirms,posts],[2,1,0],why);
     if(scenario==='lost-reply')assert.deepEqual([reads,confirms,posts],[1,0,1],why);
     if(scenario==='two-tabs'){
      assert.equal(confirms,2,why);
      assert.equal(rows[0].operation_id,op);
      assert.equal(Boolean(rows[0].job),Boolean(dev));
     }
     await query('UPDATE workflow_sessions SET identity=$1',[actor]);await setPolicy(policy);
     await query("UPDATE workflow_definitions SET revision=7,status='active' WHERE id=$1",[id]);
     if(dev)await query('UPDATE workflow_devices SET revoked_at=NULL,expires_at=NULL WHERE id=$1',[dev]);
     process.env.WORKFLOW_DEVICE_WORKER_ENABLED='1';
    });
   }
 }
 assert.equal(all.length,71);
 assert.equal(all.filter(r=>!r.effects).length,51);
});
