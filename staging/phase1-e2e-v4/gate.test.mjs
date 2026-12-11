import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,generateKeyPairSync,sign,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createRequire,registerHooks} from 'node:module';

const pins={workflow:'a81ceed06a731c561b355ba1769ac60e5a3470e2',crm:'e0eb61ba21607d03500166b5c73b9156f7f8fd8f',index:'9853195326c5b408f6ad4f221be6fe76d0c5e433',mcp:'297c09ffca94b0dc0070473951f31c6ff7705f25',ai:'170a57bb65cbdff2f99975ca050fd0d22207a97d'};
const roots=Object.fromEntries(Object.keys(pins).map(name=>{const p=process.env['DAO_E2E_'+name.toUpperCase()+'_REPO'];assert.ok(p,'Set DAO_E2E_'+name.toUpperCase()+'_REPO');return [name,resolve(p)];}));
const git=(name,...args)=>execFileSync('git',['-C',roots[name],...args],{encoding:'utf8'}).trim();
const scopes={workflow:['api','lib','adapters','shared','staging/dao-pilot','schema.sql','migrations','sql','package.json','package-lock.json'],crm:['app','lib','shared','package.json','package-lock.json'],index:['api','lib','shared','sites.json','build.mjs','package.json','package-lock.json']};
function sources(){
 for(const [name,sha] of Object.entries(pins))assert.equal(git(name,'rev-parse',sha+'^{commit}'),sha);
 for(const [name,paths] of Object.entries(scopes)){
  if(name==='workflow')git(name,'merge-base','--is-ancestor',pins[name],'HEAD');
  else assert.equal(git(name,'rev-parse','HEAD^{tree}'),git(name,'rev-parse',pins[name]+'^{tree}'));
  git(name,'diff','--exit-code',pins[name],'--',...paths);
 }
}
// Read-only dependency resolution for a source checkout whose dependency cache
// has been retired. No symlinks, source edits, installs or code substitution.
let dependencyHook;
if(process.env.DAO_E2E_CRM_DEPS_REPO){
 const donor=resolve(process.env.DAO_E2E_CRM_DEPS_REPO);
 assert.equal(readFileSync(resolve(donor,'package-lock.json'),'utf8'),readFileSync(resolve(roots.crm,'package-lock.json'),'utf8'));
 dependencyHook=registerHooks({resolve(specifier,context,next){
  try{return next(specifier,context);}catch(error){
   if(error.code!=='ERR_MODULE_NOT_FOUND'||!context.parentURL?.startsWith(pathToFileURL(roots.crm+'/').href)||!/^(?:@|[a-z])/.test(specifier)||specifier.startsWith('node:'))throw error;
   return next(specifier,{...context,parentURL:pathToFileURL(resolve(donor,'package.json')).href});
  }
 }});
}
const load=(name,path)=>import(pathToFileURL(resolve(roots[name],path)).href);
const pair=()=>{const p=generateKeyPairSync('ed25519');return {private:p.privateKey.export({type:'pkcs8',format:'pem'}),public:p.publicKey.export({type:'spki',format:'pem'})};};
const http=async(handler,request)=>{let status,data;await handler(request,{setHeader(){},status(s){status=s;return this;},json(d){data=d;}});return {status,data};};
let db,PGliteEngine,dbDirectory,validationEnvelope,approvalReference,noteId,noteOperationId,finalOperationId,finalBody,noteInput,rejectionEvidence,recoveryEvidence,humanRequest,priorPool,priorFetch,priorEnv,crm,work,wfSql,sourcePacket,canonicalPacket,intake,run,policy,claim,decision,
 keySource,keyCrm,keyRoles,keyWorkflow,keyValidator,indexCrypto,workflowHandler,indexReply,sourceRun,fixture,completionEnvelope,crmAuth,sessionProof,gateHold,currentCrmItem;
let networkCalls=0,deterministicResults=0,sourceFailure;
const envKeys=['DATABASE_URL','CRM_WORK_ITEMS_ENABLED','CRM_WORK_SOURCE_INTAKE_ENABLED','CRM_WORK_EVENT_PRIVATE_KEY','WORK_SOURCE_PUBLIC_KEYS_JSON','WORK_SOURCE_MAPPINGS_JSON','WORKFLOW_WORK_INTAKE_ENABLED','CRM_WORK_EVENT_PUBLIC_KEY','WORKFLOW_DEVICE_WORKER_ENABLED','WORKFLOW_MCP_DEVICE_TOKEN','ROLES_MCP_DECISION_PUBLIC_KEY','WORKFLOW_WORK_ADMISSION_ENABLED','AUTH_SECRET','WORKFLOW_WORK_EVENT_PUBLIC_KEY','WORK_VALIDATOR_PUBLIC_KEYS_JSON'];
const noNetwork=()=>{networkCalls++;throw Error('External application transport forbidden');};
const use=async schema=>db.exec('SET search_path TO '+schema+',pg_catalog');
const query=async(q,p=[])=>(await db.query(q,p)).rows;
const count=async(schema,table)=>(await query('SELECT count(*)::int AS n FROM '+schema+'.'+table))[0].n;

