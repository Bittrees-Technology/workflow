import test from 'node:test';
import assert from 'node:assert/strict';
import {PGlite} from '@electric-sql/pglite';
import {refreshIdentityBGOV,bgovEligible} from '../lib/bgov.mjs';
const wallet='0x'+'a'.repeat(40),env={ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY:'synthetic-native-service-key',ROLES_ECOSYSTEM_DECISION_PUBLIC_KEY:'synthetic-pin'};
async function fixture(){
 const db=new PGlite();
 await db.exec(`CREATE TABLE roles_identity_links(identity text,profile_id uuid);CREATE TABLE roles_authority_head(digest text);CREATE TABLE roles_authority_policies(digest text,document jsonb);CREATE TABLE roles_partnership_councils(document jsonb);CREATE TABLE roles_bgov_balances(principal text PRIMARY KEY,balance numeric,checked_at timestamptz,valid_until timestamptz);`);
 await db.query('INSERT INTO roles_authority_policies VALUES($1,$2)',['synthetic',{grants:[{principal:wallet,role:'bittrees.partner'}],partnership:{initialPartners:[]}}]);
 await db.exec("INSERT INTO roles_authority_head VALUES('synthetic')");
 const sql=async(parts,...values)=>{let text=parts[0];values.forEach((v,i)=>text+='$'+(i+1)+parts[i+1]);return (await db.query(text,values)).rows;};
 let localReads=0,authorityCalls=0;
 const read=async()=>{localReads++;throw Error('Local RPC must not run');};
 const authority=async(project,principals,options)=>{authorityCalls++;assert.equal(project,'workflow');assert.deepEqual(principals,[wallet]);if(options)assert.equal(options.env,env);await db.query("INSERT INTO roles_bgov_balances VALUES($1,420,now(),now()+interval '30 seconds') ON CONFLICT(principal) DO UPDATE SET checked_at=excluded.checked_at,valid_until=excluded.valid_until",[wallet]);return {enrolled:true,authoritative:true};};
 return {db,sql,read,authority,counts:()=>({localReads,authorityCalls})};
}
test('physical Roles storage uses its signed source refresh and fresh evidence, never a second local RPC reader',async()=>{
 const f=await fixture();try{
  const result=await refreshIdentityBGOV(f.sql,wallet,{env,authority:f.authority,read:f.read});
  assert(bgovEligible('bittrees.partner',wallet,result));assert.deepEqual(f.counts(),{localReads:0,authorityCalls:1});
 }finally{await f.db.close();}
});
test('denial, missing enrollment and unavailable tiers remain held even beside a fresh balance; no local fallback',async()=>{
 const f=await fixture();try{
  await f.authority('workflow',[wallet]);
  for(const decision of [{enrolled:false,authoritative:true},{enrolled:true,authoritative:false},{enrolled:true,authoritative:true,unavailableTiers:['tier.partner']}]){
   await assert.rejects(refreshIdentityBGOV(f.sql,wallet,{env,authority:async()=>decision,read:f.read}),/could not be verified/);
  }
  await assert.rejects(refreshIdentityBGOV(f.sql,wallet,{env,authority:async()=>{throw Error('Roles unavailable');},read:f.read}),/Roles unavailable/);
  assert.equal(f.counts().localReads,0);
 }finally{await f.db.close();}
});
test('a positive Roles response cannot revive old or extended cache evidence',async()=>{
 const f=await fixture();try{
  const authority=async()=>({enrolled:true,authoritative:true});
  for(const times of ["now()-interval '1 hour',now()+interval '30 seconds'","now(),now()+interval '1 hour'","now()+interval '10 seconds',now()+interval '30 seconds'","now()-interval '31 seconds',now()+interval '6 seconds'"]){
   await f.db.query('DELETE FROM roles_bgov_balances');await f.db.query(`INSERT INTO roles_bgov_balances VALUES($1,420,${times})`,[wallet]);
   await assert.rejects(refreshIdentityBGOV(f.sql,wallet,{env,authority,read:f.read}),/could not be verified/);
  }
  assert.equal(f.counts().localReads,0);
 }finally{await f.db.close();}
});
