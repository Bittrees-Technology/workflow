// Compiled-UI regression with disposable fixture sessions. No real credentials or writes.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname} from 'node:path';
import {chromium,expect} from '@playwright/test';

const build=resolve(process.argv[2]||'dist');
const mime={'.html':'text/html','.js':'text/javascript','.css':'text/css'};
const server=createServer(async(req,res)=>{
 try{
  const path=new URL(req.url,'http://localhost').pathname;
  const file=resolve(build,path==='/'?'index.html':'.'+path);
  if(!file.startsWith(build+'/'))throw Error('Outside build');
  const body=await readFile(file);
  res.writeHead(200,{'content-type':mime[extname(file)]||'application/octet-stream'});res.end(body);
 }catch{res.writeHead(404);res.end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin='http://127.0.0.1:'+server.address().port;
const me={identity:'synthetic-role-holder@example.invalid',policyActive:true,workflowAuthorityActive:true,admin:true,managedProjects:[],permissions:[],canReadRuns:false};
const workflow={id:'synthetic',name:'Synthetic workflow',description:'Fixture only.',site:'crm',kind:'human',roles:['Reviewer'],steps:[],status:'active',control:'source'};
const result=workflows=>({me,workflows,sources:[],projectRoles:[],runs:[]});
const fault={error:'BGOV holdings could not be verified. Role permissions stay paused; retry shortly.'};
const emptyTitle='No workflows match your access and filters.';
const outageTitle='Workflows temporarily unavailable';

let browser;
try{
 browser=await chromium.launch();
 const page=await browser.newPage();
 await page.clock.install();
 let state='healthy',reads=0,releaseOld=null,staleFulfilled=null;
 await page.route('**/api/**',async route=>{
  const url=new URL(route.request().url());
  assert.equal(route.request().method(),'GET');
  if(url.pathname.startsWith('/api/sso/')){await route.fulfill({status:401,json:{error:'No fixture SSO'}});return;}
  assert.equal(url.pathname,'/api/workspace');reads++;
  if(state==='outage'){await route.fulfill({status:503,json:fault});return;}
  if(state==='stale'){
   await new Promise(resolve=>{releaseOld=resolve;});
   await route.fulfill({status:200,json:result([workflow])});
   staleFulfilled?.();return;
  }
  await route.fulfill({status:200,json:result(state==='healthy'?[workflow]:[])});
 });
 await page.goto(origin);
 await expect(page.getByRole('button',{name:/Synthetic workflow/})).toBeVisible();

 // Start an automatic request first; a later foreground result must win.
 state='stale';
 await page.clock.fastForward(31000);
 await expect.poll(()=>Boolean(releaseOld)).toBe(true);
 state='outage';
 await page.getByRole('button',{name:'Refresh workflows'}).click();
 const expectUnavailable=async()=>{
  await expect(page.getByRole('heading',{name:outageTitle})).toBeVisible();
  await expect(page.getByText(fault.error,{exact:true})).toBeVisible();
  await expect(page.getByRole('heading',{name:emptyTitle})).toHaveCount(0);
  await expect(page.getByText('Tracked workflows',{exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Export registry'})).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Add workflow'})).toHaveCount(0);
  await expect(page.getByRole('button',{name:/Synthetic workflow/})).toHaveCount(0);
 };
 await expectUnavailable();
 const finished=new Promise(resolve=>{staleFulfilled=resolve;});
 releaseOld();await finished;
 await page.clock.fastForward(31000);
 await expectUnavailable();
 assert.equal(reads,3,'no periodic request 30 seconds after upstream outage');

 // Manual retry remains available and a verified empty response is distinct.
 state='empty';
 await page.getByRole('button',{name:'Retry verification'}).click();
 await expect(page.getByRole('heading',{name:emptyTitle})).toBeVisible();
 await expect(page.getByText('Tracked workflows',{exact:true})).toBeVisible();
 await expect(page.getByRole('button',{name:'Export registry'})).toBeVisible();
 await expect(page.getByRole('heading',{name:outageTitle})).toHaveCount(0);
 await expect(page.getByText(fault.error,{exact:true})).toHaveCount(0);
 assert.equal(reads,4,'manual retry bypasses backoff');

 // A cold 503 is not a denied identity or an empty workspace.
 const cold=await browser.newPage();
 await cold.route('**/api/**',async route=>{
  assert.equal(new URL(route.request().url()).pathname,'/api/workspace');
  await route.fulfill({status:503,json:fault});
 });
 await cold.goto(origin);
 await expect(cold.getByRole('heading',{name:outageTitle})).toBeVisible();
 await expect(cold.getByRole('heading',{name:emptyTitle})).toHaveCount(0);
 // Gateways may return HTML, and rate limiters may return no body at all.
 for(const [label,failure] of [
  ['HTML 503',{status:503,contentType:'text/html',body:'<h1>Gateway offline (fixture)</h1>'}],
  ['empty 429',{status:429,body:''}],
 ]){
  const edge=await browser.newPage();
  await edge.clock.install();
  let edgeReads=0;
  await edge.route('**/api/**',async route=>{
   const path=new URL(route.request().url()).pathname;
   assert.equal(route.request().method(),'GET');
   if(path.startsWith('/api/sso/')){await route.fulfill({status:401,json:{error:'No fixture SSO'}});return;}
   assert.equal(path,'/api/workspace');
   edgeReads++;
   if(edgeReads===2){await route.fulfill(failure);return;}
   await route.fulfill({status:200,json:result(edgeReads===1?[workflow]:[])});
  });
  await edge.goto(origin);
  await expect(edge.getByRole('button',{name:/Synthetic workflow/})).toBeVisible();
  await edge.getByRole('button',{name:'Refresh workflows'}).click();
  await expect(edge.getByRole('heading',{name:outageTitle})).toBeVisible();
  await expect(edge.getByText('Unable to complete request.',{exact:true})).toBeVisible();
  await expect(edge.getByText(/Unexpected token|Unexpected end|Gateway offline/)).toHaveCount(0);
  await expect(edge.getByText('Tracked workflows',{exact:true})).toHaveCount(0);
  await expect(edge.getByRole('button',{name:'Export registry'})).toHaveCount(0);
  await edge.clock.fastForward(31000);
  assert.equal(edgeReads,2,label+' must suppress the next automatic refresh');
  await edge.getByRole('button',{name:'Retry verification'}).click();
  await expect(edge.getByRole('heading',{name:emptyTitle})).toBeVisible();
  assert.equal(edgeReads,3,label+' must permit manual recovery');
  await edge.close();
 }
 // The browser must discard an earlier authorized result after an account switch.
 const wallet=await browser.newPage();
 await wallet.clock.install();
 await wallet.addInitScript(()=>{
  const listeners=new Set();
  window.ethereum={on:(name,fn)=>{if(name==='accountsChanged')listeners.add(fn);},removeListener:(name,fn)=>{if(name==='accountsChanged')listeners.delete(fn);}};
  window.fixtureSwitchWallet=()=>{for(const fn of listeners)fn([]);};
 });
 let walletReads=0,walletLogouts=0,releaseWallet=null,walletFulfilled=null;
 await wallet.route('**/api/**',async route=>{
  const url=new URL(route.request().url()),path=url.pathname;
  if(path==='/api/auth/logout'){assert.equal(route.request().method(),'POST');walletLogouts++;await route.fulfill({status:200,json:{ok:true}});return;}
  assert.equal(route.request().method(),'GET');
  if(path.startsWith('/api/sso/')){await route.fulfill({status:401,json:{error:'No fixture SSO'}});return;}
  assert.equal(path,'/api/workspace');
  if(++walletReads===2)await new Promise(resolve=>{releaseWallet=resolve;});
  await route.fulfill({status:200,json:{...result([workflow]),me:{...me,identity:'0x'+'1'.repeat(40)}}});
  if(walletReads===2)walletFulfilled?.();
 });
 await wallet.goto(origin);
 await expect(wallet.getByRole('button',{name:/Synthetic workflow/})).toBeVisible();
 await wallet.clock.fastForward(31000);
 await expect.poll(()=>Boolean(releaseWallet)).toBe(true);
 await wallet.evaluate(()=>window.fixtureSwitchWallet());
 await expect(wallet.getByRole('heading',{name:'Sign in',exact:true})).toBeVisible();
 const walletFinished=new Promise(resolve=>{walletFulfilled=resolve;});
 releaseWallet();await walletFinished;
 await expect(wallet.getByRole('heading',{name:'Sign in',exact:true})).toBeVisible();
 await expect(wallet.getByRole('button',{name:/Synthetic workflow/})).toHaveCount(0);
 assert.equal(walletLogouts,1);
 console.log('Verified compiled Workflows UI: fail closed on JSON/HTML 503 and empty 429; no counts/export; late result ignored; automatic backoff; manual recovery shows true empty; cold failure stays retryable; account switch cannot restore an older authorized result.');
}finally{await browser?.close();await new Promise(r=>server.close(r));}
