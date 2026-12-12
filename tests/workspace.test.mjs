import test from 'node:test';import assert from 'node:assert/strict';import {PGlite} from '@electric-sql/pglite';import {readFileSync} from 'node:fs';import {createHash,randomUUID} from 'node:crypto';import {createHandler} from '../api/index.mjs';import {roleResource,identityContext,canViewWorkflow,canManageProject,projectRoleViews} from '../lib/access.mjs';
process.env.DATABASE_URL='postgres://isolated-test';process.env.APP_ORIGIN='https://workflow.bittrees.org';process.env.RESEND_API_KEY='synthetic-email-key';process.env.MAIL_FROM='Workflows <workflow@example.org>';
const db=new PGlite();await db.exec(`CREATE TABLE roles_identity_links(identity text PRIMARY KEY,profile_id uuid NOT NULL);CREATE TABLE roles_authority_head(singleton boolean PRIMARY KEY,revision integer,digest text);CREATE TABLE roles_authority_policies(digest text PRIMARY KEY,document jsonb);`);await db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));await db.exec(readFileSync(new URL('../sql/partnership-contract.sql',import.meta.url),'utf8'));
const sql=async(parts,...values)=>{let q=parts[0];values.forEach((v,i)=>q+='$'+(i+1)+parts[i+1]);return (await db.query(q,values)).rows;};sql.query=async(q,values)=>(await db.query(q,values)).rows;
const hash=v=>createHash('sha256').update(v).digest('hex'),wallet='0x'+'a'.repeat(40),member='0x'+'b'.repeat(40),unrelated='0x'+'c'.repeat(40),profile=randomUUID(),adminProfile=randomUUID(),partner='0x'+'d'.repeat(40),project='project-admin@example.org',linked='member@example.org',adminEmail='admin@example.org';
const role=(id,actions,authentication='verified-identity')=>({id,scope:'workflow',actions,authentication});const grant=(id,principal,role,resources)=>({id,principal,role,resources,expiresAt:new Date(Date.now()+500000).toISOString()});
const policy={revision:1,expiresAt:new Date(Date.now()+600000).toISOString(),scopes:[{id:'workflow',mode:'roles-authoritative'}],roles:[role('workflow.administrator',['workflow.manage'],'wallet'),role('bittrees.partner',['workflow.ecosystem.read','workflow.roles.read']),role('workflow.project.crm.administrator',['workflow.project.read','workflow.project.manage','workflow.roles.read']),role('workflow.role.crm.researcher',['workflow.role.read'])],grants:[grant('admin',wallet,'workflow.administrator',['registry']),grant('partner',partner,'bittrees.partner',['ecosystem']),grant('project',project,'workflow.project.crm.administrator',['project:crm']),grant('member',member,'workflow.role.crm.researcher',[roleResource('crm','Researcher')])],suspensions:[]};
await db.query("INSERT INTO roles_bgov_balances VALUES($1,420,100,$2,now(),now()+interval '30 seconds')",[partner,'0x'+'1'.repeat(64)]);
await db.query('INSERT INTO roles_authority_policies VALUES($1,$2)',['p1',policy]);await db.exec("INSERT INTO roles_authority_head VALUES(true,1,'p1')");
for(const [identity,profileId] of [[member,profile],[linked,profile],[wallet,adminProfile],[adminEmail,adminProfile]])await db.query('INSERT INTO roles_identity_links VALUES($1,$2)',[identity,profileId]);
for(const identity of [wallet,member,unrelated,partner,project,linked,adminEmail])await db.query("INSERT INTO workflow_sessions VALUES($1,$2,now()+interval '1 hour')",[hash(identity),identity]);
const def=(id,site,roles)=>({id,name:id+' private process',site,roles,kind:'human',control:'hub',description:'Private test-only process description.',steps:[{title:'Private process step',role:roles[0],description:'Private synthetic instructions.',mode:'human'}]});
const defs=[def('crm-owner-only','crm',['Owner']),def('crm-research-only','crm',['Researcher']),def('research-other-project','research',['Researcher'])];for(const w of defs)await db.query('INSERT INTO workflow_definitions(id,document) VALUES($1,$2)',[w.id,w]);
for(const w of defs)await db.query('INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document) VALUES($1,$2,$3,$4,$5)',[randomUUID(),w.id,wallet,randomUUID(),{status:'completed',name:w.name,steps:w.steps}]);