before(async()=>{
 sources();priorEnv=Object.fromEntries(envKeys.map(k=>[k,process.env[k]]));priorFetch=globalThis.fetch;globalThis.fetch=noNetwork;
 priorPool=globalThis.crmPool;
 const require=createRequire(resolve(roots.workflow,'package.json'));
 ({PGlite:PGliteEngine}=require('@electric-sql/pglite'));
 dbDirectory=process.env.DAO_E2E_DB_DIR;assert.ok(dbDirectory,'Set a registered disposable DAO_E2E_DB_DIR');assert.equal(readdirSync(dbDirectory).length,0,'Never open an existing data directory as a fresh fixture');
 db=new PGliteEngine(dbDirectory);
 const [crmDb,crmItems,crmSources,crmSchema,sourceSchema,crmModel,crmCrypto,wfApi,wfDevice,wfProof,idxSource,idxRoute,idxCrypto]=await Promise.all([
  load('crm','lib/db.ts'),load('crm','lib/work-items.ts'),load('crm','lib/work-source-intake.ts'),load('crm','lib/work-item-schema.ts'),load('crm','lib/work-source-schema.ts'),load('crm','lib/model.ts'),load('crm','lib/work-item-crypto.ts'),
  load('workflow','api/index.mjs'),load('workflow','lib/device-worker.mjs'),load('workflow','lib/device-roles-proof.mjs'),
  load('index','lib/correction-work-source.mjs'),load('index','api/corrections.mjs'),load('index','lib/work-event.mjs'),
 ]);
 crm={...crmItems,...crmSources,...crmCrypto,...await load('crm','lib/service.ts')};crmAuth=await load('crm','lib/auth.ts');sessionProof=await load('crm','shared/sso/session-proof.mjs');work={api:wfApi,device:wfDevice,proof:wfProof,intake:await load('workflow','lib/work-intake.mjs'),admission:await load('workflow','lib/work-admission.mjs')};indexCrypto=idxCrypto;
 await db.exec('CREATE SCHEMA dao_crm;CREATE SCHEMA dao_workflow');
 await use('dao_crm');await db.exec(crmDb.schema);await db.exec(crmSchema.workItemSchema);await db.exec(sourceSchema.workSourceSchema);await db.exec((await load('crm','lib/work-revision-schema.ts')).workRevisionSchema);
 // The real CRM transaction/membership/record code uses this Pg-compatible local
 // connection. Only storage transport is adapted; no business verifier is mocked.
 const client={async query(q,p=[]){const r=await db.query(q,p);return {...r,rowCount:r.rows.length||r.affectedRows||0};},release(){}};
 globalThis.crmPool={query:client.query,async connect(){return client;}};
 // pg reports SELECT rowCount from the returned rows. PGlite affectedRows is
 // zero for SELECT even when it returns rows; preserve real reference checks.
 assert.equal((await client.query('SELECT 1 AS probe')).rowCount,1);
 assert.equal((await client.query('SELECT 1 WHERE false')).rowCount,0);
 fixture={ownerId:randomUUID(),workspaceId:randomUUID(),projectId:randomUUID(),connectionId:randomUUID(),principal:'agent:'+randomUUID(),ownerWallet:'0x'+'a'.repeat(40),tenant:'dao-fixture',delegationId:randomUUID(),credentialId:'c'.repeat(64),runtimeBindingDigest:'d'.repeat(64),token:'fixture-gateway-'+randomUUID()};
 keySource=pair();keyCrm=pair();keyRoles=pair();keyWorkflow=pair();keyValidator=pair();
 await query("INSERT INTO users(id,name) VALUES($1,'Fictional Index owner')",[fixture.ownerId]);
 await query("INSERT INTO workspaces(id,name) VALUES($1,'Isolated DAO fixture')",[fixture.workspaceId]);
 await query("INSERT INTO members(workspace_id,user_id,role) VALUES($1,$2,'owner')",[fixture.workspaceId,fixture.ownerId]);
 await query("INSERT INTO records(id,workspace_id,kind,data) VALUES($1,$2,'projects',$3)",[fixture.projectId,fixture.workspaceId,crmModel.recordSchema.parse({name:'Fictional Index project'})]);
 Object.assign(process.env,{DATABASE_URL:'fixture-only-global-pool-not-a-network-connection',CRM_WORK_ITEMS_ENABLED:'1',CRM_WORK_SOURCE_INTAKE_ENABLED:'1',CRM_WORK_EVENT_PRIVATE_KEY:keyCrm.private,
  WORK_SOURCE_PUBLIC_KEYS_JSON:JSON.stringify({'https://index.bittrees.org':keySource.public}),WORKFLOW_WORK_INTAKE_ENABLED:'1',CRM_WORK_EVENT_PUBLIC_KEY:keyCrm.public,
  WORKFLOW_DEVICE_WORKER_ENABLED:'1',WORKFLOW_WORK_ADMISSION_ENABLED:'1',AUTH_SECRET:createHash('sha256').update(randomUUID()).digest('hex'),WORKFLOW_WORK_EVENT_PUBLIC_KEY:keyWorkflow.public,WORK_VALIDATOR_PUBLIC_KEYS_JSON:JSON.stringify({'fixture-independent-reviewer':keyValidator.public}),WORKFLOW_MCP_DEVICE_TOKEN:fixture.token,ROLES_MCP_DECISION_PUBLIC_KEY:keyRoles.public});
 await use('dao_workflow');await db.exec(`CREATE TABLE roles_identity_links(identity text PRIMARY KEY,profile_id uuid NOT NULL);
 CREATE TABLE roles_authority_head(singleton boolean PRIMARY KEY,revision integer,digest text);CREATE TABLE roles_authority_policies(digest text PRIMARY KEY,document jsonb);`);
 await db.exec(readFileSync(resolve(roots.workflow,'schema.sql'),'utf8'));
 await db.exec(readFileSync(resolve(roots.workflow,'sql/partnership-contract.sql'),'utf8'));
 for(const path of ['002-device-worker.sql','003-crm-assignment.sql','004-crm-note-review.sql','005-crm-note-readback.sql','006-work-intake.sql','007-work-device-admission.sql'])await db.exec(readFileSync(resolve(roots.workflow,'migrations',path),'utf8'));
 const wfId='index-correction-review-v1';fixture.workflowId=wfId;
 const expiry=new Date(Date.now()+600000).toISOString();
 policy={expiresAt:expiry,scopes:[{id:'workflow',mode:'roles-authoritative'}],roles:[{id:'fixture-executor',scope:'workflow',authentication:'wallet',actions:['workflow.execute']},{id:'fixture-index-reviewer',scope:'workflow',authentication:'verified-identity',actions:['workflow.role.read']}],
 grants:[{role:'fixture-executor',principal:fixture.ownerWallet,resources:[wfId],expiresAt:expiry},{role:'fixture-index-reviewer',principal:fixture.principal,resources:['project:index:role:index-reviewer'],expiresAt:expiry}],suspensions:[]};
 await query('INSERT INTO roles_authority_policies VALUES($1,$2)',[crm.digest(policy),policy]);await query('INSERT INTO roles_authority_head VALUES(true,1,$1)',[crm.digest(policy)]);
 const definition={name:'Index deterministic review proposal',site:'index',roles:['index-reviewer'],kind:'automated',control:'hub',adapter:'local-ai',steps:[{title:'Draft a fictional correction',description:'Return one deterministic draft only; no publication.',mode:'automated',role:'index-reviewer'}]};
 await query('INSERT INTO workflow_definitions(id,document) VALUES($1,$2)',[wfId,definition]);
 wfSql=(parts,...args)=>query(parts.reduce((q,p,i)=>q+(i?'$'+i:'')+p,''),args);wfSql.query=query;
 await wfDevice.grantDevice(wfSql,fixture.ownerWallet,{id:fixture.connectionId,principal:fixture.principal,workflowId:wfId,tenant:fixture.tenant,workspace:fixture.workspaceId,label:'Synthetic scoped device',expiresAt:expiry,confirmed:true});
 workflowHandler=wfApi.createHandler({connect:()=>wfSql,connectAuthority:()=>wfSql,fetcher:noNetwork,readAdministration:async()=>null,reportFailure:r=>{throw Error('Unexpected Workflow service error '+JSON.stringify(r));}});
 fixture.correctionId=randomUUID();
 const indexTarget=await load('index','lib/correction-work-item.mjs');
 const target=indexTarget.readIndexTarget('news');
 const reviewedRef={kind:'index-correction',id:fixture.correctionId,siteId:'news',pageUrl:target.pageUrl,contentRevision:target.contentRevision,sourceUrl:'https://example.org/dao-fixture'};
 const mapping={source:'index',sourceRef:reviewedRef,workspaceId:fixture.workspaceId,projectId:fixture.projectId,ownerId:fixture.ownerId};
 // The fixture approves one exact source mapping before receiving the event.
 process.env.WORK_SOURCE_MAPPINGS_JSON=JSON.stringify({'https://index.bittrees.org':{[crm.digest(reviewedRef)]:mapping}});
 const pilot=idxSource.createCorrectionPilot({crm:{kind:'fixture-only'},receiver:{kind:'fixture-only',async receive(packet){
  sourcePacket=packet;
  await use('dao_crm');try{intake=await crm.intakeSourceWork(packet);}catch(error){sourceFailure={message:error.message,status:error.status,code:error.code};throw error;}
  [canonicalPacket]=await query('SELECT envelope FROM crm_work_item_outbox WHERE event_id=$1',[intake.eventId]);canonicalPacket=canonicalPacket.envelope;
  return {workId:intake.workItem.workId};
 }},publisher:{kind:'fixture-only'},privateKey:keySource.private,validationTrust:{},projectId:fixture.projectId,ownerId:fixture.ownerId});
 indexReply=await http(idxRoute.createHandler({pilot,env:{INDEX_CORRECTIONS_SECRET:'fixture-source-'+randomUUID()},fetcher:noNetwork}),{url:'/api/corrections',method:'POST',headers:{origin:'https://index.bittrees.org','content-type':'application/json'},body:{id:fixture.correctionId,site:'news',details:'Replace the fictional count with the explicitly cited fixture count.',source:'https://example.org/dao-fixture',contact:''}});
 sourceRun=pilot;
 assert.equal(indexReply.status,202,JSON.stringify({indexReply,sourceFailure}));
 assert.ok(canonicalPacket,'The source intake must commit its canonical outbox event.');
});
after(async()=>{
 try{
  sources();
  if(db&&intake&&process.env.DAO_E2E_EVIDENCE_FILE){
   const evidence={pins,fixture:{...fixture,token:undefined},sourceEventId:sourcePacket?.event.eventId,canonicalEventId:canonicalPacket?.event.eventId,workId:intake?.workItem.workId,taskId:intake?.taskId,runId:run?.data.runId,
    sourceDigest:sourcePacket?crm.digest(sourcePacket):null,canonicalDigest:canonicalPacket?crm.digest(canonicalPacket):null,sourceRefDigest:intake?crm.digest(intake.workItem.sourceRef):null,
    indexStatus:indexReply?.status,workflowStatus:run?.status,claim,claimOperationId:decision?.decision.request.operationId,
    counters:{crmWorkItems:await count('dao_crm','crm_work_items'),crmTasks:(await query("SELECT count(*)::int AS n FROM dao_crm.records WHERE kind='tasks'"))[0].n,canonicalEvents:await count('dao_crm','crm_work_item_outbox'),workflowRuns:await count('dao_workflow','workflow_runs'),deviceJobs:await count('dao_workflow','workflow_device_jobs'),sourceReceipts:await count('dao_crm','crm_work_source_events'),deterministicResults,actualModelInvocations:0,crmNotes:(await query("SELECT count(*)::int AS n FROM dao_crm.records WHERE kind='notes'"))[0].n,crmDecisions:await count('dao_crm','crm_work_item_decisions'),humanApprovals:await count('dao_crm','crm_work_human_approvals'),validations:await count('dao_workflow','workflow_work_validations'),completions:await count('dao_workflow','workflow_work_completion_outbox'),networkCalls},
    gateHold,completionEnvelope,validationEnvelope,approvalReference,currentCrmItem,noteId,noteOperationId,finalOperationId,rejectionEvidence,recoveryEvidence,
    publicKeys:{source:keySource.public,crm:keyCrm.public,roles:keyRoles.public,workflow:keyWorkflow.public,validator:keyValidator.public},
    sourceEnvelope:sourcePacket,canonicalEnvelope:canonicalPacket,
    noteReceipt:noteOperationId?(await query('SELECT * FROM dao_crm.record_save_receipts WHERE operation_id=$1',[noteOperationId]))[0]:null,
    doneReceipt:finalOperationId?(await query('SELECT * FROM dao_crm.crm_work_item_operations WHERE operation_id=$1',[finalOperationId]))[0]:null,
    noteReadback:noteId?(await query('SELECT id,workspace_id,kind,data,version FROM dao_crm.records WHERE id=$1',[noteId]))[0]:null,fixtureOnly:true};
   writeFileSync(process.env.DAO_E2E_EVIDENCE_FILE,JSON.stringify(evidence,null,2)+'\n',{flag:'wx',mode:0o600});
  }
 }finally{
  dependencyHook?.deregister();await db?.close();globalThis.crmPool=priorPool;globalThis.fetch=priorFetch;
  for(const [key,value] of Object.entries(priorEnv??{}))if(value===undefined)delete process.env[key];else process.env[key]=value;
 }
});

