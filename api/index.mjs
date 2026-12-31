import {startBinding} from '../lib/hub-start-reference.mjs';
import {admitWorkRun,workAdmissionEnabled} from '../lib/work-admission.mjs';
import {authenticateWorkRequest,receiveWorkEvent,receiveWorkValidation,workIntakeEnabled} from '../lib/work-intake.mjs';
import {createFixedPausedCrmConsent,createPrivateNoteHostPorts} from '../lib/private-note-approval.mjs';
import {crmNoteReadbackEnabled,readCrmNoteReview} from '../lib/crm-note-readback.mjs';
import {approveCrmNote,crmNoteReviewEnabled,visibleCrmNoteReviews} from '../lib/crm-note-review.mjs';
import {issueCrmResultLease,crmResultLeaseEnabled} from '../lib/crm-result-lease-proof.mjs';
import {intakeCrmAssignment,completeCrmAssignment,crmAssignmentLifecycleEnabled} from '../lib/crm-assignment-lifecycle.mjs';
import {claimCrmAssignment,crmAssignmentClaimEnabled} from '../lib/crm-assignment-claim.mjs';
import {deviceCall,grantDevice,startDeviceRun,deviceWorkerEnabled} from '../lib/device-worker.mjs';
import {createOwnedWorkflows,isOwnedWorkflow} from '../lib/owned-workflows.mjs';
import {readScopedAuthority} from '../adapters/personal-authority.mjs';
import {receiveDaily} from '../lib/news-daily.mjs';
import {receiveHealth} from '../lib/news-health.mjs';
import {readProjectAdministration} from '../adapters/project-administration.mjs';
import {receiveCorrection,assertCorrectionApproval} from '../lib/index-corrections.mjs';
import {calendarFeed} from '../lib/calendar.mjs';
import {readSources} from '../lib/sync/read.mjs';
import {triggerAuthorized,receiveBriefing} from '../lib/news-trigger.mjs';
import {createSsoClient,nodeRequest,nodeResponse,suppressSso} from '../shared/sso/client.mjs';
import {rolesHealthResult} from '../lib/roles-health.mjs';
import {accessSnapshot,rolesStatus,RolesUnavailable} from '../lib/workflow-authority.mjs';
import {projectAdministrator,canViewWorkflow,canExecute,canReadRun,canManageProject,ecosystemView,projectRoleViews,projectResource} from '../lib/access.mjs';

function safeSourceUrl(run) {
 const candidates=[run.sourceUrl,run.source?.sourceUrl,run.source?.briefingUrl,run.correction?.source];
 for(const candidate of candidates){
  if(typeof candidate!=='string'||candidate.length>2000)continue;
  try{
   const url=new URL(candidate);
   if((url.protocol==='http:'||url.protocol==='https:')&&!url.username&&!url.password)return url.toString();
  }catch{/* Source links are optional UI metadata. */}
 }
 return undefined;
}

