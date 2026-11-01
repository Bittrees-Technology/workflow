import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
import {randomUUID,generateKeyPairSync,sign,createHash} from 'node:crypto';
import {grantDevice,startDeviceRun,deviceCall} from '../lib/device-worker.mjs';
import {canonical,decisionMessage} from '../lib/device-roles-proof.mjs';

test('device writes reject deadlines that pass after transaction time was fixed',async t=>{
 const db=new PGlite(),keys=generateKeyPairSync('ed25519');
 const owner='0x'+'a'.repeat(40),principal='agent:'+randomUUID(),id=randomUUID(),workflowId='expiry-fixture',token='x'.repeat(40);
 const w={id:workflowId,revision:1,name:'Expiry fixture',adapter:'local-ai',steps:[{title:'Fixture',description:'Synthetic only',mode:'automated'}]};
 let intercept;
 const sql=(ss,...args)=>sql.query(ss.reduce((s,x,i)=>s+(i?'$'+i:'')+x,''),args);
 sql.query=async(q,args=[])=>{
  if(intercept&&q.includes('proof AS (INSERT INTO workflow_device_proofs')){const fn=intercept;intercept=null;await fn();}
  return (await db.query(q,args)).rows;
 };
 const args=()=>({connectionId:id,workflowId,operationId:randomUUID()});
 const envelope=(operation,a,expiresAt=Date.now()+5000)=>{
  const now=Date.now(),request={version:1,source:'mcp.bittrees.org',audience:'https://roles.bittrees.org/api/authority/mcp-decision',requestId:randomUUID(),principal,credentialId:'c'.repeat(64),delegationId:randomUUID(),tenant:'fixture',workspace:'fixture',project:'workflow',resource:'workflow:'+workflowId,action:'workflow:'+operation,operationId:a.operationId,stage:'execute',parametersDigest:createHash('sha256').update(canonical({tool:'workflow_'+operation,arguments:a})).digest('hex'),issuedAt:now};
  const decision={version:1,issuer:'https://roles.bittrees.org',audience:'https://mcp.bittrees.org',request,allowed:true,requiresSourceAuthorization:true,checkedAt:now,expiresAt};
  return {operation,arguments:a,decision:{decision,signature:sign(null,Buffer.from(decisionMessage(decision)),keys.privateKey).toString('base64')}};
 };
 const call=body=>deviceCall(sql,{authorization:'Bearer '+token},body,{token,decisionKey:keys.publicKey.export({format:'pem',type:'spki'}),refreshAuthority:async()=>{}});
 const snapshot=async()=>({jobs:(await db.query('SELECT * FROM workflow_device_jobs ORDER BY id')).rows,runs:(await db.query('SELECT * FROM workflow_runs ORDER BY id')).rows});
 try{
  await db.exec('CREATE TABLE roles_identity_links(identity text PRIMARY KEY,profile_id uuid NOT NULL);CREATE TABLE roles_authority_head(singleton boolean PRIMARY KEY,revision integer,digest text);CREATE TABLE roles_authority_policies(digest text PRIMARY KEY,document jsonb)');
  await db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  await db.exec(readFileSync(new URL('../sql/partnership-contract.sql',import.meta.url),'utf8'));
  for(const operation of ['claim','renew','complete'])for(const boundary of ['proof','grant','policy','connection',...(operation==='claim'?[]:['lease']),'tenant','workspace'])await t.test(operation+' rejects invalid '+boundary,async()=>{
   await db.exec('TRUNCATE workflow_events,workflow_device_proofs,workflow_device_jobs,workflow_devices,workflow_runs,workflow_definitions,roles_authority_head,roles_authority_policies');
   const future=new Date(Date.now()+60000).toISOString();
   const policy={expiresAt:future,scopes:[{id:'workflow',mode:'roles-authoritative'}],roles:[{id:'operator',scope:'workflow',authentication:'wallet',actions:['workflow.execute']},{id:'viewer',scope:'workflow',authentication:'wallet',actions:['workflow.view']}],grants:[{role:'operator',principal:owner,resources:[workflowId],expiresAt:future},{role:'viewer',principal:owner,resources:[workflowId],expiresAt:future}],suspensions:[]};
   await db.query('INSERT INTO roles_authority_policies VALUES($1,$2)',['fixture',policy]);
   await db.exec("INSERT INTO roles_authority_head VALUES(true,1,'fixture')");
   await sql`INSERT INTO workflow_definitions(id,document) VALUES(${workflowId},${JSON.stringify(w)}::jsonb)`;
   await grantDevice(sql,owner,{id,principal,workflowId,tenant:'fixture',workspace:'fixture',label:'Synthetic',expiresAt:null,confirmed:true});
   await startDeviceRun(sql,owner,w,{operationId:randomUUID(),connectionId:id});
   let a=args();
   if(operation!=='claim'){
    const first=await call(envelope('claim',args()));
    a={...a,jobId:first.job.id,leaseId:first.job.leaseId,...(operation==='complete'?{evidence:{model:'fixture',modelDigest:'fixture',inputHash:first.job.inputHash,output:'Synthetic only'}}:{})};
   }
   const deadline=Date.now()+350,iso=new Date(deadline).toISOString();
   if(boundary==='grant'||boundary==='policy'){
    if(boundary==='grant')policy.grants[0].expiresAt=iso;else policy.expiresAt=iso;
    await db.query('UPDATE roles_authority_policies SET document=$1::jsonb',[JSON.stringify(policy)]);
   }
   if(boundary==='connection')await db.query('UPDATE workflow_devices SET expires_at=$1::timestamptz',[iso]);
   if(boundary==='lease')await db.query('UPDATE workflow_device_jobs SET lease_until=$1::timestamptz',[iso]);
   const before=await snapshot(),body=envelope(operation,a,boundary==='proof'?deadline:Date.now()+5000);
   intercept=async()=>{
    // PGlite has one session. Freeze transaction time before the deadline, then
    // let wall time pass, reproducing the clock condition of a database lock wait.
    await db.exec('BEGIN');
    if(boundary==='tenant'||boundary==='workspace'){
     await db.exec("UPDATE workflow_devices SET "+boundary+"='changed'");
     return;
    }
    const {rows:[clock]}=await db.query('SELECT extract(epoch FROM now())*1000 AS ms');
    assert(Number(clock.ms)<deadline,'fixture must begin before expiry');
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,deadline-Date.now())+40));
   };
   try{await assert.rejects(call(body),error=>[403,409].includes(error.status));await db.exec('COMMIT');}
   catch(error){await db.exec('ROLLBACK');throw error;}
   assert.deepEqual(await snapshot(),before,'expired authority must not change jobs or runs');
  });
 }finally{await db.close();}
});