test('actual Index created event enters actual CRM source intake and canonical assigned outbox once',async()=>{
 assert.equal(indexReply.status,202,JSON.stringify(indexReply));assert.ok(intake?.taskId);
 assert.equal(sourcePacket.event.issuer,'https://index.bittrees.org');assert.equal(sourcePacket.event.audience,'https://crm.bittrees.org');assert.equal(sourcePacket.event.eventType,'work.created');
 assert.equal(canonicalPacket.event.issuer,'https://crm.bittrees.org');assert.equal(canonicalPacket.event.audience,'https://workflow.bittrees.org');assert.equal(canonicalPacket.event.eventType,'work.assigned');
 assert.equal(intake.workItem.workId,sourcePacket.event.workId);assert.equal(intake.workItem.revision,1);assert.equal(intake.workItem.status,'assigned');
 await use('dao_crm');assert.deepEqual(await crm.intakeSourceWork(sourcePacket),intake);
 assert.equal(await count('dao_crm','crm_work_items'),1);assert.equal(await count('dao_crm','crm_work_item_outbox'),1);
});
test('actual CRM source intake denies tampering, wrong audience, stale issuance and unknown key',async()=>{
 await use('dao_crm');
 const altered=structuredClone(sourcePacket);altered.event.payload.workItem.title='tampered';await assert.rejects(crm.intakeSourceWork(altered),{status:403});
 for(const change of [{audience:'https://workflow.bittrees.org'},{issuedAt:Date.now()-960000},{issuer:'https://untrusted.example'}]){
  const event={...sourcePacket.event,...change};await assert.rejects(crm.intakeSourceWork(indexCrypto.signEnvelope('event',event,keySource.private,indexCrypto.EVENT_DOMAIN)),{status:403});
 }
 const unknown=pair();await assert.rejects(crm.intakeSourceWork(indexCrypto.signEnvelope('event',sourcePacket.event,unknown.private,indexCrypto.EVENT_DOMAIN)),{status:403});
 const changed=structuredClone(sourcePacket.event);changed.payload.workItem.description='Changed content under the original source event';changed.payloadDigest=crm.digest(changed.payload);
 await assert.rejects(crm.intakeSourceWork(indexCrypto.signEnvelope('event',changed,keySource.private,indexCrypto.EVENT_DOMAIN)),{status:409});
 assert.equal(await count('dao_crm','crm_work_items'),1);
});
test('actual canonical CRM event creates exactly one original paused Workflow run',async()=>{
 await use('dao_workflow');
 const request={url:'/api/triggers/work',method:'POST',headers:{},body:canonicalPacket};
 run=await http(workflowHandler,request);assert.equal(run.status,200,JSON.stringify(run));assert.deepEqual(await http(workflowHandler,request),run);
 const [stored]=await query('SELECT * FROM workflow_runs WHERE id=$1',[run.data.runId]);
 assert.equal(stored.document.workId,intake.workItem.workId);assert.equal(stored.document.status,'paused');assert.deepEqual(stored.document.sourceRef,intake.workItem.sourceRef);
 assert.equal(await count('dao_workflow','workflow_runs'),1);assert.equal(await count('dao_workflow','workflow_device_jobs'),0);
 const direct=await http(workflowHandler,{...request,body:sourcePacket});assert.equal(direct.status,403);
});
function signedDevice(operation,args){
 const now=Date.now(),request={version:1,source:'mcp.bittrees.org',audience:work.proof.DECISION_ENDPOINT,requestId:randomUUID(),principal:fixture.principal,credentialId:fixture.credentialId,runtimeBindingDigest:fixture.runtimeBindingDigest,delegationId:fixture.delegationId,tenant:fixture.tenant,workspace:fixture.workspaceId,project:'workflow',resource:'workflow:'+fixture.workflowId,action:'workflow:'+operation,operationId:args.operationId,stage:'execute',parametersDigest:crm.digest({tool:'workflow_'+operation,arguments:args}),issuedAt:now};
 const value={version:1,issuer:'https://roles.bittrees.org',audience:'https://mcp.bittrees.org',request,allowed:true,requiresSourceAuthorization:true,checkedAt:now,expiresAt:now+5000};
 return {decision:value,signature:sign(null,Buffer.from(work.proof.decisionMessage(value)),keyRoles.private).toString('base64')};
}
const device=(operation,args)=>http(workflowHandler,{url:'/api/device/call',method:'POST',headers:{authorization:'Bearer '+fixture.token},body:{operation,arguments:args,decision:signedDevice(operation,args)}});
test('reviewed owner admission queues exactly one original job while execution remains disabled',async()=>{
 await use('dao_workflow');process.env.WORKFLOW_DEVICE_WORKER_ENABLED='0';
 const session=randomUUID();await query("INSERT INTO workflow_sessions(hash,identity,expires_at,authenticated_at) VALUES($1,$2,clock_timestamp()+interval '10 minutes',clock_timestamp())",[createHash('sha256').update(session).digest('hex'),fixture.ownerWallet]);
 const body={runId:run.data.runId,workflowId:fixture.workflowId,workflowRevision:1,workId:intake.workItem.workId,workRevision:1,connectionId:fixture.connectionId,principal:fixture.principal,tenant:fixture.tenant,workspace:fixture.workspaceId,approvedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+60000).toISOString(),confirmed:true};
 const request={url:'/api/work-runs/admit',method:'POST',headers:{origin:'https://workflow.bittrees.org',cookie:'__Host-workflow='+session},body};
 const wrong={...body,connectionId:randomUUID()};
 await assert.rejects(work.admission.admitWorkRun(wfSql,fixture.ownerWallet,wrong),{status:409});
 const first=await http(workflowHandler,request);assert.equal(first.status,200,JSON.stringify(first));
 assert.equal(process.env.WORKFLOW_DEVICE_WORKER_ENABLED,'0');assert.equal((await device('claim',{connectionId:fixture.connectionId,workflowId:fixture.workflowId,operationId:run.data.runId})).status,503);
 workflowHandler=work.api.createHandler({connect:()=>wfSql,connectAuthority:()=>wfSql,fetcher:noNetwork,readAdministration:async()=>null});
 await assert.rejects(work.admission.admitWorkRun(wfSql,fixture.ownerWallet,{...body,expiresAt:new Date(Date.parse(body.expiresAt)+1000).toISOString()}),{status:409});
 const replay=await http(workflowHandler,request);assert.equal(replay.status,200,JSON.stringify(replay));assert.equal(replay.data.jobId,first.data.jobId);
 assert.equal(await count('dao_workflow','workflow_runs'),1);assert.equal(await count('dao_workflow','workflow_device_jobs'),1);
});
test('current revoked owner authority, device and workflow deny the next protected claim without attempts',async t=>{
 await use('dao_workflow');process.env.WORKFLOW_DEVICE_WORKER_ENABLED='1';
 const base={connectionId:fixture.connectionId,workflowId:fixture.workflowId,operationId:run.data.runId};
 for(const boundary of ['delegation-decision','owner-authority','device','workflow'])await t.test(boundary,async()=>{
  const original=structuredClone(policy);
  if(boundary==='owner-authority'){
   policy.suspensions=[{scope:'workflow',principal:fixture.ownerWallet}];await query('UPDATE roles_authority_policies SET document=$1',[policy]);
  }else if(boundary==='device')await query('UPDATE workflow_devices SET revoked_at=clock_timestamp() WHERE id=$1',[fixture.connectionId]);
  else if(boundary==='workflow')await query("UPDATE workflow_definitions SET status='paused' WHERE id=$1",[fixture.workflowId]);
  try{
   let result;
   if(boundary==='delegation-decision'){
    const proof=signedDevice('claim',base);proof.decision.allowed=false;
    proof.signature=sign(null,Buffer.from(work.proof.decisionMessage(proof.decision)),keyRoles.private).toString('base64');
    result=await http(workflowHandler,{url:'/api/device/call',method:'POST',headers:{authorization:'Bearer '+fixture.token},body:{operation:'claim',arguments:base,decision:proof}});
   }else result=await device('claim',base);
   assert.equal(result.status,403,JSON.stringify(result));
   assert.equal((await query('SELECT attempts FROM workflow_device_jobs WHERE run_id=$1',[run.data.runId]))[0].attempts,0);
  }finally{
   policy=original;await query('UPDATE roles_authority_policies SET document=$1',[policy]);
   await query('UPDATE workflow_devices SET revoked_at=NULL WHERE id=$1',[fixture.connectionId]);
   await query("UPDATE workflow_definitions SET status='active' WHERE id=$1",[fixture.workflowId]);
  }
 });
});
test('actual protected worker claim/renew/complete persists deterministic evidence once; CRM verifier accepts signed completion',async t=>{
 await use('dao_workflow');process.env.WORKFLOW_DEVICE_WORKER_ENABLED='1'; // isolated fixture process only
 const base={connectionId:fixture.connectionId,workflowId:fixture.workflowId,operationId:run.data.runId};
 decision=signedDevice('claim',base);claim=await device('claim',base);assert.equal(claim.status,200,JSON.stringify(claim));assert.ok(claim.data.job);assert.equal(claim.data.job.runId,run.data.runId);
 assert.equal((await device('claim',base)).data.job.leaseId,claim.data.job.leaseId);
 const args={...base,jobId:claim.data.job.id,leaseId:claim.data.job.leaseId};assert.equal((await device('renew',args)).status,200);
 const result=()=>{deterministicResults++;return 'One fictional correction draft; no publication and no external model.';};
 const evidence={model:'deterministic-fixture',modelDigest:'no-model-or-paid-inference',inputHash:claim.data.job.inputHash,output:result()};
 const completed=await device('complete',{...args,evidence});assert.equal(completed.status,200,JSON.stringify(completed));assert.equal(completed.data.followUpQueued,false);
 // Lose the completion/signing response, then recover with a fresh host and fresh Roles proof.
 workflowHandler=work.api.createHandler({connect:()=>wfSql,connectAuthority:()=>wfSql,fetcher:noNetwork,readAdministration:async()=>null});
 assert.equal((await device('complete',{...args,evidence})).data.replayed,true);
 await assert.rejects(work.intake.emitWorkCompletion(wfSql,run.data.runId,''),/signing unavailable/);
 completionEnvelope=await work.intake.emitWorkCompletion(wfSql,run.data.runId,keyWorkflow.private);
 assert.deepEqual(crm.verifyWorkCompletion(completionEnvelope,keyWorkflow.public).event,completionEnvelope.event);
 assert.deepEqual(await work.intake.emitWorkCompletion(wfSql,run.data.runId,keyWorkflow.private),completionEnvelope);
 const [outbox]=await query('SELECT * FROM workflow_work_completion_outbox WHERE run_id=$1',[run.data.runId]);
 assert.equal(outbox.tuple.generatorPrincipal,fixture.principal);assert.equal(outbox.tuple.resultDigest,crm.digest(evidence));assert.equal(outbox.receipt.operationId,run.data.runId);
 assert.ok(!JSON.stringify(outbox).includes(evidence.output));assert.equal(await count('dao_workflow','workflow_work_completion_outbox'),1);
 const [job]=await query('SELECT attempts,state FROM workflow_device_jobs WHERE run_id=$1',[run.data.runId]);assert.deepEqual(job,{attempts:1,state:'completed'});assert.equal(deterministicResults,1);
 await use('dao_crm');const item=await crm.readWorkItem(fixture.ownerId,fixture.workspaceId,intake.workItem.workId);assert.equal(item.workItem.status,'assigned','CRM remains source authority; no automatic status transition is inferred');
 assert.equal(networkCalls,0);t.diagnostic(JSON.stringify({workId:intake.workItem.workId,runId:run.data.runId,jobId:claim.data.job.id,resultDigest:completionEnvelope.event.resultDigest,evidenceDigest:completionEnvelope.event.evidenceDigest,attempts:job.attempts}));
});
test('actual CRM completion verifier denies tampering, wrong key and wrong audience',()=>{
 const tamper=structuredClone(completionEnvelope);tamper.event.resultDigest='f'.repeat(64);assert.throws(()=>crm.verifyWorkCompletion(tamper,keyWorkflow.public));
 assert.throws(()=>crm.verifyWorkCompletion(completionEnvelope,pair().public));
 const bad=crm.signWorkPayload({...completionEnvelope.event,audience:'https://other.invalid'},crm.domains.completion,keyWorkflow.private);assert.throws(()=>crm.verifyWorkCompletion(bad,keyWorkflow.public));
});