let sourceReads=0,sourceFailure=false,administrationProof=null;
const handler=createHandler({connect:()=>sql,readAdministration:async()=>administrationProof,sources:async()=>{sourceReads++;if(sourceFailure)throw Error("Source unavailable");return {workflows:[],sources:[]};}});
async function call(identity,path,method='GET',body={},handle=handler){let status,data;const res={setHeader(){},status(n){status=n;return this;},json(v){data=v;}};await handle({url:'/api/'+path,method,body,headers:{origin:'https://workflow.bittrees.org',cookie:identity?'__Host-workflow='+identity:''}},res);return {status,data};}
test('combined and legacy refreshes each read sources once and match permitted responses',async()=>{
 sourceReads=0;
 const me=await call(project,'me'),catalogue=await call(project,'catalogue'),runs=await call(project,'runs');
 assert.equal(sourceReads,1);
 sourceReads=0;const result=await call(project,'workspace');assert.equal(result.status,200);assert.equal(sourceReads,1);
 assert.deepEqual(result.data,{me:me.data,...catalogue.data,...runs.data});
 assert.ok(result.data.runs.every(r=>r.workflowId.startsWith('crm-')));
 assert.ok(!JSON.stringify(result.data).includes('research-other-project'));
});
test('anonymous workspace has no private metadata and never reads sources',async()=>{
 sourceReads=0;const r=await call(null,'workspace');assert.equal(r.status,200);assert.equal(sourceReads,0);
 assert.deepEqual(r.data,{me:{identity:null},workflows:[],sources:[],projectRoles:[],runs:[]});
});
test('each refresh rechecks authority; revoked access clears workflows and run history',async()=>{
 assert.equal((await call(project,'workspace')).data.runs.length,2);
 await db.query('UPDATE roles_authority_policies SET document=$1',[{...policy,suspensions:[{principal:project,scope:'workflow'}]}]);
 const r=await call(project,'workspace');assert.equal(r.data.me.canReadRuns,false);assert.deepEqual(r.data.runs,[]);assert.deepEqual(r.data.workflows,[]);
 await db.query('UPDATE roles_authority_policies SET document=$1',[policy]);
});
test('unrelated accounts and viewing-only members do not receive private receipts',async()=>{
 const outsider=await call(unrelated,'workspace');assert.deepEqual(outsider.data.workflows,[]);assert.deepEqual(outsider.data.runs,[]);
 const r=await call(member,'workspace');assert.deepEqual(r.data.workflows.map(w=>w.id),['crm-research-only']);assert.deepEqual(r.data.runs,[]);
});
test('next refresh returns current job state rather than caching previous receipts',async()=>{
 await db.query("UPDATE workflow_runs SET document=jsonb_set(document,'{status}','\"running\"') WHERE workflow_id=$1",['crm-owner-only']);
 assert.equal((await call(project,'workspace')).data.runs.find(r=>r.workflowId==='crm-owner-only').status,'running');
 await db.query("UPDATE workflow_runs SET document=jsonb_set(document,'{status}','\"completed\"') WHERE workflow_id=$1",['crm-owner-only']);
 assert.equal((await call(project,'workspace')).data.runs.find(r=>r.workflowId==='crm-owner-only').status,'completed');
});

test('run projection exposes bounded action metadata without governed fields',async()=>{
 const id=randomUUID(),crmId=randomUUID();
 await db.query('INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document) VALUES($1,$2,$3,$4,$5),($6,$2,$3,$7,$8)',[id,'crm-owner-only',wallet,randomUUID(),{status:'running',name:'Governed source work',kind:'human',workId:randomUUID(),acceptanceCriteria:[{statement:'private'}],sourceRef:{id:randomUUID()},steps:[{title:'Source step',status:'pending',mode:'human'}]},crmId,randomUUID(),{status:'running',name:'CRM assigned work',kind:'human',crmAssignmentId:randomUUID(),crmAssignmentDigest:'a'.repeat(64),steps:[{title:'CRM step',status:'pending',mode:'human'}]}]);
 try{
  const runs=(await call(project,'workspace')).data.runs,run=runs.find(item=>item.id===id),crmRun=runs.find(item=>item.id===crmId);
  assert.equal(run.manualCompletion,false);assert.equal(run.manualCompletionReason,'Complete this step in the source app.');assert.equal(run.canPause,false);assert.equal(run.canResume,false);assert.equal('acceptanceCriteria' in run,false);assert.equal('sourceRef' in run,false);
  assert.equal(crmRun.manualCompletion,false);assert.equal('crmAssignmentDigest' in crmRun,false);assert.equal('crmAssignmentId' in crmRun,false);
 }finally{await db.query('DELETE FROM workflow_runs WHERE id=ANY($1::uuid[])',[[id,crmId]]);}
});

