import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {createHandler} from '../api/index.mjs';
process.env.DATABASE_URL='postgres://isolated-test';process.env.APP_ORIGIN='https://workflow.bittrees.org';
const db=new PGlite();await db.exec(`CREATE TABLE roles_identity_links(identity text PRIMARY KEY,profile_id uuid NOT NULL);CREATE TABLE roles_authority_head(singleton boolean PRIMARY KEY,revision integer,digest text);CREATE TABLE roles_authority_policies(digest text PRIMARY KEY,document jsonb);`);await db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));await db.exec(readFileSync(new URL('../sql/partnership-contract.sql',import.meta.url),'utf8'));
const sql=async(parts,...values)=>{let q=parts[0];values.forEach((v,i)=>q+='$'+(i+1)+parts[i+1]);return(await db.query(q,values)).rows;};sql.query=async(q,v)=>(await db.query(q,v)).rows;
const admin='0x'+'a'.repeat(40),owner='owner@example.org',other='colleague@example.org',hash=v=>createHash('sha256').update(v).digest('hex'),scopeId='scope:'+'e'.repeat(64);
for(const who of [admin,owner,other])await db.query("INSERT INTO workflow_sessions(hash,identity,expires_at) VALUES($1,$2,now()+interval '1 hour')",[hash(who),who]);
const policy={expiresAt:new Date(Date.now()+600000).toISOString(),scopes:[{id:'workflow',mode:'roles-authoritative'}],roles:[{id:'admin',scope:'workflow',authentication:'wallet',actions:['workflow.manage']}],grants:[{role:'admin',principal:admin,resources:['registry'],expiresAt:new Date(Date.now()+500000).toISOString()}],suspensions:[]};await db.query('INSERT INTO roles_authority_policies VALUES($1,$2)',['test',policy]);await db.exec("INSERT INTO roles_authority_head VALUES(true,1,'test')");
let authorityCalls=0;
const handler=createHandler({connect:()=>sql,sources:async()=>({workflows:[],sources:[]}),readPersonalAuthority:async(identity,q)=>{authorityCalls++;const now=Date.now(),i={kind:identity.startsWith('0x')?'wallet':'email',value:identity};return {identity:i,request:{...q,identity:i},authoritative:true,allowed:true,checkedAt:now,expiresAt:now+4900,policyDigest:'f'.repeat(64),scopes:[{id:scopeId,project:q.project,roleId:'researcher',name:'Researcher',expiresAt:now+4900}],ownerOnly:true,grantsSourceAuthority:false,schedulesAllowed:false,executionAdapters:['human','roles-health']};}});
async function call(identity,route,body,extra={}){let status,data,headers={};const res={setHeader(k,v){headers[k]=v;},status(n){status=n;return this;},json(v){data=v;}};await handler({url:'/api/'+route,method:body===undefined?'GET':'POST',headers:{origin:process.env.APP_ORIGIN,cookie:identity?'__Host-workflow='+identity:'',...extra},body},res);return {status,data,headers};}
const workflow={name:'My scoped research',description:'A private owner-bound project research process.',site:'crm',roles:['Researcher'],kind:'human',control:'hub',steps:[{title:'Review sources',role:'Researcher',description:'Record source evidence.',mode:'human'}]};let id;
test('session and same-origin checks precede any scope proof or mutation',async()=>{
 const b={project:'crm',scopeId,operationId:randomUUID(),workflow};
 assert.equal((await call(null,'own/create',b)).status,401);assert.equal((await call(null,'own/workspace?project=crm')).status,401);
 assert.equal((await call(owner,'own/create',b,{origin:'https://other.example'})).status,403);assert.equal(authorityCalls,0);
 const r=await call(owner,'own/create',b);assert.equal(r.status,200);id=r.data.id;assert.equal(r.headers['X-Robots-Tag'],'noindex');
});
test('personal workflows and receipts never enter legacy catalogue or administrator controls',async()=>{
 for(const who of [owner,other,admin]){
  const c=await call(who,'catalogue');assert.equal(c.status,200);assert.deepEqual(c.data.workflows,[]);
  for(const route of ['runs/start','workflows/status']){const r=await call(who,route,{workflowId:id,operationId:randomUUID(),revision:1,status:'paused'});assert.equal(r.status,404);}
 }
 const own=await call(owner,'own/workspace?project=crm');assert.equal(own.status,200);assert.equal(own.data.workflows[0].id,id);
 for(const who of [other,admin]){const r=await call(who,'own/workspace?project=crm');assert.deepEqual(r.data.workflows,[]);assert.deepEqual(r.data.runs,[]);assert.equal((await call(who,'own/start',{workflowId:id,operationId:randomUUID()})).status,404);}
 const run=await call(owner,'own/start',{workflowId:id,operationId:randomUUID()});assert.equal(run.status,200);
 assert.equal((await call(owner,'own/workspace?project=crm')).data.runs[0].id,run.data.id);
 assert.equal((await call(admin,'runs')).status,403);
});
test.after(()=>db.close());
test('scope discovery returns only approved project names without workflow or run details',async()=>{
 const discovery='own/workspace?project=crm&scopesOnly=1';
 assert.equal((await call(null,discovery)).status,401);
 const r=await call(owner,discovery);
 assert.equal(r.status,200);assert.deepEqual(r.data.projects,['crm']);
 assert.ok(!r.data.workflows&&!r.data.runs&&!r.data.scopes);
});
