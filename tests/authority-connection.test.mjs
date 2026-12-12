import test from 'node:test';
import assert from 'node:assert/strict';
import {accessSnapshot} from '../lib/workflow-authority.mjs';

test('separate authority connection refreshes holdings while workflow reads its transaction-visible policy',async()=>{
 const calls=[];
 const policy={expiresAt:new Date(Date.now()+60000).toISOString(),scopes:[],grants:[]};
 const authoritySql=async(strings)=>{calls.push(['authority',strings.join('?')]);return [];};
 const sql=async(strings)=>{calls.push(['workflow',strings.join('?')]);return [{policy,profile_id:null,identities:[]}];};
 const result=await accessSnapshot(sql,'unregistered@example.invalid',{authoritySql});
 assert.equal(result.policy,policy);
 assert.deepEqual(calls.map(c=>c[0]),['authority','workflow']);
 assert.match(calls[0][1],/roles_identity_links/);
 assert.match(calls[1][1],/roles_workflow_policy/);
});

test('separate authority failure remains fail-closed without a current grant',async()=>{
 const authoritySql=async()=>{throw Error('authority unavailable');};
 const sql=async()=>[{policy:null,profile_id:null,identities:[]}];
 await assert.rejects(accessSnapshot(sql,'unregistered@example.invalid',{authoritySql}),/authority unavailable/);
});

test('failed authority refresh cannot fall back to a valid local administrator grant',async()=>{
 const wallet='0x'+'a'.repeat(40),expiresAt=new Date(Date.now()+60000).toISOString();
 const policy={expiresAt,scopes:[{id:'workflow',mode:'roles-authoritative'}],
  roles:[{id:'admin',scope:'workflow',authentication:'wallet',actions:['workflow.manage']}],
  grants:[{role:'admin',principal:wallet,resources:['registry'],expiresAt}]};
 let reads=0;
 const sql=async()=>{reads++;return [{policy,identities:[]}];};
 const authoritySql=async()=>{throw Object.assign(Error('private diagnostic'),{status:401});};
 await assert.rejects(accessSnapshot(sql,wallet,{authoritySql}),{status:503,message:'Roles authority unavailable.'});
 assert.equal(reads,0);
});
