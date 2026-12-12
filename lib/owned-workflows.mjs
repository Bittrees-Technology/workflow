import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {definition,advance,fail} from './model.mjs';
import {canonical} from './device-roles-proof.mjs';
import {rolesHealthResult} from './roles-health.mjs';

export const personalDigest=value=>createHash('sha256').update(canonical(value)).digest('hex');
export const isOwnedWorkflow=w=>w?.ownership!==undefined;
const project=z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const scopeId=z.string().regex(/^scope:[a-f0-9]{64}$/);
const base={operationId:z.uuid()};
const createInput=z.object({...base,scopeId,project,workflow:definition}).strict();
const statusInput=z.object({...base,workflowId:z.string().max(128),revision:z.int().positive(),status:z.enum(['active','paused','removed'])}).strict();
const startInput=z.object({...base,workflowId:z.string().max(128)}).strict();
const updateInput=z.object({...base,workflowId:z.string().max(128),runId:z.uuid(),revision:z.int().positive(),action:z.enum(['complete','pause','resume','cancel']),stepIndex:z.int().nonnegative().optional(),note:z.string().max(2000).optional()}).strict();
const identityFor=identity=>/^0x[a-f0-9]{40}$/.test(identity)?{kind:'wallet',value:identity}:{kind:'email',value:identity};

// This receives only a server-verified Roles result, never a browser assertion.
// The portable signed transport performs the cryptographic verification first.
export function checkedPersonalDecision(d,identity,input,now=Date.now()){
 const q=d?.request;
 if(!d||canonical(d.identity)!==canonical(identityFor(identity))||!q||canonical(q.identity)!==canonical(d.identity)||
  q.project!==input.project||q.action!==input.action||q.scopeId!==input.scopeId||q.workflowId!==input.workflowId||q.operationId!==input.operationId||q.parametersDigest!==input.parametersDigest||
  !Number.isSafeInteger(d.checkedAt)||!Number.isSafeInteger(d.expiresAt)||d.checkedAt>now+1000||d.expiresAt<=now||d.expiresAt<=d.checkedAt||d.expiresAt-d.checkedAt>5000||!Array.isArray(d.scopes)||d.scopes.length>100||
  typeof d.authoritative!=='boolean'||typeof d.allowed!=='boolean'||!(d.policyDigest===null||typeof d.policyDigest==='string'&&/^[a-f0-9]{64}$/.test(d.policyDigest))||d.ownerOnly!==true||d.grantsSourceAuthority!==false||d.schedulesAllowed!==false||canonical(d.executionAdapters)!==canonical(['human','roles-health']))throw fail('Current role authority could not be verified.',503);
 if(!d.authoritative||!d.allowed){if(input.action==='list'&&!d.scopes.length)return {...d,validUntil:d.expiresAt};throw fail('Roles has not approved personal workflows for this role and project.',403);}
 if(!d.policyDigest)throw fail('Current role authority could not be verified.',503);
 const ids=new Set();
 for(const s of d.scopes){
  if(!s||!scopeId.safeParse(s.id).success||ids.has(s.id)||s.project!==input.project||!project.safeParse(s.project).success||typeof s.roleId!=='string'||!s.roleId.length||s.roleId.length>240||typeof s.name!=='string'||!s.name.trim()||s.name.length>120||!Number.isSafeInteger(s.expiresAt)||s.expiresAt<=now||s.expiresAt>d.expiresAt)throw fail('Current role authority could not be verified.',503);
  ids.add(s.id);
 }
 if(input.action!=='list'&&!d.scopes.some(s=>s.id===input.scopeId))throw fail('Your selected role is no longer available.',403);
 return {...d,validUntil:Math.min(d.expiresAt,...d.scopes.map(s=>s.expiresAt))};
}

// Proof expiry is checked again by PostgreSQL in the same statement as each
// write/read. Ownership and the immutable scope are independent of role labels.
const proofCte=`proof AS (SELECT $1::text AS actor WHERE to_timestamp($2::double precision/1000)>now() AND to_timestamp($3::double precision/1000)<=now()+interval '1 second' AND $2::bigint>$3::bigint AND $2::bigint-$3::bigint<=5000)`;
const ownedCte=`${proofCte}, owned AS (SELECT id,document,status,revision FROM workflow_definitions WHERE id=$4 AND document->'ownership'->>'owner'=$1 AND document->'ownership'->>'scopeId'=$5 AND document->'ownership'->>'roleId'=$6 AND document->>'site'=$7 AND document->'ownership'->>'project'=$7 AND EXISTS(SELECT 1 FROM proof) FOR UPDATE)`;
const guardParams=(d,identity,w)=>[identity,d.validUntil,d.checkedAt,w.id,w.ownership.scopeId,w.ownership.roleId,w.site];
const publicDefinition=r=>({...r.document,id:r.id,status:r.status,revision:r.revision,updatedAt:r.updated_at});

