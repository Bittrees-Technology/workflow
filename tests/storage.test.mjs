import test from 'node:test';import assert from 'node:assert/strict';import {PGlite} from '@electric-sql/pglite';import {readFileSync} from 'node:fs';import {authorityCte} from '../lib/storage.mjs';import {canManageProject,canViewProject,canExecute} from '../lib/access.mjs';
import {accessSnapshot} from '../lib/workflow-authority.mjs';
const actor='0x'+'a'.repeat(40);const db=new PGlite();
await db.exec(`CREATE TABLE roles_identity_links(identity text PRIMARY KEY,profile_id uuid NOT NULL);CREATE TABLE roles_authority_head(singleton boolean PRIMARY KEY,revision integer,digest text);CREATE TABLE roles_authority_policies(digest text PRIMARY KEY,document jsonb);`);await db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));await db.exec(readFileSync(new URL('../sql/partnership-contract.sql',import.meta.url),'utf8'));
const p={expiresAt:new Date(Date.now()+600000).toISOString(),scopes:[{id:'workflow',mode:'roles-authoritative'}],roles:[{id:'admin',scope:'workflow',authentication:'wallet',actions:['workflow.manage']}],grants:[{role:'admin',principal:actor,resources:['registry'],expiresAt:new Date(Date.now()+500000).toISOString()}],suspensions:[]};
await db.query('INSERT INTO roles_authority_policies VALUES($1,$2)', ['policy1',p]);await db.exec("INSERT INTO roles_authority_head VALUES(true,1,'policy1')");
const guarded=(who=actor,action='workflow.manage',resource='registry')=>db.query(`WITH ${authorityCte} SELECT * FROM authority`,[who,action,resource]);
const sql=async(parts,...values)=>{let q=parts[0];values.forEach((v,i)=>q+='$'+(i+1)+parts[i+1]);return(await db.query(q,values)).rows;};
test('a still-valid projection from a different Roles head cannot authorize reads or execution',async()=>{
 await db.exec(`CREATE OR REPLACE FUNCTION roles_workflow_policy() RETURNS TABLE(digest text,document jsonb)
  LANGUAGE sql AS $$ SELECT 'previous',p.document FROM roles_authority_policies p $$`);
 try{
  await assert.rejects(accessSnapshot(sql,actor),{status:503,message:'Roles authority unavailable.'});
  assert.equal((await guarded(actor,'workflow.execute','specific-workflow')).rows.length,0);
 }finally{await db.exec(readFileSync(new URL('../sql/partnership-contract.sql',import.meta.url),'utf8'));}
});
test('SQL write guard agrees with current authority and covers all actions',async()=>{assert.equal((await guarded()).rows.length,1);assert.equal((await guarded(actor,'workflow.execute','specific-workflow')).rows.length,1);assert.equal((await guarded('0x'+'b'.repeat(40))).rows.length,0);});
test('SQL write guard denies removed scopes, expired grants, suspended principals, and expired policies',async()=>{for(const change of [c=>c.scopes=[],c=>c.grants[0].expiresAt='2020-01-01T00:00:00Z',c=>c.suspensions=[{principal:actor,scope:'workflow'}],c=>c.expiresAt='2020-01-01T00:00:00Z']){const c=structuredClone(p);change(c);await db.query('UPDATE roles_authority_policies SET document=$1',[c]);assert.equal((await guarded()).rows.length,0);}await db.query('UPDATE roles_authority_policies SET document=$1',[p]);});
test('workflow state writes use authority plus expected revision and preserve history',async()=>{await db.exec(`INSERT INTO workflow_definitions(id,document) VALUES('check','{}');`);const update=(who,revision)=>db.query(`WITH ${authorityCte}, changed AS (UPDATE workflow_definitions SET status='paused',revision=revision+1 WHERE id=$4 AND revision=$5 AND EXISTS(SELECT 1 FROM authority) RETURNING id,revision) SELECT * FROM changed`,[who,'workflow.manage','registry','check',revision]);assert.equal((await update('0x'+'b'.repeat(40),1)).rows.length,0);assert.equal((await update(actor,1)).rows[0].revision,2);assert.equal((await update(actor,1)).rows.length,0);});
test('council grants agree across read and write guards and revoke without changing the signed policy',async()=>{
 const root={...structuredClone(p),scopes:[...p.scopes,{id:'partnership',mode:'roles-authoritative'}],grants:[],roles:[{id:'bittrees.partner',scope:'workflow',authentication:'verified-identity',actions:['workflow.ecosystem.read','workflow.roles.read']},{id:'workflow.project.crm.administrator',scope:'workflow',authentication:'verified-identity',actions:['workflow.project.read','workflow.project.manage','workflow.roles.read']}],partnership:{id:'11111111-1111-4111-8111-111111111111',version:1,rule:'strict-majority',projects:['crm'],initialPartners:[]}},partner='0x'+'b'.repeat(40),projectAdmin='0x'+'c'.repeat(40);root.partnership.initialPartners=[partner];await db.query("INSERT INTO roles_bgov_balances VALUES($1,420,100,$2,now(),now()+interval '30 seconds')",[partner,'0x'+'1'.repeat(64)]);
 await db.query('UPDATE roles_authority_policies SET document=$1',[root]);
 assert.equal((await guarded(partner,'workflow.manage','registry')).rows.length,0);
 let snapshot=await accessSnapshot(sql,partner);
 assert.equal(canViewProject(snapshot.policy,partner,'crm'),true);assert.equal(canManageProject(snapshot.policy,partner,'crm'),false);
 const ledger={members:[{principal:partner,role:'bittrees.partner',status:'active',project:null,expiresAt:null},{principal:projectAdmin,role:'workflow.project.crm.administrator',status:'active',project:'crm',expiresAt:null}]};
 await db.query('INSERT INTO roles_partnership_councils(configuration_id,configuration,document) VALUES($1,$2,$3)',[root.partnership.id,root.partnership,ledger]);
 assert.equal((await guarded(projectAdmin,'workflow.manage','project:crm')).rows.length,1);assert.equal((await guarded(projectAdmin,'workflow.manage','project:gov')).rows.length,0);assert.equal((await guarded(projectAdmin,'workflow.manage','registry')).rows.length,0);
 ledger.members[1].status='revoked';await db.query('UPDATE roles_partnership_councils SET document=$1,revision=revision+1',[ledger]);assert.equal((await guarded(projectAdmin,'workflow.manage','project:crm')).rows.length,0);
 assert.deepEqual((await db.query('SELECT document FROM roles_authority_policies')).rows[0].document,root);
});
test('explicit membership preserves assigned authority and blocks council-derived permissions in reads and writes',async()=>{
 const partner='0x'+'d'.repeat(40),projectAdmin='0x'+'e'.repeat(40),controller='0x'+'f'.repeat(40);
 const root={...structuredClone(p),scopes:[...p.scopes,{id:'partnership',mode:'roles-authoritative'}],grants:[{...p.grants[0],id:'approved-admin',principal:controller}],roles:[...p.roles,{id:'bittrees.partner',scope:'workflow',authentication:'verified-identity',actions:['workflow.ecosystem.read','workflow.roles.read']},...['crm','research'].map(project=>({id:'workflow.project.'+project+'.administrator',scope:'workflow',authentication:'verified-identity',actions:['workflow.project.read','workflow.project.manage','workflow.roles.read']}))],partnership:{id:'22222222-2222-4222-8222-222222222222',version:1,rule:'strict-majority',projects:['crm','research'],initialPartners:[]}};
 root.partnership.initialPartners=[partner];
 await db.query("INSERT INTO roles_bgov_balances VALUES($1,420,100,$2,now(),now()+interval '30 seconds')",[partner,'0x'+'2'.repeat(64)]);
 const ledger={members:[{principal:partner,role:'bittrees.partner',status:'active',project:null,expiresAt:null},{principal:projectAdmin,role:'workflow.project.crm.administrator',status:'active',project:'crm',expiresAt:null}]};
 await db.query('INSERT INTO roles_partnership_councils(configuration_id,configuration,document) VALUES($1,$2,$3)',[root.partnership.id,root.partnership,ledger]);
 const save=()=>db.query('UPDATE roles_authority_policies SET document=$1',[root]);const projected=async()=>(await db.query('SELECT document FROM roles_workflow_policy()')).rows[0].document;
 await save();assert.equal(canManageProject(await projected(),projectAdmin,'crm'),true);assert.equal((await guarded(projectAdmin,'workflow.manage','project:crm')).rows.length,1);
 root.workflowMembershipMode='explicit-grants';root.grants.push({id:'assigned-research-admin',principal:actor,role:'workflow.project.research.administrator',resources:['project:research'],expiresAt:root.expiresAt});
 await save();let effective=await projected();assert.equal(canViewProject(effective,partner,'crm'),false);assert.equal(canManageProject(effective,projectAdmin,'crm'),false);assert.equal((await guarded(projectAdmin,'workflow.manage','project:crm')).rows.length,0);
 assert.equal(canManageProject(effective,actor,'research'),true);assert.equal((await guarded(actor,'workflow.manage','project:research')).rows.length,1);assert.equal((await guarded(actor,'workflow.manage','project:crm')).rows.length,0);assert.equal((await guarded(controller)).rows.length,1);
 assert.equal(canExecute(effective,controller,{id:'source:crm:private',site:'crm',sourceSync:{project:'crm'}}),false);
 // A stale or injected projection ID cannot bypass the explicit-membership rule.
 root.grants.push({id:'council.injected',principal:projectAdmin,role:'workflow.project.crm.administrator',resources:['project:crm'],expiresAt:root.expiresAt});await save();effective=await projected();assert.equal(effective.grants.some(g=>g.id?.startsWith('council.')),false);assert.equal(canManageProject(effective,projectAdmin,'crm'),false);assert.equal((await guarded(projectAdmin,'workflow.manage','project:crm')).rows.length,0);
 // The write guard also denies stale projections independently of the function.
 await db.exec(`CREATE OR REPLACE FUNCTION roles_workflow_policy() RETURNS TABLE(digest text,document jsonb) LANGUAGE sql AS $$ SELECT h.digest,p.document FROM roles_authority_head h JOIN roles_authority_policies p ON p.digest=h.digest WHERE h.singleton=true $$`);
 assert.equal((await guarded(projectAdmin,'workflow.manage','project:crm')).rows.length,0);
 await db.exec(readFileSync(new URL('../sql/partnership-contract.sql',import.meta.url),'utf8'));
 assert.deepEqual((await db.query('SELECT document FROM roles_authority_policies')).rows[0].document,root);assert.deepEqual((await db.query('SELECT document FROM roles_partnership_councils WHERE configuration_id=$1',[root.partnership.id])).rows[0].document,ledger);
});
test('explicit mode denies inherited grants in SQL writes while preserving explicit scoped access',async()=>{
 const isolated={...structuredClone(p),workflowMembershipMode:'explicit-grants',grants:[{...p.grants[0],id:'council.legacy'}]};
 await db.query('UPDATE roles_authority_policies SET document=$1',[isolated]);assert.equal((await guarded()).rows.length,0);
 isolated.grants[0].id='explicit-controller-approved';await db.query('UPDATE roles_authority_policies SET document=$1',[isolated]);assert.equal((await guarded()).rows.length,1);
 isolated.grants=[];await db.query('UPDATE roles_authority_policies SET document=$1',[isolated]);assert.equal((await guarded()).rows.length,0);
});
test('authority deadline uses the longest matching grant capped by policy expiry',async()=>{
 const original=(await db.query('SELECT document FROM roles_authority_policies')).rows[0].document;
 const at=Date.now(),iso=ms=>new Date(at+ms).toISOString();
 const policy={...structuredClone(p),expiresAt:iso(600000),roles:[{id:'operator',scope:'workflow',authentication:'wallet',actions:['workflow.execute']},{id:'viewer',scope:'workflow',authentication:'wallet',actions:['workflow.view']}],grants:[
  {role:'operator',principal:actor,resources:['specific'],expiresAt:iso(60000)},
  {role:'operator',principal:actor,resources:['specific'],expiresAt:iso(120000)},
  {role:'viewer',principal:actor,resources:['specific'],expiresAt:iso(500000)},
  {role:'operator',principal:actor,resources:['other'],expiresAt:iso(500000)},
  {role:'operator',principal:'0x'+'b'.repeat(40),resources:['specific'],expiresAt:iso(500000)}
 ]};
 try{
  await db.query('UPDATE roles_authority_policies SET document=$1',[policy]);
  assert.equal(new Date((await guarded(actor,'workflow.execute','specific')).rows[0].expires_at).getTime(),at+120000);
  policy.expiresAt=iso(90000);await db.query('UPDATE roles_authority_policies SET document=$1',[policy]);
  assert.equal(new Date((await guarded(actor,'workflow.execute','specific')).rows[0].expires_at).getTime(),at+90000);
 }finally{await db.query('UPDATE roles_authority_policies SET document=$1',[original]);}
});
test.after(async()=>db.close());