test('CRM denies done with completion alone and denies a signed self-validation',async()=>{
 await use('dao_crm');
 await assert.rejects(crm.transitionWorkItem(fixture.ownerId,fixture.workspaceId,intake.workItem.workId,{operationId:randomUUID(),recordVersion:1,status:'done',completion:completionEnvelope}),{status:403});
 const now=Date.now(),v={...completionEnvelope.event,kind:'work-validation',keyId:crm.publicKeyId(keyValidator.public),issuedAt:now,expiresAt:now+300000,
  validatorId:'fixture-independent-reviewer',validatorRevision:1,validatorKind:'agent-reviewer',validatorPrincipal:fixture.principal,generatorPrincipal:fixture.principal,
  decision:'accepted',criteriaResults:intake.workItem.acceptanceCriteria.map(c=>({criterionId:c.id,met:true,evidenceDigest:completionEnvelope.event.evidenceDigest})),approvalRef:null,decidedAt:new Date(now).toISOString()};
 delete v.completedAt;
 const self=crm.signWorkPayload(v,crm.domains.validation,keyValidator.private);assert.throws(()=>crm.verifyWorkValidation(self,{'fixture-independent-reviewer':keyValidator.public}));
 const current=await crm.readWorkItem(fixture.ownerId,fixture.workspaceId,intake.workItem.workId);assert.equal(current.workItem.status,'assigned');
 assert.equal(await count('dao_crm','crm_work_item_decisions'),0);assert.equal(await count('dao_crm','crm_work_human_approvals'),0);
});