function runUiMetadata(run,workflow,governedFields) {
 const governed=governedFields??(run.workId!==undefined||run.phase4!==undefined||run.crmAssignmentId!==undefined||run.crmAssignmentDigest!==undefined);
 const manualCompletion=!governed;
 const canChangeManually=manualCompletion&&workflow?.kind!=='automated'&&workflow?.status==='active';
 return {
  manualCompletion,
  ...(manualCompletion?{}:{manualCompletionReason:'Complete this step in the source app.'}),
  canPause:canChangeManually&&run.status==='running',
  canResume:canChangeManually&&run.status==='paused',
  ...(safeSourceUrl(run)?{sourceUrl:safeSourceUrl(run)}:{})
 };
}
import {sites,validProjectId} from '../lib/sites.mjs';
import {workflowProposal} from '../lib/proposal.mjs';
import {neon} from '@neondatabase/serverless';
import {boundedSql} from '../lib/bounded-sql.mjs';
import {serviceDiagnostic} from '../lib/service-diagnostic.mjs';
import {createHash,randomBytes,randomUUID,randomInt,timingSafeEqual} from 'node:crypto';
import {createPublicClient,http} from 'viem';import {mainnet} from 'viem/chains';import {parseSiweMessage} from 'viem/siwe';
import {definition,advance,fail,admin,allowed} from '../lib/model.mjs';import {authorityCte,currentPolicy,definitions} from '../lib/storage.mjs';
const ROOT='0x1b6c450fadb7c77191f152473fc2f79dc515fa77';
const hash=v=>createHash('sha256').update(v).digest('hex'),origin=()=>process.env.APP_ORIGIN||'https://workflow.bittrees.org';
const cookie=(req,name)=>String(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='))?.slice(name.length+1)||'';
const setCookie=(res,name,value,age)=>res.setHeader('Set-Cookie',`${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${age}`);
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
export function createHandler({connect=()=>boundedSql(neon(process.env.DATABASE_URL)),connectAuthority=()=>process.env.ROLES_DATABASE_URL?boundedSql(neon(process.env.ROLES_DATABASE_URL)):null,fetcher=fetch,sources=readSources,readAdministration=readProjectAdministration,readPersonalAuthority=readScopedAuthority,readCrmNoteApproval=null,readPrivateNoteBinding=null,authorizePrivateNoteReadback=null,readPrivateNoteReplayBinding=null,reportFailure=summary=>console.error(JSON.stringify(summary))}={}){return async function handler(req,res){
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Robots-Tag','noindex');
 const send=(status,body)=>res.status(status).json(body);
 let diagnosticRoute='unknown';
 try{
 const route=new URL(req.url,origin()).pathname.replace(/^\/api\/?/,'');
 diagnosticRoute=route;
 if(route==='shared-roles-health'&&req.method==='GET')return send(200,{protocol:'bittrees-roles-ecosystem-v1',project:'workflow',configured:!!process.env.ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY&&!!process.env.ROLES_ECOSYSTEM_DECISION_PUBLIC_KEY});
 if(route==='calendar'&&req.method==='POST')return send(200,await calendarFeed(req,connect(),connectAuthority()));
 if(route.startsWith('sso/')){
 const env=process.env,appOrigin=origin();
 const client=createSsoClient({clientId:'workflow',origin:appOrigin,issuer:env.BITTREES_SSO_ISSUER||'https://roles.bittrees.org',secret:env.BITTREES_SSO_CLIENT_SECRET,enabled:env.BITTREES_SSO_ENABLED==='1',adapter:{
 async current(){const sql=connect(),key=cookie(req,'__Host-workflow');if(!key)return null;const [s]=await sql`SELECT identity,expires_at,authenticated_at FROM workflow_sessions WHERE hash=${hash(key)} AND expires_at>now()`;return s?{key,identity:s.identity,authTime:s.authenticated_at?new Date(s.authenticated_at).getTime():0}:null;},
 async establish(identity,authTime){const sql=connect(),key=randomBytes(32).toString('hex'),expires=Math.min(Date.now()+28800000,authTime+604800000),age=Math.max(0,Math.floor((expires-Date.now())/1000));if(identity.includes('@')){const {policy,context}=await accessSnapshot(sql,identity,{authoritySql:connectAuthority()||sql});if(!(context.subjects.length>1||String(process.env.WORKFLOW_SIGNIN_ALLOWLIST||'').split(',').map(x=>x.trim().toLowerCase()).includes(identity)||(policy?.grants||[]).some(g=>g.principal===identity&&Date.parse(g.expiresAt)>Date.now())))throw Error('Workflow access required');}await sql`INSERT INTO workflow_sessions(hash,identity,expires_at,authenticated_at) VALUES(${hash(key)},${identity},to_timestamp(${expires/1000}),to_timestamp(${authTime/1000}))`;return {key,cookies:[`__Host-workflow=${key}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${age}`]};}
 }});return nodeResponse(await client(await nodeRequest(req,appOrigin)),res);
 }
 if(route==='triggers/work'||route==='triggers/work-validation'){
 if(!workIntakeEnabled())throw fail('Not found.',404);
 if(req.method!=='POST')return send(405,{error:'Method not allowed.'});
 if(new URL(req.url,origin()).search)throw fail('Exact work trigger route required.',400);
 const packet=authenticateWorkRequest(route,req.body);
 return send(200,await (route==='triggers/work'?receiveWorkEvent:receiveWorkValidation)(connect(),packet));
 }
 if(route==='triggers/index-correction'){
 if(req.method!=='POST')return send(405,{error:'Method not allowed.'});
 if(!triggerAuthorized(req.headers.authorization,process.env.INDEX_CORRECTIONS_TRIGGER_SECRET))return send(401,{error:'Unauthorized.'});
 if(Buffer.byteLength(typeof req.body==='string'?req.body:JSON.stringify(req.body||{}))>18000)return send(413,{error:'Request too large.'});
 const payload=typeof req.body==='string'?JSON.parse(req.body):req.body;
 return send(200,await receiveCorrection(connect(),payload,process.env.INDEX_CORRECTIONS_REVIEWER));
 }
 if(route==='triggers/news-daily'){
 if(req.method!=='POST')return send(405,{error:'Method not allowed.'});
 if(!triggerAuthorized(req.headers.authorization,process.env.NEWS_BRIEFING_TRIGGER_SECRET))return send(401,{error:'Unauthorized.'});
 if(Buffer.byteLength(typeof req.body==='string'?req.body:JSON.stringify(req.body||{}))>4000)return send(413,{error:'Request too large.'});
 return send(200,await receiveDaily(connect(),typeof req.body==='string'?JSON.parse(req.body):req.body));
 }
 if(route==='triggers/news-health'){
 if(req.method!=='POST')return send(405,{error:'Method not allowed.'});
 if(!triggerAuthorized(req.headers.authorization,process.env.NEWS_BRIEFING_TRIGGER_SECRET))return send(401,{error:'Unauthorized.'});
 if(Buffer.byteLength(typeof req.body==='string'?req.body:JSON.stringify(req.body||{}))>4000)return send(413,{error:'Request too large.'});
 return send(200,await receiveHealth(connect(),typeof req.body==='string'?JSON.parse(req.body):req.body));
 }
 if(route==='triggers/news-briefing'){
 if(req.method!=='POST')return send(405,{error:'Method not allowed.'});
 if(!triggerAuthorized(req.headers.authorization,process.env.NEWS_BRIEFING_TRIGGER_SECRET))return send(401,{error:'Unauthorized.'});
 if(Buffer.byteLength(typeof req.body==='string'?req.body:JSON.stringify(req.body||{}))>24000)return send(413,{error:'Request too large.'});
 const payload=typeof req.body==='string'?JSON.parse(req.body):req.body;
 return send(200,await receiveBriefing(connect(),payload));
 }
 const noteReadback=/^task-runs\/([0-9a-f-]{36})\/note-review\/(paused|committed)$/.exec(route);
 if(noteReadback){
 if(typeof readPrivateNoteBinding!=='function'||typeof authorizePrivateNoteReadback!=='function'||!crmNoteReadbackEnabled())throw fail('Not found.',404);
 if(req.method!=='POST')return send(405,{error:'Method not allowed.'});
 if(new URL(req.url,origin()).search)throw fail('Exact note readback route required.',400);
 const verified=authorizePrivateNoteReadback(noteReadback[2],noteReadback[1],req.headers,req.body);
 const unavailable=()=>fail('Current exact CRM note readback is unavailable.',403);
 function scopedBinding(){
  const bound=readPrivateNoteBinding(verified);
  if(!bound||typeof bound.owner!=='string'||!bound.owner||!Number.isSafeInteger(bound.deadline)||bound.deadline<=Date.now()||
   typeof bound.digest!=='string'||!/^[a-f0-9]{64}$/.test(bound.digest))throw unavailable();
  return bound;
 }
 const before=scopedBinding();
 const data=await readCrmNoteReview(connect(),noteReadback[2],verified,{expectedOwner:before.owner,deadline:before.deadline});
 const after=scopedBinding(),expiresAt=data.expiresAt??data.reviewExpiresAt;
 if(after.digest!==before.digest||after.owner!==before.owner||after.deadline!==before.deadline||
    !Number.isSafeInteger(expiresAt)||expiresAt<=Date.now()||expiresAt>before.deadline)throw unavailable();
 return send(200,data);
 }
 const resultLease=/^task-runs\/([0-9a-f-]{36})\/crm-result-lease$/.exec(route);
 if(resultLease){
 if(!crmResultLeaseEnabled())throw fail('CRM result lease verification is not enabled.',503);
 if(new URL(req.url,'https://workflow.bittrees.org').search)throw fail('Exact result lease route required.',400);
 if(req.method!=='POST')return send(405,{error:'Method not allowed.'});
 const sql=connect(),authoritySql=connectAuthority()||sql;
 return send(200,await issueCrmResultLease(sql,resultLease[1],req.headers,req.body,{
 token:process.env.WORKFLOW_MCP_DEVICE_TOKEN,decisionKey:process.env.ROLES_MCP_DECISION_PUBLIC_KEY,
 privateKey:process.env.ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY,
 refreshAuthority:owner=>accessSnapshot(sql,owner,{authoritySql,readProjectAdministration:readAdministration})}));
 }
 const assignmentIntake=/^task-assignments\/([0-9a-f-]{36})\/intake$/.exec(route);
 const assignmentCompletion=/^task-runs\/([0-9a-f-]{36})\/completions\/([0-9a-f-]{36})$/.exec(route);
 if(assignmentIntake||assignmentCompletion){
 if(!crmAssignmentLifecycleEnabled())throw fail('CRM assignment lifecycle is not enabled.',503);
 if(assignmentIntake?req.method!=='POST':!['GET','PUT'].includes(req.method))return send(405,{error:'Method not allowed.'});
 const sql=connect(),authoritySql=connectAuthority()||sql;
 const options={token:process.env.WORKFLOW_MCP_DEVICE_TOKEN,crmKey:process.env.WORKFLOW_CRM_ASSIGNMENT_PUBLIC_KEY,
 decisionKey:process.env.ROLES_MCP_DECISION_PUBLIC_KEY,refreshAuthority:owner=>accessSnapshot(sql,owner,{authoritySql,readProjectAdministration:readAdministration})};
 return send(200,assignmentIntake
 ?await intakeCrmAssignment(sql,assignmentIntake[1],req.headers,req.body,options)
 :await completeCrmAssignment(sql,assignmentCompletion[1],assignmentCompletion[2],req.method,req.headers,req.body,options));
 }
 const assignmentClaim=/^task-assignments\/([0-9a-f-]{36})\/claim$/.exec(route);
 if(assignmentClaim){
 if(!crmAssignmentClaimEnabled())throw fail('CRM assignment claims are not enabled.',503);
 if(req.method!=='POST')return send(405,{error:'Method not allowed.'});
 const sql=connect(),authoritySql=connectAuthority()||sql;
 return send(200,await claimCrmAssignment(sql,assignmentClaim[1],req.headers,req.body,{token:process.env.WORKFLOW_MCP_DEVICE_TOKEN,decisionKey:process.env.ROLES_MCP_DECISION_PUBLIC_KEY,refreshAuthority:owner=>accessSnapshot(sql,owner,{authoritySql,readProjectAdministration:readAdministration})}));
 }
 if(route==='device/call'){
 if(!deviceWorkerEnabled())throw fail('Local AI device execution is not enabled.',503);
 if(req.method!=='POST')return send(405,{error:'Method not allowed.'});
 const sql=connect(),authoritySql=connectAuthority()||sql;
 const body=typeof req.body==='string'?JSON.parse(req.body):req.body;
 return send(200,await deviceCall(sql,req.headers,body,{token:process.env.WORKFLOW_MCP_DEVICE_TOKEN,decisionKey:process.env.ROLES_MCP_DECISION_PUBLIC_KEY,refreshAuthority:owner=>accessSnapshot(sql,owner,{authoritySql,readProjectAdministration:readAdministration})}));
 }
 if(route==='health' &&req.method==='GET')return send(200,{ok:true,site:'workflow.bittrees.org',authority:'https://roles.bittrees.org',storage:Boolean(process.env.DATABASE_URL)});
 if(!['GET','POST'].includes(req.method))return send(405,{error:'Method not allowed.'});
 if(req.method==='POST'&&req.headers.origin!==origin())throw fail('Request origin rejected.',403);
 let b=req.body||{};if(Buffer.byteLength(typeof b==='string'?b:JSON.stringify(b))>32000)throw fail('Request too large.',413);
 if(typeof b==='string'){try{b=JSON.parse(b||'{}');}catch{throw fail('Invalid JSON.');}}
 if(!b||Array.isArray(b)||typeof b!=='object')throw fail('Invalid request.');
 if(!process.env.DATABASE_URL)throw fail('Workflow storage is not configured.',503);
 const sql=connect(),authoritySql=connectAuthority()||sql;
 async function limit(bucket,max){const key=hash(`${bucket}|${req.headers['x-forwarded-for']||'unknown'}|${Math.floor(Date.now()/600000)}`);const [r]=await sql`INSERT INTO workflow_rate_limits(key,count,expires_at) VALUES(${key},1,now()+interval '10 minutes') ON CONFLICT(key) DO UPDATE SET count=workflow_rate_limits.count+1 RETURNING count`;if(r.count>max)throw fail('Please try again in a few minutes.',429);}
 async function establish(identity){const value=randomBytes(32).toString('hex');await sql`INSERT INTO workflow_sessions(hash,identity,expires_at,authenticated_at) VALUES(${hash(value)},${identity},now()+interval '8 hours',now())`;setCookie(res,'__Host-workflow',value,28800);}
 async function emailEligible(identity){const {policy,context}=await accessSnapshot(sql,identity,{authoritySql});return context.subjects.length>1||String(process.env.WORKFLOW_SIGNIN_ALLOWLIST||'').split(',').map(x=>x.trim().toLowerCase()).includes(identity)||(policy?.grants||[]).some(g=>g.principal===identity&&Date.parse(g.expiresAt)>Date.now());}
 if(route==='auth/email'&&req.method==='POST'){
 await limit('email',5);const email=String(b.email||'').trim().toLowerCase();if(email.length>254||! /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(email))throw fail('Enter a valid email address.');
 const challenge=randomBytes(32).toString('hex');
 if(await emailEligible(email)){
 if(!process.env.RESEND_API_KEY||!process.env.MAIL_FROM)throw fail('Email sign-in is temporarily unavailable.',503);
 const code=String(randomInt(100000000)).padStart(8,'0');await sql`DELETE FROM workflow_email_challenges WHERE identity=${email}`;await sql`INSERT INTO workflow_email_challenges(hash,identity,code_hash,expires_at) VALUES(${hash(challenge)},${email},${hash(challenge+':'+code)},now()+interval '10 minutes')`;
 const r=await fetcher('https://api.resend.com/emails',{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{Authorization:'Bearer '+process.env.RESEND_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({from:process.env.MAIL_FROM,to:[email],subject:'Your Bittrees Workflows sign-in code',text:`Your Bittrees Workflows code is ${code}. It expires in 10 minutes and works once. Your current Roles permissions determine which workflows you can see.`})});
 if(!r.ok){await sql`DELETE FROM workflow_email_challenges WHERE hash=${hash(challenge)}`;throw fail('Email sign-in is temporarily unavailable.',503);}
 }
 setCookie(res,'__Host-workflow-email',challenge,600);return send(200,{challenge,message:'If this email is registered, a sign-in code has been sent.'});}
 if(route==='auth/verify-email'&&req.method==='POST'){
 await limit('verify-email',30);const {challenge,code}=b;
 if(typeof challenge!=='string'||! /^[a-f0-9]{64}$/.test(challenge)||! /^\d{8}$/.test(String(code))||cookie(req,'__Host-workflow-email')!==challenge)throw fail('Invalid or expired code.',401);
 const [attempt]=await sql`UPDATE workflow_email_challenges SET attempts=attempts+1 WHERE hash=${hash(challenge)} AND attempts<5 AND expires_at>now() RETURNING code_hash`;
 if(!attempt||!timingSafeEqual(Buffer.from(attempt.code_hash),Buffer.from(hash(challenge+':'+code))))throw fail('Invalid or expired code.',401);
 const [record]=await sql`DELETE FROM workflow_email_challenges WHERE hash=${hash(challenge)} AND code_hash=${hash(challenge+':'+code)} AND attempts<=5 AND expires_at>now() RETURNING identity`;
 if(!record||!await emailEligible(record.identity))throw fail('Invalid or expired code.',401);await establish(record.identity);return send(200,{ok:true});}
 if(route==='auth/nonce'&&req.method==='POST'){await limit('nonce',20);const nonce=randomBytes(24).toString('hex');await sql`INSERT INTO workflow_nonces(hash,expires_at) VALUES(${hash(nonce)},now()+interval '5 minutes')`;setCookie(res,'__Host-workflow-nonce',nonce,300);return send(200,{nonce,domain:new URL(origin()).host,uri:origin()});}
 if(route==='auth/wallet'&&req.method==='POST'){
 await limit('wallet',30);if(typeof b.message!=='string'||b.message.length>4000||typeof b.signature!=='string'||b.signature.length>18000)throw fail('Invalid sign-in request.');
 let p;try{p=parseSiweMessage(b.message);}catch{throw fail('Invalid wallet message.');}const nonce=cookie(req,'__Host-workflow-nonce');
 if(!nonce||p.nonce!==nonce||p.domain!==new URL(origin()).host||p.uri!==origin()||p.chainId!==1||p.version!=='1'||!p.issuedAt||Math.abs(Date.now()-p.issuedAt.getTime())>300000||!p.expirationTime||p.expirationTime.getTime()<=Date.now()||p.expirationTime.getTime()-p.issuedAt.getTime()>300000||!/^0x[a-f0-9]{40}$/i.test(p.address||''))throw fail('Wallet challenge expired or belongs to another website.',401);
 const [challenge]=await sql`DELETE FROM workflow_nonces WHERE hash=${hash(nonce)} AND expires_at>now() RETURNING hash`;if(!challenge)throw fail('Wallet challenge already used.',401);
 const client=createPublicClient({chain:mainnet,transport:http(process.env.ETH_RPC_URL||'https://ethereum-rpc.publicnode.com',{timeout:10000})});
 if(!await client.verifyMessage({address:p.address,message:b.message,signature:b.signature}))throw fail('Wallet signature rejected.',401);
 await establish(p.address.toLowerCase());return send(200,{ok:true});}
 const [session]=await sql`SELECT identity,expires_at,authenticated_at FROM workflow_sessions WHERE hash=${hash(cookie(req,'__Host-workflow'))} AND expires_at>now()`;const actor=session?.identity;
 if(!actor){if(route==='me'&&req.method==='GET')return send(200,{identity:null});if(route==='workspace'&&req.method==='GET')return send(200,{me:{identity:null},workflows:[],sources:[],projectRoles:[],runs:[]});throw fail('Sign in with Ethereum or email to continue.',401);}
 if(route.startsWith('own/')){
  const own=createOwnedWorkflows({sql,readAuthority:readPersonalAuthority,fetcher});
  if(route==='own/workspace'&&req.method==='GET'){
   await limit('personal-role-checks:'+actor,60);
   const params=new URL(req.url,origin()).searchParams;
   return send(200,await own.workspace(actor,params.get('project')||'workflow',params.get('scopesOnly')==='1'));
  }
  if(req.method!=='POST')throw fail('Not found.',404);
  await limit('writes',120);
  const action={'own/create':'create','own/status':'status','own/start':'start','own/update':'update'}[route];
  if(!action)throw fail('Not found.',404);
  return send(200,await own[action](actor,b));
 }
 if(route==='auth/logout'&&req.method==='POST'){await sql`DELETE FROM workflow_sessions WHERE hash=${hash(cookie(req,'__Host-workflow'))}`;setCookie(res,'__Host-workflow','',0);suppressSso(res,origin());return send(200,{ok:true});}
 if(route==='work-runs/admit'&&req.method==='POST'){
 if(!workAdmissionEnabled())throw fail('Not found.',404);
 if(new URL(req.url,origin()).search)throw fail('Exact work admission route required.',400);
 await limit('writes',120);
 const signedAt=Date.parse(session.authenticated_at);
 if(!Number.isFinite(signedAt)||signedAt>Date.now()+30000||Date.now()-signedAt>600000)throw fail('Sign in again before reviewing device admission.',403);
 await accessSnapshot(sql,actor,{authoritySql,readProjectAdministration:readAdministration});
 return send(200,await admitWorkRun(sql,actor,b));
 }
 if(route==='devices'&&req.method==='GET'){
  if(!deviceWorkerEnabled())return send(200,{enabled:false,devices:[]});
  const id=new URL(req.url,origin()).searchParams.get('id');
  if(id!==null&&!uuid(id))throw fail('Invalid device connection ID.');
  // A grant's client-generated primary key also identifies an uncertain operation.
  // An exact lookup must still work when the row has aged out of the recent list.
  const devices=await sql`SELECT id,principal,workflow_id,label,tenant,workspace,expires_at,revoked_at
   FROM workflow_devices WHERE owner=${actor} AND (${id}::uuid IS NULL OR id=${id}::uuid)
   ORDER BY created_at DESC LIMIT 100`;
  return send(200,{enabled:true,devices});
 }
 if(route==='devices/grant'&&req.method==='POST'){
 if(!deviceWorkerEnabled())throw fail('Local AI device execution is not enabled.',503);
 await limit('writes',120);
 const signedAt=Date.parse(session.authenticated_at);
 if(!Number.isFinite(signedAt)||signedAt>Date.now()+30000||Date.now()-signedAt>600000)throw fail('Sign in again before connecting a device.',403);
 await accessSnapshot(sql,actor,{authoritySql,readProjectAdministration:readAdministration});
 return send(200,await grantDevice(sql,actor,b));}
 if(route==='devices/revoke'&&req.method==='POST'){
 await limit('writes',120);
 if(!uuid(b.id)||b.confirmed!==true)throw fail('Confirm the device connection to revoke.');
 const rows=await sql`UPDATE workflow_devices SET revoked_at=coalesce(revoked_at,now()) WHERE id=${b.id}::uuid AND owner=${actor} RETURNING id`;
 if(!rows.length)throw fail('Device not found.',404);return send(200,{revoked:true});}
 if(route==='runs/start-status'&&req.method!=='GET')return send(405,{error:'Method not allowed.'});
 const {policy:p,context}=await accessSnapshot(sql,actor,{authoritySql,readProjectAdministration:readAdministration});
 // Workspace and catalogue reads consume source-owned metadata. Hub writes select their
 // own record below; session permissions and hub history use hub definitions.
 // Keep current authority checks per request, without a cross-user data cache.
 const roles=rolesStatus(p,Date.now(),context);
 if(!roles.workflowAuthorityActive&&route!=='authority/proposal'&&!(req.method==='GET'&&['me','workspace'].includes(route))){
  return send(503,{error:'Workflow authority is inactive.',roles});
 }
 if(route==='runs/start-status'){
  // An exact actor/operation probe before any catalogue, history or write path.
  // Never distinguish a missing run from a mismatched or inaccessible one.
  const op=req.headers['x-workflow-operation'],binding=req.headers['x-workflow-binding'];
  const held=()=>send(404,{error:'Previous start could not be verified. No new run was requested.'});
  if(!uuid(op)||typeof binding!=='string'||!/^0x[0-9a-f]{64}$/.test(binding))return held();
  const [row]=await sql`SELECT r.id AS run_id,w.id,w.revision,w.document,
    r.document->'definitionRevision' AS pinned,r.document->>'executor' AS executor,
    d.id AS connection_id
   FROM workflow_runs r JOIN workflow_definitions w ON w.id=r.workflow_id
   LEFT JOIN workflow_device_jobs j ON j.run_id=r.id AND j.step_index=0
   LEFT JOIN workflow_devices d ON d.id=j.connection_id AND d.owner=r.actor
    AND d.workflow_id=w.id AND d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at>now())
   WHERE r.actor=${actor} AND r.operation_id=${op}::uuid AND w.status='active'
   AND NOT (r.document ?| ARRAY['workId','phase4','crmAssignmentId','crmAssignmentDigest','crmNoteReview','crmCompletionReceipt'])
   AND ((j.id IS NULL AND NOT (r.document ? 'executor')) OR (d.id IS NOT NULL AND r.document->>'executor'='local-ai'))`;
  // A normal miss remains opaque. Review a proposed exact retry separately.
  const id=req.headers['x-review-workflow'],device=req.headers['x-review-connection']??null;
  if(!row&&typeof id==='string'&&/^[a-zA-Z0-9._:-]{1,128}$/.test(id)){
   if(device!==null&&!uuid(device))return held();
   const [def]=await sql`SELECT w.document,w.revision FROM workflow_definitions w
    WHERE w.id=${id} AND w.status='active'
    AND NOT EXISTS(SELECT 1 FROM workflow_runs WHERE actor=${actor} AND operation_id=${op}::uuid)
    AND (${device}::uuid IS NULL OR EXISTS(SELECT 1 FROM workflow_devices d
     WHERE d.id=${device}::uuid AND d.owner=${actor} AND d.workflow_id=w.id
     AND d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at>clock_timestamp())))`;
   if(!def)return held();
   const w={...def.document,id,revision:def.revision};
   if(w.control!=='hub'||isOwnedWorkflow(w)||!canViewWorkflow(p,context,w)||
      !canExecute(p,context,w)||!canReadRun(p,context,w)||
      (w.adapter==='local-ai'?(!device||!deviceWorkerEnabled()):device!==null)||
      startBinding(actor,w,op,device)!==binding)return held();
   return send(200,{reviewOnly:true,workflowId:id,operationId:op,binding});
  }
  if(!row||row.pinned!==row.revision)return held();
  const w={...row.document,id:row.id,revision:row.revision};
  if(w.control!=='hub'||isOwnedWorkflow(w)||!canViewWorkflow(p,context,w)||
     !canExecute(p,context,w)||!canReadRun(p,context,w))return held();
  if(w.adapter==='local-ai'?(!row.connection_id||!deviceWorkerEnabled()):!!row.connection_id)return held();
  const expected=startBinding(actor,w,op,row.connection_id);
  if(binding!==expected)return held();
  return send(200,{id:row.run_id,workflowId:w.id,operationId:op,binding:expected});
 }
 const stored=roles.workflowAuthorityActive&&req.method==='GET'&&['me','catalogue','runs','workspace'].includes(route)?(await definitions(sql,true)).filter(w=>!isOwnedWorkflow(w)):[];
 const synced=roles.workflowAuthorityActive&&req.method==='GET'&&['catalogue','workspace'].includes(route)?await sources(context):{workflows:[],sources:[]};
 const items=[...stored,...synced.workflows];
 const visible=items.filter(w=>w.status!=='removed'&&canViewWorkflow(p,context,w));
 const projects=[...new Set([...sites,...items.map(w=>w.site),...(p?.grants||[]).flatMap(g=>(g.resources||[]).filter(r=>/^project:[a-z][a-z0-9-]{0,62}$/.test(r)).map(r=>r.slice(8)))])].filter(validProjectId);
 const managedProjects=projects.filter(site=>canManageProject(p,context,site));
 const me={identity:actor,deviceWorkerEnabled:deviceWorkerEnabled(),projectAdministrator:projectAdministrator(p,context),canPrepareProposal:actor===ROOT||admin(p,context),admin:admin(p,context),ecosystemView:ecosystemView(p,context),managedProjects,permissions:visible.filter(w=>canExecute(p,context,w)).map(w=>w.id),canReadRuns:items.some(w=>canViewWorkflow(p,context,w)&&canReadRun(p,context,w)),roles,
  authority:roles.authority,controllerUrl:roles.controllerUrl,policyActive:roles.policyActive,
  policyRevision:roles.policyRevision,policyExpiresAt:roles.policyExpiresAt,policyExpired:roles.policyExpired,
  workflowSuspended:roles.workflowSuspended,workflowAuthorityActive:roles.workflowAuthorityActive};
 const catalogue={workflows:visible,projectRoles:projectRoleViews(p,context,visible),authority:'https://roles.bittrees.org',sources:synced.sources,coverage:'Source workflow metadata updates on refresh. Private content and execution approvals stay in the source app.'};
 async function readRuns() {
 const readable=items.filter(w=>canViewWorkflow(p,context,w)&&canReadRun(p,context,w)).map(w=>w.id);
 if(!readable.length)return [];
 const rows=await sql`SELECT id,workflow_id,(CASE WHEN document ? 'workId' THEN document-'acceptanceCriteria'-'sourceRef'-'evidence'-'workOwnerId'-'workProjectId'-'dependsOn'-'parentWorkId'-'workDeviceAdmission' ELSE document END)-'crmAssignmentId'-'crmAssignmentDigest'-'crmCompletionReceipt'-'phase4' AS document,(document ? 'workId' OR document ? 'phase4' OR document ? 'crmAssignmentId' OR document ? 'crmAssignmentDigest') AS governed_fields,revision,created_at FROM workflow_runs WHERE workflow_id=ANY(${readable}::text[]) ORDER BY created_at DESC LIMIT 100`;
 const ids=rows.map(r=>r.id);
 const jobs=deviceWorkerEnabled()&&ids.length?await sql`SELECT id,run_id,step_index,state,attempts,lease_until,evidence,evidence_hash,completed_at FROM workflow_device_jobs WHERE run_id=ANY(${ids}::uuid[]) ORDER BY step_index`:[];
 const noteReviews=crmNoteReviewEnabled(readCrmNoteApproval)&&ids.length
 ?await visibleCrmNoteReviews(sql,actor,rows.filter(r=>items.some(w=>w.id===r.workflow_id&&canExecute(p,context,w))).map(r=>r.id))
 :[];
 return rows.map(r=>{
  const {crmNoteReview,...document}=r.document;
  const noteReview=noteReviews.find(n=>n.run_id===r.id);
  const workflow=items.find(w=>w.id===r.workflow_id);
  return {...document,...runUiMetadata(r.document,workflow,r.governed_fields),id:r.id,workflowId:r.workflow_id,revision:r.revision,createdAt:r.created_at,
  deviceReceipts:jobs.filter(j=>j.run_id===r.id),...(noteReview?{noteReview}: {})};
 });
 }
 // The policy may have expired while waiting for source metadata or run evidence.
 function sendRead(body){
  const status=rolesStatus(p);
  if(!status.policyActive)throw new RolesUnavailable(undefined,status);
  return send(200,body);
 }
 if(route==='workspace'&&req.method==='GET')return sendRead({me,...catalogue,runs:await readRuns()});
 if(route==='me'&&req.method==='GET')return sendRead(me);
 if(route==='catalogue'&&req.method==='GET')return sendRead(catalogue);
 if(route==='authority/proposal'&&req.method==='POST'){
 if(actor!==ROOT&&!admin(p,context))throw fail('Only the controller or a current workflow administrator can prepare this proposal.',403);
 const [head]=await sql`SELECT h.revision,h.digest,p.document FROM roles_authority_head h LEFT JOIN roles_authority_policies p ON p.digest=h.digest WHERE h.singleton=true`;if(!head)throw fail('Roles authority is unavailable.',503);
 const policy=workflowProposal(head);
 return send(200,{policy,controller:ROOT,activation:'Approve this exact policy through the controller Safe in TLD. Preparing it does not activate access.',roles:'https://roles.bittrees.org/authority',controllerUrl:roles.controllerUrl});}
 if(route==='runs'&&req.method==='GET'){
 if(!me.canReadRuns)throw fail('Roles has not granted run-history access.',403);return sendRead({runs:await readRuns()});}
 if(req.method!=='POST')throw fail('Not found.',404);
 await limit('writes',120);
 if(route==='workflows/create'){
 const w=definition.parse(b.workflow);const id=randomUUID();
 const rows=await sql.query(`WITH ${authorityCte}, inserted AS (INSERT INTO workflow_definitions(id,document) SELECT $4,$5::jsonb FROM authority RETURNING id), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id) SELECT $6::uuid,$1,'workflow.created',id FROM inserted) SELECT id FROM inserted`,[actor,'workflow.manage',projectResource(w.site),id,JSON.stringify({...w,id,evidence:'Registered in Workflow hub'}),randomUUID()]);
 if(!rows.length)throw fail('Roles has not granted workflow administration.',403);return send(200,{id});}
 const [record]=await sql`SELECT id,document,status,revision FROM workflow_definitions WHERE id=${String(b.workflowId||'')} AND status<>'removed'`;if(!record)throw fail('Workflow not found.',404);
 const w={...record.document,id:record.id,status:record.status,revision:record.revision};
 if(isOwnedWorkflow(w))throw fail('Workflow not found.',404);
 if(!canViewWorkflow(p,context,w))throw fail('Workflow not found.',404);
 if(route==='workflows/status'){
 if(!['active','paused','removed'].includes(b.status)||!Number.isInteger(b.revision))throw fail('Choose a valid status and current revision.');
 const rows=await sql.query(`WITH ${authorityCte}, changed AS (UPDATE workflow_definitions SET status=$5,revision=revision+1,updated_at=now() WHERE id=$4 AND revision=$6 AND status<>'removed' AND EXISTS(SELECT 1 FROM authority) RETURNING id,revision), stopped AS (UPDATE workflow_runs SET document=jsonb_set(document,'{status}','"cancelled"'::jsonb),revision=revision+1,updated_at=now() WHERE workflow_id=$4 AND document->>'status' IN ('running','paused') AND $5='removed' AND EXISTS(SELECT 1 FROM changed)), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id) SELECT $7::uuid,$1,'workflow.'||$5,id FROM changed) SELECT * FROM changed`,[actor,'workflow.manage',projectResource(w.site),w.id,b.status,b.revision,randomUUID()]);
 if(!rows.length)throw fail('Authority or workflow changed. Refresh before retrying.',409);return send(200,{...rows[0],sourceEffect:'Source schedules and source permissions are unchanged.'});}
 if(route==='runs/start'){
 if(w.control!=='hub')throw fail('Use the source website to trigger this workflow.',409);if(!uuid(b.operationId))throw fail('A stable operation ID is required.');
 // A hub tab pins its current actor, definition and selected connection.
 if(Object.hasOwn(b,'binding')&&b.binding!==startBinding(actor,w,b.operationId,w.adapter==='local-ai'?b.connectionId:null))
  throw fail('Workflow or session changed. Check the original start.',409);
 if(b.reviewedRetry===true&&(!b.binding||w.status!=='active'||!canExecute(p,context,w)||!canReadRun(p,context,w)))
  throw fail('Previous start is unavailable.',404);
 if(w.adapter==='local-ai'){
  if(!deviceWorkerEnabled())throw fail('Local AI device execution is not enabled.',503);
  const started=await startDeviceRun(sql,actor,w,{operationId:b.operationId,connectionId:b.connectionId});
  if(b.reviewedRetry===true&&started.replayed)throw fail('Check the original start.',409);
  return send(200,started);
 }
 const runId=randomUUID(),run={status:'running',name:w.name,kind:w.kind,definitionRevision:w.revision,steps:w.steps.map(s=>({...s,status:'pending'}))};
 const rows=await sql.query(`WITH ${authorityCte}, eligible AS (SELECT id FROM workflow_definitions WHERE id=$4 AND status='active' AND revision=$8 FOR SHARE), inserted AS (INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document) SELECT $5::uuid,$4,$1,$6::uuid,$7::jsonb FROM authority,eligible ON CONFLICT(actor,operation_id) DO NOTHING RETURNING id,document,revision), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id,run_id) SELECT $9::uuid,$1,'run.started',$4,id FROM inserted) SELECT * FROM inserted`,[actor,'workflow.execute',w.id,w.id,runId,b.operationId,JSON.stringify(run),w.revision,randomUUID()]);
 if(!rows.length&&b.reviewedRetry===true)throw fail('Check the original start.',409);
 if(!rows.length){const [old]=await sql`SELECT id,workflow_id FROM workflow_runs WHERE actor=${actor} AND operation_id=${b.operationId}`;const fresh=await accessSnapshot(sql,actor,{authoritySql,readProjectAdministration:readAdministration});if(old&&old.workflow_id===w.id&&canExecute(fresh.policy,fresh.context,w))return send(200,{id:old.id,replayed:true});throw fail('Authority or workflow changed; refresh before starting.',409);}
 if(w.kind==='automated'){
 let result;try{const r=await fetcher('https://roles.bittrees.org/api/health',{signal:AbortSignal.timeout(10000),redirect:'error'});const data=await r.json();const health=rolesHealthResult(r,data);result={...run,status:health.healthy?'completed':'failed',steps:run.steps.map(s=>({...s,status:health.healthy?'completed':'failed',note:health.note,completedAt:new Date().toISOString()}))};}catch{result={...run,status:'failed',steps:run.steps.map(s=>({...s,status:'failed',note:'Roles did not confirm availability. Retry with a new run.'}))};}
 // Commit the receipt only under current authority and active workflow state.
 const saved=await sql.query(`WITH ${authorityCte}, eligible AS (SELECT id FROM workflow_definitions WHERE id=$3 AND status='active' FOR SHARE), changed AS (UPDATE workflow_runs SET document=$5::jsonb,revision=revision+1,updated_at=now() WHERE id=$4::uuid AND document->>'status'='running' AND EXISTS(SELECT 1 FROM authority) AND EXISTS(SELECT 1 FROM eligible) RETURNING id), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id,run_id) SELECT $6::uuid,$1,'run.finished',$3,id FROM changed) SELECT * FROM changed`,[actor,'workflow.execute',w.id,runId,JSON.stringify(result),randomUUID()]);
 if(!saved.length)return send(200,{id:runId,status:'running',notice:'Receipt not committed because authority or workflow state changed. Review this run.'});
 }return send(200,{id:runId});}
 if(route==='runs/update'){
 if(b.action==='approve-crm-note'){
 if(!crmNoteReviewEnabled(readCrmNoteApproval))throw fail('CRM note approvals are not enabled.',503);
 if(!canExecute(p,context,w))throw fail('Roles has not granted workflow execution.',403);
 return send(200,await approveCrmNote(sql,actor,w.id,b,{
 readApproval:readCrmNoteApproval,readReplayBinding:readPrivateNoteReplayBinding,token:process.env.WORKFLOW_MCP_DEVICE_TOKEN,
 crmKey:process.env.WORKFLOW_CRM_ASSIGNMENT_PUBLIC_KEY,decisionKey:process.env.ROLES_MCP_DECISION_PUBLIC_KEY,
 refreshAuthority:owner=>accessSnapshot(sql,owner,{authoritySql,readProjectAdministration:readAdministration}),
 }));
 }
 if(!uuid(b.runId)||!Number.isInteger(b.revision))throw fail('Choose a run and its current revision.');const [row]=await sql`SELECT document,revision FROM workflow_runs WHERE id=${b.runId}::uuid AND workflow_id=${w.id}`;if(!row)throw fail('Run not found.',404);if(row.revision!==b.revision)throw fail('Run changed; refresh before retrying.',409);
 let run=row.document;
 if((run.workId!==undefined||run.phase4!==undefined)&&b.action!=='cancel')throw fail('Governed work requires verified source completion and scoped execution.',409);
 if(run.crmAssignmentDigest!==undefined&&b.action!=='cancel')throw fail('CRM assignments require a verified result receipt.',409);
 assertCorrectionApproval(run,actor,b.action,b.stepIndex);
 if(b.action==='complete')run=advance(run,b.stepIndex,b.note);
 else if(b.action==='pause'&&run.status==='running')run={...run,status:'paused'};
 else if(b.action==='resume'&&run.status==='paused')run={...run,status:'running'};
 else if(b.action==='cancel'&&['running','paused'].includes(run.status))run={...run,status:'cancelled'};
 else throw fail('This action is not available for this run.',409);
 if(w.kind==='automated'&&b.action!=='cancel')throw fail('Automated runs use their service receipt; only cancellation is available.',409);
 const rows=await sql.query(`WITH ${authorityCte}, eligible AS (SELECT id FROM workflow_definitions WHERE id=$3 AND status='active' FOR SHARE), changed AS (UPDATE workflow_runs SET document=$6::jsonb,revision=revision+1,updated_at=now() WHERE id=$4::uuid AND revision=$5 AND workflow_id=$3 AND EXISTS(SELECT 1 FROM authority) AND ($8='cancel' OR EXISTS(SELECT 1 FROM eligible)) RETURNING id), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id,run_id) SELECT $7::uuid,$1,'run.'||$8,$3,id FROM changed) SELECT * FROM changed`,[actor,'workflow.execute',w.id,b.runId,b.revision,JSON.stringify(run),randomUUID(),b.action]);if(!rows.length)throw fail('Authority, workflow or run changed. Refresh before retrying.',409);return send(200,{id:b.runId});}
 throw fail('Not found.',404);
 }catch(e){
 if((e instanceof RolesUnavailable&&e.cause)||(!e.status&&e.name!=='ZodError')){
  try{reportFailure(serviceDiagnostic(e,diagnosticRoute));}catch{/* Diagnostics cannot alter the protected response. */}
 }
 if(e instanceof RolesUnavailable){
  // Only authenticated workspace reads need expiry details, never sign-in probes.
  const roles=['me','workspace'].includes(diagnosticRoute)?e.roles:null;
  return send(503,{error:e.message,roles:roles??rolesStatus(null)});
 }
 if(diagnosticRoute==='workflows/create'&&e.name==='ZodError'){
  return send(400,{error:'Review the highlighted workflow fields.',issues:e.issues.map(({path,message})=>({path,message}))});
 }
 return send(e.status|| (e.name==='ZodError'?400:503),{error:e.status?e.message:e.name==='ZodError'?'Check the workflow fields and step execution types.':'The workflow service is temporarily unavailable.'});}
}
}
// A deployment must deliberately compose already authenticated private ports.
// The ordinary exported handler remains off regardless of environment flags.
export function createPrivateNoteHost(ports, handlerOptions) {
 const composed=createPrivateNoteHostPorts(ports);
 return composed ? createHandler({...handlerOptions,...composed}) : null;
}
// Deliberate private installation with fixed CRM transport. Identity/decision
// custody and the exact live pin still come from the reviewed server host.
export function createPrivateNotePilotDeployment({
 env=process.env,current,decideClaim,readbackCredentials,crmDatasetBearer,crmTransport,now=Date.now,
}={},handlerOptions) {
 const readPausedConsent=createFixedPausedCrmConsent({env,current,readbackCredentials,crmDatasetBearer,crmTransport,now});
 return readPausedConsent?createPrivateNoteHost({env,current,decideClaim,readbackCredentials,readPausedConsent,now},handlerOptions):null;
}
export default createHandler();
