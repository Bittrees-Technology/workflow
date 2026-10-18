import test from 'node:test';import assert from 'node:assert/strict';import {PGlite} from '@electric-sql/pglite';import {readFileSync} from 'node:fs';import {randomUUID,generateKeyPairSync,sign,createHash} from 'node:crypto';
import {grantDevice,startDeviceRun,deviceCall} from '../lib/device-worker.mjs';
import {canonical,decisionMessage} from '../lib/device-roles-proof.mjs';
test('central device queue completes ordered steps exactly once, retains evidence and stops on revocation',async()=>{
 const db=new PGlite();try{
 await db.exec(`CREATE TABLE roles_identity_links(identity text PRIMARY KEY,profile_id uuid NOT NULL);CREATE TABLE roles_authority_head(singleton boolean PRIMARY KEY,revision integer,digest text);CREATE TABLE roles_authority_policies(digest text PRIMARY KEY,document jsonb);`);
 await db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));await db.exec(readFileSync(new URL('../sql/partnership-contract.sql',import.meta.url),'utf8'));
 const sql=(ss,...args)=>db.query(ss.reduce((s,x,i)=>s+(i?'$'+i:'')+x,''),args).then(r=>r.rows);sql.query=(q,args)=>db.query(q,args).then(r=>r.rows);
 const owner='0x'+'a'.repeat(40),principal='agent:'+randomUUID(),id=randomUUID(),token='x'.repeat(40),keys=generateKeyPairSync('ed25519'),decisionKey=keys.publicKey.export({format:'pem',type:'spki'});
 const policy={expiresAt:new Date(Date.now()+600000).toISOString(),scopes:[{id:'workflow',mode:'roles-authoritative'}],roles:[{id:'admin',scope:'workflow',authentication:'wallet',actions:['workflow.manage']}],grants:[{role:'admin',principal:owner,resources:['registry'],expiresAt:new Date(Date.now()+500000).toISOString()}],suspensions:[]};
 await db.query('INSERT INTO roles_authority_policies VALUES($1,$2)',['policy',policy]);await db.exec("INSERT INTO roles_authority_head VALUES(true,1,'policy')");
 const w={id:'local-test',revision:1,name:'Two step local workflow',adapter:'local-ai',steps:[{title:'Draft',description:'Write the word ready.',mode:'automated'},{title:'Follow up',description:'Write the word complete.',mode:'automated'}]};
 await sql`INSERT INTO workflow_definitions(id,document) VALUES(${w.id},${JSON.stringify(w)}::jsonb)`;
 await grantDevice(sql,owner,{id,principal,tenant:'t',workspace:'w',workflowId:w.id,label:'Test Mac',expiresAt:null,confirmed:true});
 const start={operationId:randomUUID(),connectionId:id},run=await startDeviceRun(sql,owner,w,start);
 assert.equal((await startDeviceRun(sql,owner,w,start)).id,run.id);
 const args=()=>({connectionId:id,workflowId:w.id,operationId:randomUUID()});
 const envelope=(operation,a)=>{
 const request={version:1,source:'mcp.bittrees.org',audience:'https://roles.bittrees.org/api/authority/mcp-decision',requestId:randomUUID(),principal,credentialId:'c'.repeat(64),delegationId:randomUUID(),tenant:'t',workspace:'w',project:'workflow',resource:'workflow:'+w.id,action:'workflow:'+operation,operationId:a.operationId,stage:'execute',parametersDigest:createHash('sha256').update(canonical({tool:'workflow_'+operation,arguments:a})).digest('hex'),issuedAt:Date.now()};
 const decision={version:1,issuer:'https://roles.bittrees.org',audience:'https://mcp.bittrees.org',request,allowed:true,requiresSourceAuthorization:true,checkedAt:Date.now(),expiresAt:Date.now()+5000};
 return {operation,arguments:a,decision:{decision,signature:sign(null,Buffer.from(decisionMessage(decision)),keys.privateKey).toString('base64')}};
 };
 const call=(op,a)=>deviceCall(sql,{authorization:'Bearer '+token},envelope(op,a),{token,decisionKey,refreshAuthority:async()=>{}});
 const ca=args(),first=await call('claim',ca);assert.equal(first.job.stepIndex,0);
 assert.equal((await call('claim',ca)).job.leaseId,first.job.leaseId);
 assert.equal((await call('claim',args())).job,null);
 const evidence={model:'fixture',modelDigest:'fixture-digest',inputHash:first.job.inputHash,output:'ready'};
 const done={...args(),jobId:first.job.id,leaseId:first.job.leaseId,evidence};
 assert.equal((await call('complete',done)).followUpQueued,true);
 assert.equal((await call('complete',{...done,operationId:randomUUID()})).replayed,true);
 await assert.rejects(call('complete',{...done,operationId:randomUUID(),evidence:{...evidence,output:'changed'}}));
 const second=await call('claim',args());assert.equal(second.job.stepIndex,1);
 await sql`UPDATE workflow_devices SET revoked_at=now() WHERE id=${id}::uuid`;
 await assert.rejects(call('complete',{...args(),jobId:second.job.id,leaseId:second.job.leaseId,evidence:{...evidence,inputHash:second.job.inputHash,output:'complete'}}));
 const [r]=await sql`SELECT document FROM workflow_runs WHERE id=${run.id}::uuid`;assert.equal(r.document.status,'running');
 const [count]=await sql`SELECT count(*)::int AS n FROM workflow_device_jobs`;assert.equal(count.n,2);
 }finally{await db.close();}
});