test('unavailable sources never return a cached private workspace',async()=>{
 assert.equal((await call(project,'workspace')).status,200);
 sourceFailure=true;const r=await call(project,'workspace');assert.equal(r.status,503);assert.equal(r.data.workflows,undefined);sourceFailure=false;
});

test('former setup administrator cannot prepare a policy without a current role',async()=>{
 const former='0xe5350d96fc3161bf5c385843ec5ee24e8b465b2f';
 await db.query("INSERT INTO workflow_sessions VALUES($1,$2,now()+interval '1 hour')",[hash(former),former]);
 assert.equal((await call(former,'authority/proposal','POST')).status,403);
 assert.equal((await call(former,'me')).data.canPrepareProposal,false);
});

test('registry administrator can manage roles without private workflows or execution access',async()=>{
 administrationProof={enrolled:true,authoritative:true,actions:['project.admin'],checkedAt:Date.now(),expiresAt:Date.now()+5000,request:{project:'workflow',authenticatedWallet:unrelated,subjects:[unrelated]}};
 try{
  const r=await call(unrelated,'workspace');assert.equal(r.status,200);assert.equal(r.data.me.projectAdministrator,true);assert.equal(r.data.me.admin,false);assert.equal(r.data.me.canPrepareProposal,false);assert.deepEqual(r.data.workflows,[]);assert.deepEqual(r.data.runs,[]);assert.deepEqual(r.data.me.permissions,[]);
  assert.equal((await call(unrelated,'authority/proposal','POST')).status,403);
  administrationProof={...administrationProof,actions:[]};assert.equal((await call(unrelated,'workspace')).data.me.projectAdministrator,false);
  administrationProof={...administrationProof,actions:['project.admin'],expiresAt:Date.now()-1};assert.equal((await call(unrelated,'workspace')).data.me.projectAdministrator,false);
 }finally{administrationProof=null;}
});
test('registry role reviewer sees scoped role metadata and no private workflows or run evidence',async()=>{
 administrationProof={enrolled:true,authoritative:true,actions:['role.roles-reviewer'],checkedAt:Date.now(),expiresAt:Date.now()+5000,request:{project:'workflow',authenticatedWallet:unrelated,subjects:[unrelated],includeRoleMetadata:true},roleTemplates:[{id:'11111111-1111-4111-8111-111111111111',name:'Scoped role review',description:'Metadata only',scope:'project:workflow',revision:1,baseRoleIds:['ecosystem.workflow.roles-reviewer']}]};
 try{
  const r=await call(unrelated,'workspace');assert.equal(r.status,200);assert.equal(r.data.me.projectAdministrator,false);assert.equal(r.data.me.admin,false);assert.equal(r.data.me.canPrepareProposal,false);assert.deepEqual(r.data.workflows,[]);assert.deepEqual(r.data.runs,[]);assert.deepEqual(r.data.me.permissions,[]);
  assert.deepEqual(r.data.projectRoles.map(x=>x.project),['workflow']);assert.equal(r.data.projectRoles[0].canManage,false);assert.deepEqual(r.data.projectRoles[0].roles,[]);assert(r.data.projectRoles[0].policyRoles.some(x=>x.name==='Scoped role review'));
  assert.equal((await call(unrelated,'authority/proposal','POST')).status,403);
  administrationProof={...administrationProof,actions:[]};assert.deepEqual((await call(unrelated,'workspace')).data.projectRoles,[]);
 }finally{administrationProof=null;}
});

const activeRoles={
 authority:'https://roles.bittrees.org',controllerUrl:'https://tld.bittrees.org',policyActive:true,workflowAuthorityActive:true,
 policyRevision:1,policyExpiresAt:policy.expiresAt,policyExpired:false,workflowSuspended:false,
 consumerEnforcement:'required-at-execution',liveExecution:'not-verified'
};
const unavailable={status:503,data:{error:'Roles authority unavailable.',roles:{...activeRoles,policyActive:false,workflowAuthorityActive:false,policyRevision:null,policyExpiresAt:null,policyExpired:null,workflowSuspended:null}}};