test('CRM reaches review recordVersion 3 while original workRevision and completion remain 1',async()=>{
 await use('dao_crm');
 const progress=await crm.transitionWorkItem(fixture.ownerId,fixture.workspaceId,intake.workItem.workId,{operationId:randomUUID(),recordVersion:1,status:'in_progress'});
 assert.equal(progress.recordVersion,2);assert.equal(progress.workItem.revision,1);
 const review=await crm.transitionWorkItem(fixture.ownerId,fixture.workspaceId,intake.workItem.workId,{operationId:randomUUID(),recordVersion:2,status:'needs_review'});
 currentCrmItem=review;assert.equal(review.recordVersion,3);assert.equal(review.workItem.revision,1);assert.equal(completionEnvelope.event.workRevision,1);
 assert.equal(review.workItem.status,'needs_review');
 await assert.rejects(crm.transitionWorkItem(fixture.ownerId,fixture.workspaceId,intake.workItem.workId,{operationId:randomUUID(),recordVersion:2,status:'done',completion:completionEnvelope}),{status:409},'stale record version still denies');
 await assert.rejects(crm.transitionWorkItem(fixture.ownerId,fixture.workspaceId,intake.workItem.workId,{operationId:randomUUID(),recordVersion:3,status:'done',completion:completionEnvelope}),{status:403});
 const session=createHash('sha256').update(randomUUID()).digest('hex'),identity='fixture-work-owner@example.invalid';
 await query("INSERT INTO identities(kind,value,user_id) VALUES('email',$1,$2)",[identity,fixture.ownerId]);
 await query("INSERT INTO sessions(hash,user_id,expires_at) VALUES($1,$2,clock_timestamp()+interval '10 minutes')",[crmAuth.hash(session),fixture.ownerId]);
 const proof=sessionProof.issueSessionProof({clientId:'crm',session,identity,authTime:Date.now()},process.env.AUTH_SECRET);
 humanRequest=new Request('https://crm.bittrees.org/api/work-items/'+intake.workItem.workId+'/human-approval',{headers:{cookie:crmAuth.cookieName+'='+session+'; '+crmAuth.authenticationCookieName+'='+proof}});
 assert.equal((await crmAuth.currentUser(humanRequest)).id,fixture.ownerId);assert.ok(await crmAuth.currentAuthentication(humanRequest));
});

