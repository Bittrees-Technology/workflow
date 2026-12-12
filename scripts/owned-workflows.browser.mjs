// Local compiled-UI acceptance with synthetic API fixtures; no real account,
// authority grant, source connection or production request is used.
import {createServer} from 'node:http';
import {readFile,mkdir} from 'node:fs/promises';
import {resolve,extname} from 'node:path';
import assert from 'node:assert/strict';
import {chromium} from '@playwright/test';

const build=resolve(process.argv[2]||'dist'),out=process.argv[3]?resolve(process.argv[3]):null;
const types={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'};
const server=createServer(async(req,res)=>{try{const path=new URL(req.url,'http://localhost').pathname;const file=resolve(build,path==='/'?'index.html':'.'+path);if(!file.startsWith(build+'/'))throw Error('Outside build');const body=await readFile(file);res.writeHead(200,{'content-type':types[extname(file)]||'application/octet-stream'});res.end(body);}catch{res.writeHead(404);res.end();}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
let browser,page;
try{
 browser=await chromium.launch({headless:true});page=await browser.newPage({viewport:{width:1280,height:960}});
 const identity='synthetic-role-holder@example.invalid',scopeId='scope:'+'a'.repeat(64),workflows=[],runs=[],requests=[];let revoked=false,unavailable=false,firstCreate=null,conflict=true;
 await page.route('**/api/**',async route=>{
  const req=route.request(),url=new URL(req.url()),path=url.pathname.replace('/api/',''),body=req.postDataJSON();let data={};
  if(path==='workspace')data={me:{identity,policyActive:true,workflowAuthorityActive:true,admin:false,managedProjects:[],permissions:[],canReadRuns:false},workflows:[],sources:[],projectRoles:[],runs:[]};
  else if(path==='own/workspace'&&url.searchParams.get('scopesOnly')==='1'){
   data={projects:url.searchParams.get('project')==='crm'?['crm']:[]};
  }
  else if(path==='own/workspace')data=unavailable?{scopes:[],workflows:[],runs:[],reason:'source-unavailable'}:{scopes:!revoked&&url.searchParams.get('project')==='crm'?[scopeId,'scope:'+'b'.repeat(64)].map(id=>({id,project:'crm',roleId:'researcher',name:'Researcher',expiresAt:Date.now()+4900})):[],workflows:revoked?[]:workflows,runs:revoked?[]:runs,reason:revoked?'scope-denied':url.searchParams.get('project')==='crm'?'current-role':'not-enrolled'};
  else if(path==='own/create'){
   if(!firstCreate){firstCreate=body;await route.fulfill({status:503,json:{error:'Temporary outage'}});return;}
   assert.deepEqual(body,firstCreate);
   requests.push({path,body});assert.equal(body.project,'crm');assert.equal(body.scopeId,scopeId);assert.deepEqual(body.workflow.roles,['Researcher']);assert.equal(body.workflow.control,'hub');assert.ok(body.operationId);assert.ok(body.workflow.steps.every(s=>s.role==='Researcher'&&s.mode==='human'));
   workflows.push({...body.workflow,id:'own:synthetic-workflow',status:'active',revision:1,ownership:{owner:identity,project:'crm',scopeId,roleId:'researcher'}});data={id:workflows[0].id};
  }else if(path==='own/start'){
   requests.push({path,body});runs.push({id:'11111111-1111-4111-8111-111111111111',workflowId:workflows[0].id,name:workflows[0].name,kind:'human',revision:1,status:'running',steps:workflows[0].steps.map(s=>({...s,status:'pending'}))});data={id:runs[0].id};
  }else if(path==='own/status'){
   if(conflict){
    conflict=false;workflows[0].revision=4;
    await route.fulfill({status:409,json:{error:'Stale revision'}});return;
   }
   requests.push({path,body});assert.equal(body.revision,workflows[0].revision);workflows[0].status=body.status;workflows[0].revision++;data={id:body.workflowId};
  }else if(path==='own/update'){
   requests.push({path,body});assert.ok(body.operationId);assert.equal(body.revision,runs[0].revision);assert.equal(body.stepIndex,0);assert.equal(body.note,'Evidence reviewed within my role.');runs[0].steps[0]={...runs[0].steps[0],status:'completed',note:body.note};runs[0].revision++;data={id:body.runId};
  }else if(path.startsWith('sso/')){await route.fulfill({status:401,json:{error:'Synthetic fixture has no shared-session exchange'}});return;}
  else throw Error('Unexpected UI request: '+path);
  await route.fulfill({status:200,json:data});
 });
 await page.goto('http://127.0.0.1:'+server.address().port);
 await page.getByRole('button',{name:'My workflows',exact:true}).click();
 await page.getByRole('button',{name:'Find my projects',exact:true}).click();
 await page.getByLabel('Workflow project',{exact:true}).selectOption('crm');
 await page.getByRole('button',{name:'Build a workflow',exact:true}).click();
 const form=page.getByRole('form',{name:'Build my workflow'});
 await form.getByLabel('Use my role',{exact:true}).waitFor();
 assert.deepEqual(await form.getByLabel('Use my role',{exact:true}).locator('option').allTextContents(),['Researcher · aaaaaaaaaaaa','Researcher · bbbbbbbbbbbb']);
 await form.getByLabel('Use my role',{exact:true}).selectOption('scope:'+'b'.repeat(64));assert.equal(await form.getByLabel('Use my role',{exact:true}).inputValue(),'scope:'+'b'.repeat(64));await form.getByLabel('Use my role',{exact:true}).selectOption(scopeId);
 await form.getByLabel('Workflow name',{exact:true}).fill('My evidence review');await form.getByLabel('What does it do?',{exact:true}).fill('Review sources and record evidence within my assigned role.');
 await form.getByLabel('Step 1 name',{exact:true}).fill('Review evidence');await form.getByLabel('Instructions for step 1',{exact:true}).fill('Read and record the source evidence.');
 await form.getByRole('button',{name:'Add step',exact:true}).click();await form.getByLabel('Step 2 name',{exact:true}).fill('Record conclusion');await form.getByLabel('Instructions for step 2',{exact:true}).fill('Record the reviewed conclusion.');
 if(out){await mkdir(out,{recursive:true});await page.screenshot({path:resolve(out,'builder.png'),fullPage:true});}
 await form.getByRole('button',{name:'Save my workflow',exact:true}).click();
 await page.getByText(/Your draft is still open/).waitFor();
 assert.equal(await form.getByLabel('Step 2 name',{exact:true}).inputValue(),'Record conclusion');
 await form.getByRole('button',{name:'Save my workflow',exact:true}).click();
 await page.getByRole('heading',{name:'My evidence review',exact:true}).waitFor();
 await page.getByRole('button',{name:'Start workflow',exact:true}).click();
 await page.getByRole('textbox',{name:'Evidence for Review evidence',exact:true}).fill('Evidence reviewed within my role.');await page.getByRole('button',{name:'Complete step',exact:true}).click();
 await page.getByRole('textbox',{name:'Evidence for Record conclusion',exact:true}).waitFor();
 await page.getByRole('button',{name:'Pause in hub',exact:true}).click();
 await page.getByText(/Current revision 4 is active/).waitFor();
 await page.getByRole('button',{name:'Pause in hub',exact:true}).click();await page.getByRole('button',{name:'Resume in hub',exact:true}).waitFor();assert.ok(await page.getByRole('button',{name:'Start workflow',exact:true}).isDisabled());
 await page.getByRole('button',{name:'Resume in hub',exact:true}).click();await page.getByRole('button',{name:'Pause in hub',exact:true}).waitFor();
 if(out){await page.screenshot({path:resolve(out,'workflow-and-run.png'),fullPage:true});await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),'Mobile viewport must not overflow horizontally');await page.screenshot({path:resolve(out,'mobile.png'),fullPage:true});await page.setViewportSize({width:1280,height:960});}
 revoked=true;await page.getByRole('button',{name:'Check my roles',exact:true}).click();await page.getByRole('heading',{name:'No verified role for building workflows',exact:true}).waitFor();assert.equal(await page.getByRole('heading',{name:'My evidence review',exact:true}).count(),0);assert.equal(await page.getByRole('button',{name:'Build a workflow',exact:true}).count(),0);
 unavailable=true;await page.getByRole('button',{name:'Check my roles',exact:true}).click();await page.getByRole('heading',{name:'Role verification is temporarily unavailable',exact:true}).waitFor();assert.equal(await page.getByRole('heading',{name:'No verified role for building workflows',exact:true}).count(),0);assert.equal(await page.getByRole('button',{name:'Build a workflow',exact:true}).count(),0);
 assert.deepEqual(requests.map(r=>r.path),['own/create','own/start','own/update','own/status','own/status']);
 console.log(JSON.stringify({passed:true,checks:['scoped project discovery','503 preserves draft and operation','409 refreshes revision','scoped builder','same-name private scopes can be distinguished and selected','role-bound steps','create and start','completion evidence','pause and resume','revocation clears private UI','source outage clears authority without claiming roles are absent','desktop and mobile layout'],mutations:requests.length}));
}catch(error){if(out&&page){await mkdir(out,{recursive:true});await page.screenshot({path:resolve(out,'failure.png'),fullPage:true});console.error((await page.locator('body').innerText()).slice(0,5000));}throw error;}finally{await browser?.close();await new Promise(r=>server.close(r));}
