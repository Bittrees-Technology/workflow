import test from 'node:test';
import assert from 'node:assert/strict';
import {accessSnapshot} from '../lib/access.mjs';

test('separate authority connection refreshes holdings while workflow reads its transaction-visible policy',async()=>{
 const calls=[];
 const authoritySql=async(strings)=>{calls.push(['authority',strings.join('?')]);return [];};
 const sql=async(strings)=>{calls.push(['workflow',strings.join('?')]);return [{policy:null,profile_id:null,identities:[]}];};
 const result=await accessSnapshot(sql,'unregistered@example.invalid',{authoritySql});
 assert.equal(result.policy,null);
 assert.deepEqual(calls.map(c=>c[0]),['authority','workflow']);
 assert.match(calls[0][1],/roles_identity_links/);
 assert.match(calls[1][1],/roles_workflow_policy/);
});

test('separate authority failure remains fail-closed without a current grant',async()=>{
 const authoritySql=async()=>{throw Error('authority unavailable');};
 const sql=async()=>[{policy:null,profile_id:null,identities:[]}];
 await assert.rejects(accessSnapshot(sql,'unregistered@example.invalid',{authoritySql}),/authority unavailable/);
});