async function reviewedValidation(decision){
 const criteriaResults=intake.workItem.acceptanceCriteria.map(c=>({criterionId:c.id,met:decision==='accepted',evidenceDigest:completionEnvelope.event.evidenceDigest}));
 const ref=await crm.approveWorkHuman(humanRequest,fixture.workspaceId,intake.workItem.workId,{operationId:randomUUID(),recordVersion:3,completion:completionEnvelope,
  validatorId:'fixture-independent-reviewer',validatorRevision:1,generatorPrincipal:fixture.principal,decision,criteriaResults});
 assert.equal(ref.workRevision,1);assert.equal(ref.recordVersion,3);assert.notEqual(ref.validatorPrincipal,fixture.principal);
 const now=Date.now(),event={...completionEnvelope.event,kind:'work-validation',keyId:crm.publicKeyId(keyValidator.public),issuedAt:now,expiresAt:Math.min(now+280000,ref.expiresAt),
  validatorId:ref.validatorId,validatorRevision:ref.validatorRevision,validatorKind:'human',validatorPrincipal:ref.validatorPrincipal,generatorPrincipal:fixture.principal,
  decision,criteriaResults,approvalRef:ref.approvalRef,decidedAt:new Date(now).toISOString()};delete event.completedAt;
 const packet=crm.signWorkPayload(event,crm.domains.validation,keyValidator.private);
 assert.deepEqual(crm.verifyWorkValidation(packet,{'fixture-independent-reviewer':keyValidator.public}).event,event);
 return {ref,packet};
}
async function recordWorkflowValidation(packet){
 await use('dao_workflow');const reply=await http(workflowHandler,{url:'/api/triggers/work-validation',method:'POST',headers:{},body:packet});
 assert.equal(reply.status,200,JSON.stringify(reply));return reply;
}
const transition=body=>crm.transitionWorkItem(fixture.ownerId,fixture.workspaceId,intake.workItem.workId,body);