test('signed-in Roles status reports policy and scope independently of grants or live acceptance',async()=>{
 for(const identity of [wallet,unrelated]){
  const {status,data}=await call(identity,'me');
  assert.equal(status,200);
  assert.deepEqual(data.roles,activeRoles);
  for(const key of ['authority','controllerUrl','policyActive','workflowAuthorityActive','policyRevision','policyExpiresAt','policyExpired','workflowSuspended'])assert.equal(data[key],data.roles[key]);
  assert.deepEqual((await call(identity,'workspace')).data.me.roles,activeRoles);
 }
 const observed={...policy,scopes:[{id:'workflow',mode:'observation-only'}]};
 await db.query('UPDATE roles_authority_policies SET document=$1',[observed]);
 try{
  const {data}=await call(wallet,'me');
  assert.deepEqual(data.roles,{...activeRoles,workflowAuthorityActive:false});
  assert.equal(data.admin,false);
  assert.deepEqual(data.permissions,[]);
  const workspace=await call(wallet,'workspace');
  assert.deepEqual(workspace.data.me.roles,data.roles);
  assert.deepEqual(workspace.data.workflows,[]);
  assert.deepEqual(workspace.data.runs,[]);
  assert.equal((await call(wallet,'runs/start','POST',{workflowId:defs[0].id,operationId:randomUUID()})).status,503);
 }finally{await db.query('UPDATE roles_authority_policies SET document=$1',[policy]);}
});

test('missing or stale policy blocks a previously authorized administrator before source reads or execution',async()=>{
 assert.equal((await call(wallet,'me')).data.admin,true);
 const before=sourceReads;
 try{
  for(const expiresAt of ['2020-01-01T00:00:00Z','invalid',null]){
   if(expiresAt)await db.query('UPDATE roles_authority_policies SET document=$1',[{...policy,expiresAt}]);
   else await db.exec("UPDATE roles_authority_head SET digest='missing'");
   for(const route of ['me','workspace','catalogue','runs','runs/start']){
    const expected=structuredClone(unavailable);
    if(expiresAt&&['me','workspace'].includes(route)){
     expected.data.roles.policyRevision=1;
     if(expiresAt!=='invalid'){
      expected.data.roles.policyExpiresAt='2020-01-01T00:00:00.000Z';
      expected.data.roles.policyExpired=true;
     }
    }
    assert.deepEqual(await call(wallet,route,route==='runs/start'?'POST':'GET',{workflowId:defs[0].id,operationId:randomUUID()}),expected);
   }
  }
  assert.equal(sourceReads,before);
 }finally{
  await db.query('UPDATE roles_authority_policies SET document=$1',[policy]);
  await db.exec("UPDATE roles_authority_head SET digest='p1'");
 }
});

test('Roles outages return only a bounded 503 despite a valid local Admin grant',async()=>{
 const operationId=randomUUID(),body={workflowId:defs[0].id,operationId};
 const outage=async()=>{throw Object.assign(Error('private provider details'),{status:401});};
 const readPolicy=(parts,...args)=>parts.join('?').includes('roles_workflow_policy()')?outage():sql(parts,...args);
 for(const [workflowSql,authoritySql] of [[sql,outage],[readPolicy,sql]]){
  const failed=createHandler({connect:()=>workflowSql,connectAuthority:()=>authoritySql,reportFailure:()=>{},
   readAdministration:async()=>null,sources:outage});
  assert.deepEqual(await call(wallet,'workspace','GET',{},failed),unavailable);
  assert.deepEqual(await call(wallet,'runs/start','POST',body,failed),unavailable);
 }
 assert.deepEqual(await sql`SELECT id FROM workflow_runs WHERE operation_id=${operationId}`,[]);
});

test('workflow suspension follows linked subjects without exposing principals or unrelated suspensions',async()=>{
 const suspensions=[{principal:member,scope:'workflow'},{principal:wallet,scope:'other'}];
 await db.query('UPDATE roles_authority_policies SET document=$1',[{...policy,suspensions}]);
 try{
  const {data}=await call(linked,'workspace');
  assert.deepEqual(data.me.roles,{...activeRoles,workflowSuspended:true});
  assert.equal(data.me.workflowSuspended,true);
  assert.deepEqual(data.workflows,[]);
  assert.ok(!JSON.stringify(data).includes(member));
  assert.equal((await call(wallet,'me')).data.workflowSuspended,false);
  assert.equal((await call(unrelated,'me')).data.workflowSuspended,false);
 }finally{await db.query('UPDATE roles_authority_policies SET document=$1',[policy]);}
});

