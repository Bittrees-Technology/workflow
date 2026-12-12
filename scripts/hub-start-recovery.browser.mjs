// Isolated compiled-browser acceptance. API effects are synthetic counters only;
// no wallet, model, source, authority grant, or production request is used.
import assert from 'node:assert/strict';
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
async function fixture({wallet=false,run=false}={}){
 const context=await browser.newContext(),page=await context.newPage();
 await page.clock.install();
 if(wallet)await page.addInitScript(()=>{
  const listeners=new Set();window.fixtureAccountChange=()=>listeners.forEach(fn=>fn(['0x2222222222222222222222222222222222222222']));
  window.ethereum={on:(n,fn)=>{if(n==='accountsChanged')listeners.add(fn);},removeListener:(n,fn)=>listeners.delete(fn),
   request:async({method})=>method==='eth_requestAccounts'?['0x2222222222222222222222222222222222222222']:'fixture-signature'};
 });
 const me={identity:wallet?'0x1111111111111111111111111111111111111111':'fixture@example.invalid',policyActive:true,workflowAuthorityActive:true,admin:true,managedProjects:[],permissions:['fixture-hub'],canReadRuns:true,deviceWorkerEnabled:false};
 const workflow={id:'fixture-hub',revision:1,name:'Synthetic hub workflow',description:'Synthetic note-free workflow; no model or source action.',site:'workflow',roles:['Operator'],kind:'automated',adapter:'roles-health',control:'hub',status:'active',steps:[{title:'Synthetic step',description:'Fixture only.',role:'Operator',mode:'automated'}]};
 const failed={id:'11111111-1111-4111-8111-111111111111',workflowId:workflow.id,name:workflow.name,kind:'automated',status:'failed',steps:[{...workflow.steps[0],status:'failed'}],revision:1,createdAt:new Date().toISOString()};
 const f={page,context,me,posts:[],effects:new Map(),reads:0,workspace:null,start:null,wallet:null};
 f.data=()=>({me:{...me},workflows:[workflow],sources:[],projectRoles:[],runs:run?[failed]:[]});
 // Block every non-loopback request, including shared-session handoffs.
 await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
 await page.route('**/api/**',async route=>{
  const req=route.request(),path=new URL(req.url()).pathname.slice(5);let response;
  if(path==='workspace'){f.reads++;response=await f.workspace?.()||{status:200,json:f.data()};}
  else if(path==='runs/start'){
   const body=req.postDataJSON();f.posts.push(body);
   if(!f.effects.has(body.operationId))f.effects.set(body.operationId,{id:body.operationId,notice:'Start confirmed by the fixture.'});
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
 f.open=async()=>{await page.getByRole('button',{name:'Workflows',exact:false}).filter({has:page.locator('.nav-count')}).click();await page.locator('.workflow-row').click();};
 f.button=()=>page.getByRole('button',{name:'Run workflow',exact:true});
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
  await f.open();await f.button().click();await expect(f.button()).toBeEnabled();assert.equal(f.posts.length,1);
  await f.button().click();await expect(f.page.getByText('Start confirmed by the fixture.',{exact:true})).toBeVisible();
  assert.equal(f.posts.length,2);assert.equal(f.effects.size,1);assert.deepEqual(f.posts[0],f.posts[1]);
  await f.open();await f.button().click();await expect.poll(()=>f.effects.size).toBe(2);assert.notEqual(f.posts[2].operationId,f.posts[0].operationId);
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
  const button=f.page.getByRole('button',{name:'Run again',exact:true});await button.click();await expect(button).toBeEnabled();
  await button.click();await expect(f.page.getByText('Start confirmed by the fixture.',{exact:true})).toBeVisible();
  assert.equal(f.posts.length,2);assert.equal(f.effects.size,1);assert.deepEqual(f.posts[0],f.posts[1]);
 });
 await check('run-again acknowledged retry refreshes without posting twice',{run:true},async f=>{
  f.start=()=>{f.workspace=()=>({status:503,json:{error:'Synthetic refresh failure'}});};
  const button=f.page.getByRole('button',{name:'Run again',exact:true});await button.click();
  await expect(f.page.getByText(/Start confirmed by the fixture\. The list could not refresh/)).toBeVisible();
  await button.click();await expect(button).toBeEnabled();assert.equal(f.posts.length,1);
  f.workspace=null;await button.click();await expect(f.page.getByText('Start confirmed by the fixture.',{exact:true})).toBeVisible();assert.equal(f.posts.length,1);
 });
 await check('racing drawer clicks send once',{},async f=>{
  const held=deferred();f.start=()=>held.promise;await f.open();
  await f.button().evaluate(b=>{b.click();b.click();});await expect.poll(()=>f.posts.length).toBe(1);held.resolve({status:200,json:{id:f.posts[0].operationId}});
  await expect(f.page.getByText('Run created. Follow its progress below.',{exact:true})).toBeVisible();assert.equal(f.posts.length,1);
 });
 await check('late old-session acknowledgement cannot clear new sign-in busy state',{wallet:true},async f=>{
  const old=deferred(),login=deferred();f.start=()=>old.promise;f.wallet=()=>login.promise;
  await f.open();await f.button().click();await expect.poll(()=>f.posts.length).toBe(1);
  await f.page.evaluate(()=>window.fixtureAccountChange());await expect(f.page.locator('.shell')).toHaveCount(0);
  const signIn=f.page.getByRole('button',{name:/Ethereum/});await signIn.click();await expect(f.page.getByRole('button',{name:'Please wait…',exact:true}).last()).toBeDisabled();
  old.resolve({status:200,json:{id:f.posts[0].operationId,notice:'OLD SESSION CONFIRMATION'}});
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