test('independent rejection in a disposable snapshot leaves blocked, zero notes and no extra generation',async()=>{
 const image=await db.dumpDataDir();await db.close();db=new PGliteEngine({loadDataDir:image});
 try{
  await use('dao_crm');const {packet}=await reviewedValidation('rejected');
  await recordWorkflowValidation(packet);await use('dao_crm');
  await assert.rejects(transition({operationId:randomUUID(),recordVersion:3,status:'done',completion:completionEnvelope,validation:packet}),{status:403});
  const blocked=await transition({operationId:randomUUID(),recordVersion:3,status:'blocked',validation:packet});
  assert.equal(blocked.workItem.status,'blocked');assert.equal(blocked.reviewState,'rejected');assert.equal(blocked.workItem.revision,1);assert.equal(blocked.recordVersion,4);
  assert.equal((await query("SELECT count(*)::int AS n FROM records WHERE kind='notes'"))[0].n,0);assert.equal(deterministicResults,1);
  rejectionEvidence={workId:intake.workItem.workId,status:blocked.workItem.status,workRevision:blocked.workItem.revision,recordVersion:blocked.recordVersion,validation:packet,notes:0,deterministicResults};
 }finally{await db.close();db=new PGliteEngine(dbDirectory);await use('dao_crm');}
 const main=await crm.readWorkItem(fixture.ownerId,fixture.workspaceId,intake.workItem.workId);assert.equal(main.workItem.status,'needs_review');assert.equal(main.recordVersion,3);
 assert.equal(await count('dao_crm','crm_work_item_decisions'),0,'fork does not rewrite or reset the primary history');
});

test('independent accepted validation binds the exact completion and cannot write done with changed IDs/digests',async t=>{
 await use('dao_crm');const {ref,packet}=await reviewedValidation('accepted');approvalReference=ref;validationEnvelope=packet;
 const valid=packet.event;
 // A cryptographically valid reviewer signature still cannot change any tuple field.
 for(const field of ['workId','workRevision','workflowId','workflowRevision','runId','resultDigest','evidenceDigest'])await t.test('wrong '+field,async()=>{
  const value=field.endsWith('Revision')?2:field.endsWith('Digest')?'f'.repeat(64):field==='workflowId'?'wrong-workflow':randomUUID();
  const changed=crm.signWorkPayload({...valid,[field]:value},crm.domains.validation,keyValidator.private);
  await assert.rejects(transition({operationId:randomUUID(),recordVersion:3,status:'done',completion:completionEnvelope,validation:changed}),{status:403});
  await use('dao_workflow');const denied=await http(workflowHandler,{url:'/api/triggers/work-validation',method:'POST',headers:{},body:changed});
  assert.equal(denied.status,409,JSON.stringify(denied));await use('dao_crm');
 });
 await assert.rejects(transition({operationId:randomUUID(),recordVersion:3,status:'done',validation:packet}),{status:403});
 await assert.rejects(transition({operationId:randomUUID(),recordVersion:3,status:'done',completion:completionEnvelope,validation:{...packet,keyId:'f'.repeat(64)}}),{status:403});
 await recordWorkflowValidation(packet);await use('dao_crm');
 assert.equal((await crm.readWorkItem(fixture.ownerId,fixture.workspaceId,intake.workItem.workId)).workItem.status,'needs_review','validation receipt alone does not write done');
});