test('registry validation identifies invalid fields and step positions',async()=>{
 const {id,...workflow}=defs[0];
 workflow.name=' ';
 workflow.steps=[{...workflow.steps[0],description:' '},{...workflow.steps[0],mode:'automated'}];
 const r=await call(wallet,'workflows/create','POST',{workflow});
 assert.equal(r.status,400);
 assert.deepEqual(r.data.issues.map(i=>i.path),[['name'],['steps',0,'description'],['steps',1,'mode']]);
 assert.ok(r.data.issues.every(i=>i.message&&!('input' in i)));
});

test('a lost device grant response recovers the exact owner row without granting twice',async t=>{
 const {approveDevice}=await import('../src/device-approval.mjs');
 const env={WORKFLOW_DEVICE_WORKER_ENABLED:'1',WORKFLOW_MCP_DEVICE_TOKEN:'x'.repeat(40),ROLES_MCP_DECISION_PUBLIC_KEY:'synthetic'};
 for(const [key,value] of Object.entries(env)){
  const old=process.env[key];process.env[key]=value;
  t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
 }
 const workflowId='synthetic-device',scope={label:'Reviewed Mac',principal:'agent:'+randomUUID(),tenant:'example',workspace:'team',workflowId};
 await sql`INSERT INTO workflow_definitions(id,document) VALUES(${workflowId},'{"adapter":"local-ai"}'::jsonb)`;
 const grant={...scope,id:randomUUID(),confirmed:true,expiresAt:null};
 await sql`UPDATE workflow_sessions SET authenticated_at=now()-interval '11 minutes' WHERE identity=${wallet}`;
 assert.equal((await call(wallet,'devices/grant','POST',grant)).status,403);
 await sql`UPDATE workflow_sessions SET authenticated_at=now() WHERE identity=ANY(${[wallet,unrelated]}::text[])`;
 assert.equal((await call(unrelated,'devices/grant','POST',grant)).status,403);
 assert.equal((await call(wallet,'devices/grant','POST',{...grant,principal:'agent:'+'-'.repeat(36)})).status,400);
 let writes=0,reads=0,body;
 async function api(path,b){
  const r=await call(wallet,path,b?'POST':'GET',b);
  assert.equal(r.status,200);
  if(b){body=b;writes++;throw Error('Connection interrupted after commit');}
  reads++;assert.equal(path,'devices?id='+body.id);
  if(reads===1)throw Error('Read interrupted');
  return JSON.parse(JSON.stringify(r.data));
 }
 await assert.rejects(approveDevice(api,wallet,scope,'900'),/Read interrupted/);
 const saved=await approveDevice(api,wallet,scope,'900');
 assert.equal(writes,1);assert.equal(reads,2);assert.equal(saved.id,body.id);
 assert.equal(saved.tenant,scope.tenant);assert.equal(saved.workspace,scope.workspace);
 assert.deepEqual((await call(unrelated,'devices?id='+saved.id)).data.devices,[]);
 assert.equal((await call(wallet,'devices?id=invalid')).status,400);
 assert.equal((await call(wallet,'devices/grant','POST',body)).status,403);
 assert.equal((await call(wallet,'devices')).data.devices.length,1);
 assert.equal((await call(wallet,'devices/revoke','POST',{id:saved.id,confirmed:true})).status,200);
 assert.ok((await call(wallet,'devices?id='+saved.id)).data.devices[0].revoked_at);
});

test('retry keeps the reviewed expiry and ID, and mismatched scope cannot be selected',async()=>{
 const {approveDevice}=await import('../src/device-approval.mjs');
 const scope={label:'Mac',principal:'agent:'+randomUUID(),tenant:'example',workspace:'team',workflowId:'workflow'};
 const writes=[];
 async function api(path,body){
  if(!body)return {enabled:true,devices:[]};
  writes.push(body);
  if(writes.length===1)throw Error('Offline');
  return {...scope,id:body.id,workflow_id:scope.workflowId,expires_at:body.expiresAt,workspace:'different'};
 }
 await assert.rejects(approveDevice(api,wallet,scope,'3600'),/could not be verified/);
 await assert.rejects(approveDevice(api,wallet,scope,'3600'),/does not match/);
 assert.equal(writes.length,2);
 assert.deepEqual(writes[1],writes[0]);
});
