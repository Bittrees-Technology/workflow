import {neon} from '@neondatabase/serverless';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {createPublicClient,http} from 'viem';import {mainnet} from 'viem/chains';import {parseSiweMessage} from 'viem/siwe';
import {definition,advance,fail,admin,allowed} from '../lib/model.mjs';import {authorityCte,currentPolicy,definitions} from '../lib/storage.mjs';
const ROOT='0x1b6c450fadb7c77191f152473fc2f79dc515fa77',RAGING='0xe5350d96fc3161bf5c385843ec5ee24e8b465b2f';
const hash=v=>createHash('sha256').update(v).digest('hex'),origin=()=>process.env.APP_ORIGIN||'https://workflow.bittrees.org';
const cookie=(req,name)=>String(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='))?.slice(name.length+1)||'';
const setCookie=(res,name,value,age)=>res.setHeader('Set-Cookie',`${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${age}`);
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
export default async function handler(req,res){
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Robots-Tag','noindex');
 const send=(status,body)=>res.status(status).json(body);
 try{
 const route=new URL(req.url,origin()).pathname.replace(/^\/api\/?/,'');
 if(route==='health'&&req.method==='GET')return send(200,{ok:true,site:'workflow.bittrees.org',authority:'https://roles.bittrees.org',storage:Boolean(process.env.DATABASE_URL)});
 if(!['GET','POST'].includes(req.method))return send(405,{error:'Method not allowed.'});
 if(req.method==='POST'&&req.headers.origin!==origin())throw fail('Request origin rejected.',403);
 let b=req.body||{};if(Buffer.byteLength(typeof b==='string'?b:JSON.stringify(b))>32000)throw fail('Request too large.',413);
 if(typeof b==='string'){try{b=JSON.parse(b||'{}');}catch{throw fail('Invalid JSON.');}}
 if(!b||Array.isArray(b)||typeof b!=='object')throw fail('Invalid request.');
 if(!process.env.DATABASE_URL)throw fail('Workflow storage is not configured.',503);
 const sql=neon(process.env.DATABASE_URL);
 if(route==='catalogue'&&req.method==='GET'){
 if(['https://roles.bittrees.org','https://index.bittrees.org'].includes(req.headers.origin)){res.setHeader('Access-Control-Allow-Origin',req.headers.origin);res.setHeader('Vary','Origin');}
 return send(200,{workflows:await definitions(sql),authority:'https://roles.bittrees.org',coverage:'Source-reviewed registry. Source execution history is not imported automatically.'});}
 async function limit(bucket,max){const key=hash(`${bucket}|${req.headers['x-forwarded-for']||'unknown'}|${Math.floor(Date.now()/600000)}`);const [r]=await sql`INSERT INTO workflow_rate_limits(key,count,expires_at) VALUES(${key},1,now()+interval '10 minutes') ON CONFLICT(key) DO UPDATE SET count=workflow_rate_limits.count+1 RETURNING count`;if(r.count>max)throw fail('Please try again in a few minutes.',429);}
 if(route==='auth/nonce'&&req.method==='POST'){await limit('nonce',20);const nonce=randomBytes(24).toString('hex');await sql`INSERT INTO workflow_nonces(hash,expires_at) VALUES(${hash(nonce)},now()+interval '5 minutes')`;setCookie(res,'__Host-workflow-nonce',nonce,300);return send(200,{nonce,domain:new URL(origin()).host,uri:origin()});}
 if(route==='auth/wallet'&&req.method==='POST'){
 await limit('wallet',30);if(typeof b.message!=='string'||b.message.length>4000||typeof b.signature!=='string'||b.signature.length>12000)throw fail('Invalid sign-in request.');
 let p;try{p=parseSiweMessage(b.message);}catch{throw fail('Invalid wallet message.');}const nonce=cookie(req,'__Host-workflow-nonce');
 if(!nonce||p.nonce!==nonce||p.domain!==new URL(origin()).host||p.uri!==origin()||p.chainId!==1||p.version!=='1'||!p.issuedAt||Math.abs(Date.now()-p.issuedAt.getTime())>300000||!p.expirationTime||p.expirationTime.getTime()<=Date.now()||p.expirationTime.getTime()-p.issuedAt.getTime()>300000||!/^0x[a-f0-9]{40}$/i.test(p.address||''))throw fail('Wallet challenge expired or belongs to another website.',401);
 const [challenge]=await sql`DELETE FROM workflow_nonces WHERE hash=${hash(nonce)} AND expires_at>now() RETURNING hash`;if(!challenge)throw fail('Wallet challenge already used.',401);
 const client=createPublicClient({chain:mainnet,transport:http(process.env.ETH_RPC_URL||'https://ethereum-rpc.publicnode.com',{timeout:10000})});
 if(!await client.verifyMessage({address:p.address,message:b.message,signature:b.signature}))throw fail('Wallet signature rejected.',401);
 const session=randomBytes(32).toString('hex');await sql`INSERT INTO workflow_sessions(hash,identity,expires_at) VALUES(${hash(session)},${p.address.toLowerCase()},now()+interval '8 hours')`;setCookie(res,'__Host-workflow',session,28800);return send(200,{ok:true});}
 const [session]=await sql`SELECT identity FROM workflow_sessions WHERE hash=${hash(cookie(req,'__Host-workflow'))} AND expires_at>now()`;const actor=session?.identity;
 if(route==='me'&&req.method==='GET'){
 const p=await currentPolicy(sql);const items=actor?await definitions(sql):[];
 return send(200,{identity:actor||null,admin:actor?admin(p,actor):false,permissions:items.filter(w=>allowed(p,actor,'workflow.execute',w.id)).map(w=>w.id),canReadRuns:actor?allowed(p,actor,'workflow.read','registry'):false,authority:'https://roles.bittrees.org',policyActive:Boolean(p&&Date.parse(p.expiresAt)>Date.now()),workflowAuthorityActive:Boolean(p?.scopes.some(s=>s.id==='workflow'&&s.mode==='roles-authoritative')&&Date.parse(p.expiresAt)>Date.now()),requestedAdmin:{name:'raging.eth',address:RAGING,status:admin(p,RAGING)?'active':'controller-approval-required'}});}
 if(!actor)throw fail('Connect your wallet to continue.',401);
 if(route==='auth/logout'&&req.method==='POST'){await sql`DELETE FROM workflow_sessions WHERE hash=${hash(cookie(req,'__Host-workflow'))}`;setCookie(res,'__Host-workflow','',0);return send(200,{ok:true});}
 if(route==='authority/proposal'&&req.method==='POST'){
 if(![RAGING,ROOT].includes(actor)&&!admin(await currentPolicy(sql),actor))throw fail('Only the requested administrator or current administrator can prepare this proposal.',403);
 const [head]=await sql`SELECT h.revision,h.digest,p.document FROM roles_authority_head h LEFT JOIN roles_authority_policies p ON p.digest=h.digest WHERE h.singleton=true`;if(!head)throw fail('Roles authority is unavailable.',503);
 const now=Date.now(),expiresAt=new Date(now+30*86400000).toISOString();
 const base=head.document?structuredClone(head.document):{version:1,audience:'https://roles.bittrees.org',chainId:1,scopes:[],roles:[],grants:[],suspensions:[]};
 const policy={...base,revision:Number(head.revision)+1,previousDigest:head.digest,issuedAt:new Date(now).toISOString(),expiresAt:head.document?.expiresAt&&Date.parse(head.document.expiresAt)>now?head.document.expiresAt:expiresAt,nonce:randomBytes(32).toString('hex')};
 policy.scopes=policy.scopes.filter(s=>s.id!=='workflow').concat({id:'workflow',domain:'workflow.bittrees.eth',mode:'roles-authoritative'});
 policy.roles=policy.roles.filter(r=>r.id!=='workflow.administrator').concat({id:'workflow.administrator',scope:'workflow',actions:['workflow.manage','workflow.execute','workflow.read'],authentication:'wallet'});
 policy.grants=policy.grants.filter(g=>g.id!=='workflow-raging-admin').concat({id:'workflow-raging-admin',principal:RAGING,role:'workflow.administrator',resources:['registry'],expiresAt:policy.expiresAt});
 return send(200,{policy,controller:ROOT,activation:'Approve this exact policy through the controller Safe in TLD. Preparing it does not activate access.',roles:'https://roles.bittrees.org/authority',controllerUrl:'https://tld.bittrees.org'});}
 const p=await currentPolicy(sql);
 if(route==='runs'&&req.method==='GET'){if(!allowed(p,actor,'workflow.read','registry'))throw fail('Roles has not granted run-history access.',403);const rows=await sql`SELECT id,workflow_id,document,revision,created_at FROM workflow_runs ORDER BY created_at DESC LIMIT 100`;return send(200,{runs:rows.map(r=>({...r.document,id:r.id,workflowId:r.workflow_id,revision:r.revision,createdAt:r.created_at}))});}
 if(req.method!=='POST')throw fail('Not found.',404);
 await limit('writes',120);
 if(route==='workflows/create'){
 const w=definition.parse(b.workflow);const id=randomUUID();
 const rows=await sql.query(`WITH ${authorityCte}, inserted AS (INSERT INTO workflow_definitions(id,document) SELECT $4,$5::jsonb FROM authority RETURNING id), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id) SELECT $6::uuid,$1,'workflow.created',id FROM inserted) SELECT id FROM inserted`,[actor,'workflow.manage','registry',id,JSON.stringify({...w,id,evidence:'Registered in Workflow hub'}),randomUUID()]);
 if(!rows.length)throw fail('Roles has not granted workflow administration.',403);return send(200,{id});}
 const [record]=await sql`SELECT id,document,status,revision FROM workflow_definitions WHERE id=${String(b.workflowId||'')} AND status<>'removed'`;if(!record)throw fail('Workflow not found.',404);
 const w={...record.document,id:record.id,status:record.status,revision:record.revision};
 if(route==='workflows/status'){
 if(!['active','paused','removed'].includes(b.status)||!Number.isInteger(b.revision))throw fail('Choose a valid status and current revision.');
 const rows=await sql.query(`WITH ${authorityCte}, changed AS (UPDATE workflow_definitions SET status=$5,revision=revision+1,updated_at=now() WHERE id=$4 AND revision=$6 AND status<>'removed' AND EXISTS(SELECT 1 FROM authority) RETURNING id,revision), stopped AS (UPDATE workflow_runs SET document=jsonb_set(document,'{status}','"cancelled"'::jsonb),revision=revision+1,updated_at=now() WHERE workflow_id=$4 AND document->>'status' IN ('running','paused') AND $5='removed' AND EXISTS(SELECT 1 FROM changed)), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id) SELECT $7::uuid,$1,'workflow.'||$5,id FROM changed) SELECT * FROM changed`,[actor,'workflow.manage','registry',w.id,b.status,b.revision,randomUUID()]);
 if(!rows.length)throw fail('Authority or workflow changed. Refresh before retrying.',409);return send(200,{...rows[0],sourceEffect:'Source schedules and source permissions are unchanged.'});}
 if(route==='runs/start'){
 if(w.control!=='hub')throw fail('Use the source website to trigger this workflow.',409);if(!uuid(b.operationId))throw fail('A stable operation ID is required.');
 const runId=randomUUID(),run={status:'running',name:w.name,kind:w.kind,definitionRevision:w.revision,steps:w.steps.map(s=>({...s,status:'pending'}))};
 const rows=await sql.query(`WITH ${authorityCte}, eligible AS (SELECT id FROM workflow_definitions WHERE id=$4 AND status='active' AND revision=$8 FOR SHARE), inserted AS (INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document) SELECT $5::uuid,$4,$1,$6::uuid,$7::jsonb FROM authority,eligible ON CONFLICT(actor,operation_id) DO NOTHING RETURNING id,document,revision), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id,run_id) SELECT $9::uuid,$1,'run.started',$4,id FROM inserted) SELECT * FROM inserted`,[actor,'workflow.execute',w.id,w.id,runId,b.operationId,JSON.stringify(run),w.revision,randomUUID()]);
 if(!rows.length){const [old]=await sql`SELECT id,workflow_id FROM workflow_runs WHERE actor=${actor} AND operation_id=${b.operationId}`;if(old&&old.workflow_id===w.id&&allowed(await currentPolicy(sql),actor,'workflow.execute',w.id))return send(200,{id:old.id,replayed:true});throw fail('Authority or workflow changed; refresh before starting.',409);}
 if(w.kind==='automated'){
 let result;try{const r=await fetch('https://roles.bittrees.org/api/health',{signal:AbortSignal.timeout(10000),redirect:'error'});const data=await r.json();if(!r.ok||data.ok!==true)throw Error();result={...run,status:'completed',steps:run.steps.map(s=>({...s,status:'completed',note:'Roles health endpoint returned an available service.',completedAt:new Date().toISOString()}))};}catch{result={...run,status:'failed',steps:run.steps.map(s=>({...s,status:'failed',note:'Roles did not confirm availability. Retry with a new run.'}))};}
 // Commit the receipt only under current authority and active workflow state.
 const saved=await sql.query(`WITH ${authorityCte}, eligible AS (SELECT id FROM workflow_definitions WHERE id=$3 AND status='active' FOR SHARE), changed AS (UPDATE workflow_runs SET document=$5::jsonb,revision=revision+1,updated_at=now() WHERE id=$4::uuid AND document->>'status'='running' AND EXISTS(SELECT 1 FROM authority) AND EXISTS(SELECT 1 FROM eligible) RETURNING id), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id,run_id) SELECT $6::uuid,$1,'run.finished',$3,id FROM changed) SELECT * FROM changed`,[actor,'workflow.execute',w.id,runId,JSON.stringify(result),randomUUID()]);
 if(!saved.length)return send(200,{id:runId,status:'running',notice:'Receipt not committed because authority or workflow state changed. Review this run.'});
 }return send(200,{id:runId});}
 if(route==='runs/update'){
 if(!uuid(b.runId)||!Number.isInteger(b.revision))throw fail('Choose a run and its current revision.');const [row]=await sql`SELECT document,revision FROM workflow_runs WHERE id=${b.runId}::uuid AND workflow_id=${w.id}`;if(!row)throw fail('Run not found.',404);if(row.revision!==b.revision)throw fail('Run changed; refresh before retrying.',409);
 let run=row.document;
 if(b.action==='complete')run=advance(run,b.stepIndex,b.note);
 else if(b.action==='pause'&&run.status==='running')run={...run,status:'paused'};
 else if(b.action==='resume'&&run.status==='paused')run={...run,status:'running'};
 else if(b.action==='cancel'&&['running','paused'].includes(run.status))run={...run,status:'cancelled'};
 else throw fail('This action is not available for this run.',409);
 if(w.kind==='automated'&&b.action!=='cancel')throw fail('Automated runs use their service receipt; only cancellation is available.',409);
 const rows=await sql.query(`WITH ${authorityCte}, eligible AS (SELECT id FROM workflow_definitions WHERE id=$3 AND status='active' FOR SHARE), changed AS (UPDATE workflow_runs SET document=$6::jsonb,revision=revision+1,updated_at=now() WHERE id=$4::uuid AND revision=$5 AND workflow_id=$3 AND EXISTS(SELECT 1 FROM authority) AND ($8='cancel' OR EXISTS(SELECT 1 FROM eligible)) RETURNING id), logged AS (INSERT INTO workflow_events(id,actor,action,workflow_id,run_id) SELECT $7::uuid,$1,'run.'||$8,$3,id FROM changed) SELECT * FROM changed`,[actor,'workflow.execute',w.id,b.runId,b.revision,JSON.stringify(run),randomUUID(),b.action]);if(!rows.length)throw fail('Authority, workflow or run changed. Refresh before retrying.',409);return send(200,{id:b.runId});}
 throw fail('Not found.',404);
 }catch(e){return send(e.status|| (e.name==='ZodError'?400:503),{error:e.status?e.message:e.name==='ZodError'?'Check the workflow fields and step execution types.':'The workflow service is temporarily unavailable.'});}
}