// Test orchestration composes two existing owner-authorized CRM ports. The work
// finalizer itself does not emit a note. No assignment/grant is fabricated to
// impersonate a production autonomous agent's source-write authority.
async function finishReviewedResult(){
 await use('dao_crm');
 const done=await transition(finalBody);
 assert.equal(done.workItem.status,'done');assert.equal(done.workItem.revision,1);
 const readback=await crm.readWorkItem(fixture.ownerId,fixture.workspaceId,intake.workItem.workId);
 assert.equal(readback.workItem.status,'done');assert.equal(readback.reviewState,'accepted');
 const note=await crm.saveRecord(fixture.ownerId,fixture.workspaceId,noteInput);
 assert.equal(note.workspace_id,fixture.workspaceId);assert.equal(note.kind,'notes');
 assert.equal(note.data.ownerId,fixture.ownerId);assert.equal(note.data.projectId,fixture.projectId);assert.equal(note.data.source,'workflow:'+run.data.runId);
 return {done,note};
}
test('CRM done and one result note commit under durable original-operation bindings',async()=>{
 finalOperationId=run.data.runId;
 finalBody={operationId:finalOperationId,recordVersion:3,status:'done',completion:completionEnvelope,validation:validationEnvelope};
 const raw=createHash('sha256').update('Bittrees fixture work result note v1:'+run.data.runId).digest('hex');
 noteOperationId=raw.slice(0,8)+'-'+raw.slice(8,12)+'-4'+raw.slice(13,16)+'-a'+raw.slice(17,20)+'-'+raw.slice(20,32);
 noteInput={operationId:noteOperationId,kind:'notes',data:{name:'Validated fictional Index result',description:'One fictional correction draft; no publication and no external model.',projectId:fixture.projectId,ownerId:fixture.ownerId,source:'workflow:'+run.data.runId,nextAction:'Reviewed result '+completionEnvelope.event.resultDigest},visibilityIds:[]};
 const saved=await finishReviewedResult();noteId=saved.note.id;currentCrmItem=saved.done;
 assert.equal(saved.done.recordVersion,4);assert.equal(await count('dao_crm','crm_work_item_decisions'),2);assert.equal(await count('dao_workflow','workflow_work_validations'),1);
 assert.equal((await query("SELECT count(*)::int AS n FROM records WHERE kind='notes'"))[0].n,1);
 const [receipt]=await query('SELECT * FROM record_save_receipts WHERE operation_id=$1',[noteOperationId]);assert.equal(receipt.record_id,noteId);
 assert.equal(saved.note.data.description,'One fictional correction draft; no publication and no external model.');
});

test('lost replies plus actual database close/reopen recover original job/completion/done/note without a second effect',async t=>{
 const checkpoint={runId:run.data.runId,jobId:claim.data.job.id,leaseId:claim.data.job.leaseId,originalOperationId:run.data.runId,noteId,noteOperationId,finalBody,noteInput};
 const recovered=JSON.parse(JSON.stringify(checkpoint));await db.close();db=new PGliteEngine(dbDirectory);
 workflowHandler=work.api.createHandler({connect:()=>wfSql,connectAuthority:()=>wfSql,fetcher:noNetwork,readAdministration:async()=>null});
 await use('dao_workflow');
 assert.deepEqual(await work.intake.emitWorkCompletion(wfSql,recovered.runId,keyWorkflow.private),completionEnvelope);
 const evidence={model:'deterministic-fixture',modelDigest:'no-model-or-paid-inference',inputHash:claim.data.job.inputHash,output:'One fictional correction draft; no publication and no external model.'};
 const replay=await device('complete',{connectionId:fixture.connectionId,workflowId:fixture.workflowId,operationId:recovered.originalOperationId,jobId:recovered.jobId,leaseId:recovered.leaseId,evidence});
 assert.equal(replay.status,200,JSON.stringify(replay));assert.equal(replay.data.replayed,true);
 finalBody=recovered.finalBody;noteInput=recovered.noteInput;const result=await finishReviewedResult();assert.equal(result.note.id,recovered.noteId);
 const [job]=await query('SELECT attempts,state FROM dao_workflow.workflow_device_jobs WHERE id=$1',[recovered.jobId]);assert.deepEqual(job,{attempts:1,state:'completed'});
 assert.equal(await count('dao_workflow','workflow_runs'),1);assert.equal(await count('dao_workflow','workflow_device_jobs'),1);assert.equal(await count('dao_workflow','workflow_work_completion_outbox'),1);
 assert.equal((await query("SELECT count(*)::int AS n FROM records WHERE kind='notes'"))[0].n,1);assert.equal(await count('dao_crm','record_save_receipts'),1);
 assert.equal(deterministicResults,1);assert.equal(networkCalls,0);assert.equal(result.done.recordVersion,4);
 recoveryEvidence={...Object.fromEntries(['runId','jobId','leaseId','originalOperationId','noteId','noteOperationId'].map(k=>[k,recovered[k]])),attempts:1,notes:1,workRevision:result.done.workItem.revision,recordVersion:result.done.recordVersion,state:result.done.workItem.status,databaseRestart:true};
 t.diagnostic(JSON.stringify({...recoveryEvidence,resultDigest:completionEnvelope.event.resultDigest,evidenceDigest:completionEnvelope.event.evidenceDigest}));
});

test('original note operation rejects changed content, foreign ownership and another workspace',async()=>{
 await use('dao_crm');
 await assert.rejects(crm.saveRecord(fixture.ownerId,fixture.workspaceId,{...noteInput,data:{...noteInput.data,description:'Changed result under the original operation'}}),{status:409});
 await assert.rejects(crm.saveRecord(fixture.ownerId,fixture.workspaceId,{...noteInput,operationId:randomUUID(),data:{...noteInput.data,ownerId:randomUUID()}}),{status:400});
 await assert.rejects(crm.saveRecord(fixture.ownerId,randomUUID(),{...noteInput,operationId:randomUUID()}),{status:404});
 const [saved]=await query("SELECT id,data,version FROM records WHERE kind='notes'");
 assert.equal(saved.id,noteId);assert.equal(saved.version,1);assert.equal(saved.data.description,noteInput.data.description);
 assert.equal((await query("SELECT count(*)::int AS n FROM records WHERE kind='notes'"))[0].n,1);
});
