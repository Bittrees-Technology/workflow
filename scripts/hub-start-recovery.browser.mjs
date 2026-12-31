// Isolated compiled-browser acceptance. API effects are synthetic counters only;
// no wallet, model, source, authority grant, or production request is used.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname} from 'node:path';
import {chromium,expect} from '@playwright/test';

const build=resolve(process.argv[2]||'dist');
const server=createServer(async(req,res)=>{
 try{
  const file=resolve(build,new URL(req.url,'http://fixture').pathname.replace(/^\//,'')||'index.html');
  if(!file.startsWith(build+'/'))throw Error('Outside build');
  const body=await readFile(file);res.writeHead(200,{'content-type':({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'})[extname(file)]||'application/octet-stream'});res.end(body);
 }catch{res.writeHead(404);res.end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin='http://127.0.0.1:'+server.address().port;
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
const checks=[],evidence=[];
let browser;
async function fixture({wallet=false,run=false,history='normal'}={}){
 const context=await browser.newContext({serviceWorkers:'block'}),page=await context.newPage();
 await page.clock.install();
 if(wallet)await page.addInitScript(()=>{
  const listeners=new Set();window.fixtureAccountChange=()=>listeners.forEach(fn=>fn(['0x2222222222222222222222222222222222222222']));
  window.ethereum={on:(n,fn)=>{if(n==='accountsChanged')listeners.add(fn);},removeListener:(n,fn)=>listeners.delete(fn),
   request:async({method})=>method==='eth_requestAccounts'?['0x2222222222222222222222222222222222222222']:'fixture-signature'};
 });
 const me={identity:wallet?'0x1111111111111111111111111111111111111111':'fixture@example.invalid',policyActive:true,workflowAuthorityActive:true,admin:true,managedProjects:[],permissions:['fixture-hub'],canReadRuns:true,deviceWorkerEnabled:false};
 const workflow={id:'fixture-hub',revision:1,name:'Synthetic hub workflow',description:'Synthetic note-free workflow; no model or source action.',site:'workflow',roles:['Operator'],kind:'automated',adapter:'roles-health',control:'hub',status:'active',steps:[{title:'Synthetic step',description:'Fixture only.',role:'Operator',mode:'automated'}]};
 const failed={id:'11111111-1111-4111-8111-111111111111',workflowId:workflow.id,name:workflow.name,kind:'automated',status:'failed',steps:[{...workflow.steps[0],status:'failed'}],revision:1,createdAt:new Date().toISOString()};
 const other={...workflow,id:'read-only-b',name:'Read-only B'};
 const row=(w,id=randomUUID())=>({...failed,id,workflowId:w.id,name:w.name});
 const limited=history==='other'||history==='cap';
 if(history!=='normal')me.admin=false;
 if(history==='none')me.canReadRuns=false;
 const f={page,context,me,lookups:[],row:id=>row(workflow,id),methods:[],posts:[],effects:new Map(),reads:0,workspace:null,start:null,wallet:null};
 f.data=()=>({me:{...me},workflows:limited?[workflow,other]:[workflow],sources:[],projectRoles:[],runs:limited?Array.from({length:history==='cap'?100:1},()=>row(other)):run?[failed]:[]});
 // Block every non-loopback request, including shared-session handoffs.
 await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
 await page.route('**/api/**',async route=>{
  if(new URL(route.request().url()).origin!==origin)return route.abort();
  const req=route.request(),path=new URL(req.url()).pathname.slice(5);let response;
  f.methods.push([path,req.method()]);
  if(path==='workspace'){f.reads++;response=await f.workspace?.()||{status:200,json:f.data()};}
  else if(path==='runs/start-status'){
   const operationId=req.headers()['x-workflow-operation'],binding=req.headers()['x-workflow-binding'];
   f.lookups.push({operationId,binding});
   const id=f.effects.get(operationId)?.id;
   const result={id,workflowId:workflow.id,operationId,binding};
   response=await f.lookup?.(result,req.headers())||{status:200,json:result};
  }
  else if(path==='runs/start'){
   const body=req.postDataJSON();f.posts.push(body);
   if(!f.effects.has(body.operationId))f.effects.set(body.operationId,{id:randomUUID(),notice:'Start confirmed by the fixture.'});
   response=await f.start?.(body)||{status:200,json:f.effects.get(body.operationId)};
  }else if(path==='auth/logout')response={status:200,json:{ok:true}};
  else if(path==='auth/nonce')response={status:200,json:{nonce:'fixtureNonce12345',domain:new URL(origin).host,uri:origin}};
  else if(path==='auth/wallet'){await f.wallet?.();me.identity='0x2222222222222222222222222222222222222222';response={status:200,json:{ok:true}};}
  else if(path.startsWith('sso/'))response={status:401,json:{error:'No fixture SSO exchange'}};
  else throw Error('Unexpected fixture request: '+path);
  if(response.abort)await route.abort('failed');else await route.fulfill(response);
 });
 await page.goto(origin+(run?'/?run='+failed.id:''));
 await expect(page.locator('.shell')).toBeVisible();
 f.open=async()=>{await page.getByRole('button',{name:'Workflows',exact:false}).filter({has:page.locator('.nav-count')}).click();await page.locator('.workflow-row').filter({hasText:workflow.name}).click();};
 f.button=(name='Run workflow')=>page.getByRole('button',{name,exact:true});
 f.reference=()=>page.getByRole('region',{name:'Confirmed start'});
 f.checkStatus=async()=>{
  const before=f.methods.length;
  const read=page.waitForResponse(r=>r.url()===origin+'/api/workspace');
  await f.button('Check status').click();await (await read).finished();
  assert.deepEqual(f.methods.slice(before),[['workspace','GET']]);
 };
 f.close=()=>context.close();return f;
}
async function check(name,options,exercise){
 const f=await fixture(options);try{await exercise(f);checks.push(name);evidence.push({check:name,postCount:f.posts.length,effectCount:f.effects.size,operationIds:f.posts.map(p=>p.operationId)});}
 finally{await f.close();}
}
try{
 browser=await chromium.launch({headless:true});
 await check('drawer lost reply reuses one original operation',{},async f=>{
  let first=true;f.start=()=>first?(first=false,{abort:true}):null;
  await f.open();await f.button().click();await expect(f.button('Retry start')).toBeEnabled();assert.equal(f.posts.length,1);
  await f.button('Retry start').click();await expect(f.page.getByText('Start confirmed by the fixture.',{exact:true})).toBeVisible();
  assert.equal(f.posts.length,2);assert.equal(f.effects.size,1);assert.deepEqual(f.posts[0],f.posts[1]);
  await f.checkStatus();assert.equal(f.posts.length,2);
  await f.open();await f.button('Start another run').click();await expect.poll(()=>f.effects.size).toBe(2);assert.notEqual(f.posts[2].operationId,f.posts[0].operationId);
 });
 // Interrupt the real button after the first tab write, before the
 // pre-transport marker can be consumed. A reload restores normal storage.
 async function prepareAndReload(f){
  await f.open();
  await f.page.evaluate(()=>{
   const set=Storage.prototype.setItem;
   Storage.prototype.setItem=function(key,value){
    if(this===sessionStorage&&key.startsWith('workflow.hub.')&&this.getItem(key)!==null)
     throw Error('Fixture interruption before transmission');
    return set.call(this,key,value);
   };
  });
  await f.button().click();
  await expect(f.page.getByText('Fixture interruption before transmission',{exact:true})).toBeVisible();
  const saved=await f.page.evaluate(()=>JSON.parse(Object.entries(sessionStorage)
   .find(([k])=>k.startsWith('workflow.hub.'))[1]));
  assert.equal(saved.prepared,true);
  await f.page.reload();await f.open();
  await expect(f.button('Review previous start')).toBeEnabled();
  assert.equal(f.lookups.length,0);assert.equal(f.posts.length,0);
  return {operationId:saved.operationId,binding:saved.binding};
 }
 for(const outcome of ['confirm','cancel','revoked on second read']){
  await check('review pre-POST reload: '+outcome,{},async f=>{
   const original=await prepareAndReload(f);
   const dialogs=[],scopes=[];
   f.page.on('dialog',async dialog=>{
    dialogs.push(dialog.message());
    if(outcome==='cancel')await dialog.dismiss();else await dialog.accept();
   });
   f.lookup=({id,workflowId,operationId,binding},headers)=>{
    scopes.push(headers['x-review-workflow']??null);
    if(outcome==='revoked on second read'&&scopes.length===2)
     return {status:404,json:{error:'No verified match'}};
    if(!id)return {status:200,json:{reviewOnly:true,workflowId,operationId,binding}};
   };
   const offset=f.methods.length;
   await f.button('Review previous start').click();
   if(outcome==='confirm'){
    await expect(f.reference()).toContainText('Start confirmed');
    assert.deepEqual(f.posts,[{...original,workflowId:'fixture-hub',reviewedRetry:true}]);
    assert.equal(f.effects.size,1);
    await expect(f.reference()).toContainText(f.effects.get(original.operationId).id);
    assert.deepEqual(f.methods.slice(offset),[['runs/start-status','GET'],['runs/start-status','GET'],
     ['runs/start','POST'],['runs/start-status','GET']]);
    assert.deepEqual(scopes,['fixture-hub','fixture-hub',null]);
   }else{
    await expect.poll(()=>dialogs.length).toBe(1);
    await expect(f.button('Review previous start')).toBeEnabled();
    assert.deepEqual(scopes,outcome==='cancel'?['fixture-hub']:['fixture-hub','fixture-hub']);
    assert.equal(f.posts.length,0);assert.equal(f.effects.size,0);
   }
   assert.equal(dialogs.length,1);
   assert.match(dialogs[0],/may still be in flight/);
   assert.ok(dialogs[0].includes(original.operationId)&&dialogs[0].includes(f.me.identity));
   for(const read of f.lookups)assert.deepEqual(read,original);
  });
 }
 async function loseAndReload(f){
  f.start=()=>({abort:true});
  await f.open();await f.button().click();await expect(f.button('Retry start')).toBeEnabled();
  f.start=null;
  await f.page.reload();await f.open();await expect(f.button('Check previous start')).toBeEnabled();
  assert.equal(f.posts.length,1);assert.equal(f.lookups.length,0);
 }
 await check('reload after lost ACK resolves original operation by GET only',{history:'cap'},async f=>{
  await loseAndReload(f);
  const {operationId,binding}=f.posts[0],id=f.effects.get(operationId).id;
  const stored=await f.page.evaluate(()=>Object.entries(sessionStorage).filter(([k])=>k.startsWith('workflow.hub.')));
  assert.equal(stored.length,1);assert.deepEqual(JSON.parse(stored[0][1]),{operationId,binding});
  assert.ok(!JSON.stringify(stored).includes(f.me.identity));
  const before=f.methods.length;
  await f.button('Check previous start').click();await expect(f.reference()).toContainText(id);
  assert.deepEqual(f.methods.slice(before),[['runs/start-status','GET']]);
  assert.deepEqual(f.lookups,[{operationId,binding}]);assert.equal(f.effects.size,1);
  await f.open();await f.button('Start another run').click();await expect.poll(()=>f.effects.size).toBe(2);
  assert.notEqual(f.posts[1].operationId,operationId);
 });
 await check('reload holds unavailable, denied and contradictory evidence without POST',{},async f=>{
  await loseAndReload(f);
  for(const lookup of [()=>({status:404,json:{error:'No verified match'}}),
   ...[{operationId:randomUUID()},{workflowId:'other'},{binding:'wrong'},{id:'invalid'}].map(change=>r=>({status:200,json:{...r,...change}}))]){
   f.lookup=lookup;
   const count=f.lookups.length;
   await f.button('Check previous start').click();await expect.poll(()=>f.lookups.length).toBe(count+1);
   await expect(f.button('Check previous start')).toBeEnabled();
   await expect(f.button('Start another run')).toHaveCount(0);await expect(f.reference()).toHaveCount(0);
  }
  assert.equal(f.posts.length,1);assert.equal(f.effects.size,1);
  assert.ok(f.lookups.every(r=>r.operationId===f.posts[0].operationId));
  f.me.identity='next@example.invalid';await f.page.reload();await f.open();
  await expect(f.button()).toBeEnabled();await expect(f.button('Check previous start')).toHaveCount(0);
  assert.equal(f.posts.length,1);
 });
 for(const failure of ['malformed run ID','wrong workflow']){
  await check(failure+' holds until an explicit same-operation retry',{},async f=>{
   f.start=body=>({status:200,json:failure==='malformed run ID'?{id:'bad-id'}:
    {...f.effects.get(body.operationId),workflowId:'other-workflow'}});
   await f.open();await f.button().click();
   await expect(f.page.getByText(/Unconfirmed start response/)).toBeVisible();
   await expect(f.button('Retry start')).toBeEnabled();
   await expect(f.button('Start another run')).toHaveCount(0);
   await expect(f.page.locator('body')).not.toContainText('Start confirmed by the fixture.');
   assert.equal(f.posts.length,1);assert.equal(f.effects.size,1);
   f.start=null;await f.button('Retry start').click();
   await expect(f.reference()).toContainText(f.effects.get(f.posts[0].operationId).id);
   assert.equal(f.posts.length,2);assert.deepEqual(f.posts[0],f.posts[1]);assert.equal(f.effects.size,1);
  });
 }
 for(const history of ['empty','other','cap']){
  await check('acknowledged A omitted by '+history+' history, then visible',{history},async f=>{
   assert.deepEqual(f.me.permissions,['fixture-hub']);assert.equal(f.me.canReadRuns,true);
   const snapshot=f.data();
   assert.equal(snapshot.runs.length,{empty:0,other:1,cap:100}[history]);
   assert.ok(snapshot.runs.every(r=>r.workflowId==='read-only-b'));
   f.workspace=()=>({status:200,json:snapshot});
   await f.open();await f.button().click();await expect(f.button('Check status')).toBeEnabled();
   const op=f.posts[0].operationId,id=f.effects.get(op).id;
   assert.notEqual(id,op);await expect(f.reference()).toContainText(id);
   await expect(f.page.getByText('No runs yet',{exact:true})).toHaveCount(0);
   await f.checkStatus();await expect(f.reference()).toContainText('Status unavailable');
   await expect(f.reference()).toContainText(id);assert.equal(f.posts.length,1);
   // New authorized snapshot includes A; the read itself never starts work.
   snapshot.runs=[f.row(id),...snapshot.runs.slice(0,99)];
   await f.checkStatus();await expect(f.reference()).toContainText('Last visible status: failed');
   await expect(f.reference()).toContainText(id);assert.equal(f.posts.length,1);
   await f.open();await f.button('Start another run').click();await expect.poll(()=>f.effects.size).toBe(2);
   assert.equal(f.posts.length,2);assert.notEqual(f.posts[1].operationId,op);
   await expect(f.reference()).toContainText(f.effects.get(f.posts[1].operationId).id);
  });
 }
 await check('no history keeps the warning and own reference only',{history:'none'},async f=>{
  await f.open();await f.button().click();assert.equal(f.posts.length,0);
  await f.button('Start run').click();await expect(f.button('Check status')).toBeEnabled();
  await f.checkStatus();await expect(f.reference()).toContainText('Status unavailable');
  await expect(f.page.getByText('Run history needs Roles access')).toBeVisible();assert.equal(f.posts.length,1);
 });
 await check('Roles lock hides the reference and identity change clears it',{},async f=>{
  await f.open();await f.button().click();await expect(f.button('Check status')).toBeEnabled();
  const id=f.effects.get(f.posts[0].operationId).id;
  f.workspace=()=>({status:403,json:{error:'Denied',roles:{policyActive:false,workflowAuthorityActive:false}}});
  await f.checkStatus();await expect(f.page.locator('.locked-workspace')).toBeVisible();
  await expect(f.page.locator('body')).not.toContainText(id);
  f.me.identity='next@example.invalid';f.workspace=null;await f.button('Refresh workflows').click();
  await expect(f.page.locator('.shell')).toBeVisible();await expect(f.reference()).toHaveCount(0);
  await expect(f.page.locator('body')).not.toContainText(id);assert.equal(f.posts.length,1);
 });
 await check('acknowledged start survives failed refresh; retry only reads',{},async f=>{
  f.start=()=>{f.workspace=()=>({status:503,json:{error:'Synthetic refresh failure'}});};
  await f.open();await f.button().click();await expect(f.page.getByText(/Start confirmed by the fixture\. The list could not refresh/)).toBeVisible();
  assert.equal(f.posts.length,1);f.workspace=null;
  await f.page.getByRole('button',{name:'Retry workspace refresh'}).click();await expect(f.page.getByRole('button',{name:'Retry workspace refresh'})).toHaveCount(0);
  assert.equal(f.posts.length,1);assert.equal(f.effects.size,1);
 });
 await check('run-again lost reply reuses its original operation',{run:true},async f=>{
  let first=true;f.start=()=>first?(first=false,{abort:true}):null;
  await f.button('Run again').click();await expect(f.button('Retry start')).toBeEnabled();
  await f.button('Retry start').click();await expect(f.page.getByText('Start confirmed by the fixture.',{exact:true})).toBeVisible();
  assert.equal(f.posts.length,2);assert.equal(f.effects.size,1);assert.deepEqual(f.posts[0],f.posts[1]);
 });
 await check('run-again acknowledged retry refreshes without posting twice',{run:true},async f=>{
  f.start=()=>{f.workspace=()=>({status:503,json:{error:'Synthetic refresh failure'}});};
  const button=f.page.getByRole('button',{name:'Run again',exact:true});await button.click();
  await expect(f.page.getByText(/Start confirmed by the fixture\. The list could not refresh/)).toBeVisible();
  await f.checkStatus();assert.equal(f.posts.length,1);
  f.workspace=null;await f.checkStatus();await expect(f.button('Retry workspace refresh')).toHaveCount(0);assert.equal(f.posts.length,1);
  await f.button('Start another run').click();await expect.poll(()=>f.effects.size).toBe(2);
  assert.notEqual(f.posts[0].operationId,f.posts[1].operationId);
 });
 await check('racing drawer clicks send once',{},async f=>{
  const held=deferred();f.start=()=>held.promise;await f.open();
  await f.button().evaluate(b=>{b.click();b.click();});await expect.poll(()=>f.posts.length).toBe(1);held.resolve({status:200,json:{id:f.effects.get(f.posts[0].operationId).id}});
  await expect(f.page.getByText('Run created. Follow its progress below.',{exact:true})).toBeVisible();assert.equal(f.posts.length,1);
 });
 await check('late old-session acknowledgement cannot clear new sign-in busy state',{wallet:true},async f=>{
  const old=deferred(),login=deferred();f.start=()=>old.promise;f.wallet=()=>login.promise;
  await f.open();await f.button().click();await expect.poll(()=>f.posts.length).toBe(1);
  await f.page.evaluate(()=>window.fixtureAccountChange());await expect(f.page.locator('.shell')).toHaveCount(0);
  const signIn=f.page.getByRole('button',{name:/Ethereum/});await signIn.click();await expect(f.page.getByRole('button',{name:'Please wait…',exact:true}).last()).toBeDisabled();
  old.resolve({status:200,json:{id:f.effects.get(f.posts[0].operationId).id,notice:'OLD SESSION CONFIRMATION'}});
  await f.page.waitForTimeout(100);await expect(f.page.getByRole('button',{name:'Please wait…',exact:true}).last()).toBeDisabled();await expect(f.page.getByText('OLD SESSION CONFIRMATION')).toHaveCount(0);
  login.resolve();await expect(f.page.locator('.shell')).toBeVisible();await expect(f.page.getByText('OLD SESSION CONFIRMATION')).toHaveCount(0);assert.equal(f.posts.length,1);
 });
 await check('late old-session error cannot replace the signed-out shell',{wallet:true},async f=>{
  const old=deferred();f.start=()=>old.promise;await f.open();await f.button().click();await expect.poll(()=>f.posts.length).toBe(1);
  await f.page.evaluate(()=>window.fixtureAccountChange());old.resolve({status:503,json:{error:'OLD SESSION DENIAL',roles:{policyActive:false,workflowAuthorityActive:false}}});
  await f.page.waitForTimeout(100);await expect(f.page.locator('.shell')).toHaveCount(0);await expect(f.page.getByText('OLD SESSION DENIAL')).toHaveCount(0);
 });
 await check('existing Roles lock hides private controls and discards older success',{},async f=>{
  const old=deferred();let count=0;
  f.workspace=()=>++count===1?old.promise:{status:503,json:{error:'Roles fixture unavailable',roles:{policyActive:false,workflowAuthorityActive:false}}};
  await f.page.getByRole('button',{name:'Refresh workflows',exact:true}).click();await expect.poll(()=>count).toBe(1);
  await f.page.getByRole('button',{name:'Refresh workflows',exact:true}).click();await expect(f.page.locator('.locked-workspace')).toBeVisible();
  old.resolve({status:200,json:f.data()});await f.page.waitForTimeout(100);
  await expect(f.page.locator('.locked-workspace')).toBeVisible();await expect(f.page.getByRole('button',{name:'Export registry'})).toHaveCount(0);await expect(f.page.locator('.workflow-row')).toHaveCount(0);assert.equal(f.posts.length,0);
  f.workspace=null;await f.page.getByRole('button',{name:'Refresh workflows',exact:true}).click();await expect(f.page.locator('.workflow-row')).toBeVisible();
  for(const response of [
   {status:403,json:{error:'Synthetic Roles denial',roles:{policyActive:false,workflowAuthorityActive:false}}},
   {status:200,json:{...f.data(),me:{...f.me,workflowAuthorityActive:false}}}
  ]){
   f.workspace=()=>response;await f.page.getByRole('button',{name:'Refresh workflows',exact:true}).click();
   await expect(f.page.locator('.locked-workspace')).toBeVisible();await expect(f.page.getByRole('button',{name:'Export registry'})).toHaveCount(0);assert.equal(f.posts.length,0);
   f.workspace=null;await f.page.getByRole('button',{name:'Refresh workflows',exact:true}).click();await expect(f.page.locator('.workflow-row')).toBeVisible();
  }
 });
 console.log(JSON.stringify({passed:checks.length,failed:0,checks,evidence,scope:'synthetic browser API boundary; no backend/model/live-run proof'}));
}finally{await browser?.close();await new Promise(r=>server.close(r));}