const eventId=(identity,operationId)=>{const h=personalDigest(['personal-operation',identity,operationId]);return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-a${h.slice(17,20)}-${h.slice(20,32)}`;};

export function createOwnedWorkflows({sql,readAuthority,fetcher=fetch,now=Date.now}){
 async function decision(identity,action,project,scopeId,workflowId,operationId,parameters){
  const input={action,project,scopeId,workflowId,operationId,parametersDigest:personalDigest(parameters)};
  return checkedPersonalDecision(await readAuthority(identity,input),identity,input,now());
 }
 async function record(identity,id,includeRemoved=false){
  const [r]=await sql`SELECT id,document,status,revision,updated_at FROM workflow_definitions WHERE id=${id} AND document->'ownership'->>'owner'=${identity} AND (${includeRemoved} OR status<>'removed')`;
  if(!r)throw fail('Workflow not found.',404);
  return publicDefinition(r);
 }
 async function authorize(identity,action,w,b){
  const d=await decision(identity,action,w.site,w.ownership.scopeId,w.id,b.operationId,b);
  if(!d.scopes.some(s=>s.id===w.ownership.scopeId&&s.roleId===w.ownership.roleId&&s.project===w.site))throw fail('The original role scope is no longer available.',403);
  return d;
 }
 async function replay(identity,d,w,b,action,runId=null){
  const [event]=await sql.query(`WITH ${ownedCte} SELECT e.action,e.workflow_id,e.run_id FROM workflow_events e WHERE e.id=$8::uuid AND e.actor=$1 AND EXISTS(SELECT 1 FROM owned)`,[...guardParams(d,identity,w),eventId(identity,b.operationId)]);
  if(!event)return false;
  if(event.workflow_id!==w.id||event.run_id!==runId||event.action!==action+':'+personalDigest(b))throw fail('Operation ID was already used.',409);
  return true;
 }
 async function workspace(identity,site,scopesOnly=false){
  project.parse(site);
  const d=await decision(identity,'list',site,null,null,randomUUID(),{project:site});
  if(scopesOnly)return {reason:d.reason,projects:d.allowed&&d.authoritative&&d.scopes.length?[site]:[]};
  if(!d.allowed)return {scopes:[],workflows:[],runs:[],authority:'https://roles.bittrees.org',reason:d.reason,authoritative:d.authoritative};
  const scopes=d.scopes.map(({id,project,roleId,name,expiresAt})=>({id,project,roleId,name,expiresAt}));
  const rows=await sql.query(`WITH ${proofCte} SELECT id,document,status,revision,updated_at FROM workflow_definitions WHERE document->'ownership'->>'owner'=$1 AND document->>'site'=$4 AND EXISTS(SELECT 1 FROM proof) ORDER BY updated_at DESC LIMIT 100`,[identity,d.validUntil,d.checkedAt,site]);
  const authorized=rows.map(publicDefinition).filter(w=>scopes.some(s=>s.id===w.ownership.scopeId&&s.roleId===w.ownership.roleId&&s.project===w.site));
  const workflows=authorized.filter(w=>w.status!=='removed');
  const runs=authorized.length?await sql.query(`WITH ${proofCte} SELECT id,workflow_id,document,revision,created_at FROM workflow_runs WHERE actor=$1 AND workflow_id=ANY($4::text[]) AND EXISTS(SELECT 1 FROM proof) ORDER BY created_at DESC LIMIT 100`,[identity,d.validUntil,d.checkedAt,authorized.map(w=>w.id)]):[];
  return {reason:d.reason,scopes,workflows,runs:runs.map(r=>({...r.document,id:r.id,workflowId:r.workflow_id,revision:r.revision,createdAt:r.created_at})),authority:'https://roles.bittrees.org'};
 }
 async function create(identity,body){
  const b=createInput.parse(body),d=await decision(identity,'create',b.project,b.scopeId,null,b.operationId,b),scope=d.scopes.find(s=>s.id===b.scopeId),w=b.workflow;
  const label=scope.name.trim().slice(0,60);
  if(w.site!==scope.project||w.control!=='hub'||w.roles.length!==1||w.roles[0]!==label||w.steps.some(s=>s.role!==label)||w.adapter==='local-ai')throw fail('Use your selected role and project for every step. Source actions need separate authority.',403);
  if(w.kind==='automated'&&w.adapter!=='roles-health')throw fail('Choose an approved automated step.',403);
  const id='own:'+personalDigest([identity,b.operationId]);
  const document={...w,id,ownership:{owner:identity,scopeId:scope.id,roleId:scope.roleId,project:scope.project},creationDigest:personalDigest(b),evidence:'Created by its owner under a current scoped Roles decision.'};
  const rows=await sql.query(`WITH ${proofCte}, inserted AS (INSERT INTO workflow_definitions(id,document) SELECT $4,$5::jsonb FROM proof ON CONFLICT(id) DO NOTHING RETURNING id), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id) SELECT $6::uuid,$1,'workflow.own.created',id FROM inserted) SELECT id FROM inserted`,[identity,d.validUntil,d.checkedAt,id,JSON.stringify(document),randomUUID()]);
  if(rows.length)return {id};
  const [old]=await sql.query(`WITH ${proofCte} SELECT id,document,status FROM workflow_definitions WHERE id=$4 AND document->'ownership'->>'owner'=$1 AND EXISTS(SELECT 1 FROM proof)`,[identity,d.validUntil,d.checkedAt,id]);
  if(old&&old.status!=='removed'&&old.document.creationDigest===document.creationDigest)return {id,replayed:true};
  throw fail('Authority or workflow changed. Refresh before retrying.',409);
 }
 async function status(identity,body){
  const b=statusInput.parse(body),w=await record(identity,b.workflowId,true),d=await authorize(identity,'manage',w,b),action='workflow.own.'+b.status;
  if(await replay(identity,d,w,b,action))return {id:w.id,revision:w.revision,replayed:true};
  if(w.status==='removed')throw fail('Workflow not found.',404);
  const operation={id:b.operationId,digest:personalDigest(b)};
  if(w.lastOperation?.id===operation.id){if(w.lastOperation.digest!==operation.digest)throw fail('Operation ID was already used.',409);return {id:w.id,revision:w.revision,replayed:true};}
  const rows=await sql.query(`WITH ${ownedCte}, changed AS (UPDATE workflow_definitions SET status=$8,document=jsonb_set(document,'{lastOperation}',$11::jsonb),revision=revision+1,updated_at=now() WHERE id=$4 AND revision=$9 AND status<>'removed' AND EXISTS(SELECT 1 FROM owned) RETURNING id,revision), stopped AS (UPDATE workflow_runs SET document=jsonb_set(document,'{status}','"cancelled"'::jsonb),revision=revision+1,updated_at=now() WHERE workflow_id=$4 AND actor=$1 AND document->>'status' IN ('running','paused') AND $8='removed' AND EXISTS(SELECT 1 FROM changed)), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id) SELECT $10::uuid,$1,$12,id FROM changed) SELECT * FROM changed`,[...guardParams(d,identity,w),b.status,b.revision,eventId(identity,b.operationId),JSON.stringify(operation),action+':'+personalDigest(b)]);
  if(!rows.length){if(await replay(identity,d,w,b,action))return {id:w.id,replayed:true};throw fail('Authority or workflow changed. Refresh before retrying.',409);}
  return rows[0];
 }
 async function start(identity,body){
  const b=startInput.parse(body),w=await record(identity,b.workflowId),d=await authorize(identity,'execute',w,b);
  // Defend against a corrupted/older definition selecting a stronger adapter.
  if(w.control!=='hub'||!['human','automated'].includes(w.kind)||w.kind==='automated'&&(w.adapter!=='roles-health'||w.steps.length!==1||w.steps.some(s=>s.mode!=='automated'))||w.kind==='human'&&w.steps.some(s=>s.mode!=='human'))throw fail('This workflow needs separate execution authority.',403);
  const runId=randomUUID(),run={status:'running',name:w.name,kind:w.kind,definitionRevision:w.revision,steps:w.steps.map(s=>({...s,status:'pending'}))};
  const rows=await sql.query(`WITH ${ownedCte}, inserted AS (INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document) SELECT $8::uuid,$4,$1,$9::uuid,$10::jsonb FROM owned WHERE status='active' AND revision=$11 ON CONFLICT(actor,operation_id) DO NOTHING RETURNING id), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id,run_id) SELECT $12::uuid,$1,'run.own.started',$4,id FROM inserted) SELECT id FROM inserted`,[...guardParams(d,identity,w),runId,b.operationId,JSON.stringify(run),w.revision,randomUUID()]);
  if(!rows.length){
   const old=await sql.query(`WITH ${ownedCte} SELECT r.id FROM workflow_runs r JOIN owned w ON w.id=r.workflow_id WHERE r.actor=$1 AND r.operation_id=$8::uuid`,[...guardParams(d,identity,w),b.operationId]);
   if(old.length)return {id:old[0].id,replayed:true};
   throw fail('Authority or workflow changed. Refresh before retrying.',409);
  }
  if(w.kind==='automated'){
   let result;
   try{const r=await fetcher('https://roles.bittrees.org/api/health',{redirect:'error',signal:AbortSignal.timeout(10000)}),health=rolesHealthResult(r,await r.json());result={...run,status:health.healthy?'completed':'failed',steps:run.steps.map(s=>({...s,status:health.healthy?'completed':'failed',note:health.note,completedAt:new Date().toISOString()}))};}
   catch{result={...run,status:'failed',steps:run.steps.map(s=>({...s,status:'failed',note:'Roles availability could not be confirmed.'}))};}
   // Network work can outlive its decision. Obtain a fresh exact receipt proof.
   let fresh;
   try{fresh=await authorize(identity,'execute',w,{...b,runId,receiptDigest:personalDigest(result)});}catch{return {id:runId,notice:'Role authority changed; the result was not committed. Review this run.'};}
   const saved=await sql.query(`WITH ${ownedCte} UPDATE workflow_runs SET document=$9::jsonb,revision=revision+1,updated_at=now() WHERE id=$8::uuid AND actor=$1 AND workflow_id=$4 AND document->>'status'='running' AND EXISTS(SELECT 1 FROM owned WHERE status='active' AND revision=$10) RETURNING id`,[...guardParams(fresh,identity,w),runId,JSON.stringify(result),w.revision]);
   if(!saved.length)return {id:runId,notice:'Workflow changed; the result was not committed. Review this run.'};
  }
  return {id:runId};
 }
 async function update(identity,body){
  const b=updateInput.parse(body),w=await record(identity,b.workflowId),d=await authorize(identity,'execute',w,b),action='run.own.'+b.action;
  if(await replay(identity,d,w,b,action,b.runId))return {id:b.runId,replayed:true};
  const [row]=await sql`SELECT document,revision FROM workflow_runs WHERE id=${b.runId}::uuid AND actor=${identity} AND workflow_id=${w.id}`;
  if(!row)throw fail('Run not found.',404);
  const operation={id:b.operationId,digest:personalDigest(b)};
  if(row.document.lastOperation?.id===operation.id){if(row.document.lastOperation.digest!==operation.digest)throw fail('Operation ID was already used.',409);return {id:b.runId,replayed:true};}
  if(row.revision!==b.revision)throw fail('Run changed. Refresh before retrying.',409);
  let run=row.document;
  if(b.action==='complete')run=advance(run,b.stepIndex,b.note);
  else if(b.action==='pause'&&run.status==='running')run={...run,status:'paused'};
  else if(b.action==='resume'&&run.status==='paused')run={...run,status:'running'};
  else if(b.action==='cancel'&&['running','paused'].includes(run.status))run={...run,status:'cancelled'};
  else throw fail('This action is not available for this run.',409);
  if(w.kind==='automated'&&b.action!=='cancel')throw fail('Automated steps require their service receipt.',409);
  run={...run,lastOperation:operation};
  const rows=await sql.query(`WITH ${ownedCte}, changed AS (UPDATE workflow_runs SET document=$10::jsonb,revision=revision+1,updated_at=now() WHERE id=$8::uuid AND actor=$1 AND workflow_id=$4 AND revision=$9 AND EXISTS(SELECT 1 FROM owned WHERE status<>'removed' AND ($11='cancel' OR status='active')) RETURNING id), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id,run_id) SELECT $12::uuid,$1,$13,$4,id FROM changed) SELECT id FROM changed`,[...guardParams(d,identity,w),b.runId,b.revision,JSON.stringify(run),b.action,eventId(identity,b.operationId),action+':'+personalDigest(b)]);
  if(!rows.length){if(await replay(identity,d,w,b,action,b.runId))return {id:b.runId,replayed:true};throw fail('Authority, workflow or run changed. Refresh before retrying.',409);}
  return {id:b.runId};
 }
 return {workspace,create,status,start,update};
}
