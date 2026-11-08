import {ecosystemAccess} from '../adapters/ecosystem-client.mjs';
import {createPublicClient,http,toHex,parseAbi} from 'viem';import {mainnet} from 'viem/chains';
export const BGOV='0x6573248d7a8e18807cbbc6d574c9c21c044c84d1';
export const IMPLEMENTATION='0xb715b1824fd05044f773a9f72e44d3ca0c123461';
export const THRESHOLDS={'bittrees.partner':420,'bittrees.junior-partner':210,'bittrees.associate':69};
export const MAX_AGE_MS=30000;
const implementationSlot='0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
// Verified BGOV implementation, Solidity 0.8.17 storage layout: _tokenIds at 201.
// Its only mint path issues sequential IDs 1.._tokenIds, with one unit per ID.
const counterSlot=toHex(201n,{size:32}),abi=parseAbi(['function balanceOfBatch(address[] accounts,uint256[] ids) view returns (uint256[])']);
const fail=message=>Object.assign(Error(message),{status:503});
export function bgovEligible(role,principal,observations,now=Date.now()){
 const min=THRESHOLDS[role];if(!min)return true;const o=observations?.[principal];
 try{return !!o&&Number.isFinite(Date.parse(o.validUntil))&&Date.parse(o.validUntil)>now&&BigInt(o.balance)>=BigInt(min);}catch{return false;}
}
export async function readBGOV(wallets,{client,now=Date.now()}={}){
 if(!wallets.length)return {};if(!client){if(!process.env.BGOV_RPC_URL)throw fail('BGOV verification is unavailable. Partner permissions stay paused.');client=createPublicClient({chain:mainnet,transport:http(process.env.BGOV_RPC_URL,{timeout:12000,retryCount:0})});}
 if(await client.getChainId()!==1)throw fail('BGOV verification requires Ethereum mainnet.');
 const block=await client.getBlock({blockTag:'latest'});if(Math.abs(now-Number(block.timestamp)*1000)>60000)throw fail('BGOV chain data is stale.');
 const [implementation,counter]=await Promise.all([client.getStorageAt({address:BGOV,slot:implementationSlot,blockNumber:block.number}),client.getStorageAt({address:BGOV,slot:counterSlot,blockNumber:block.number})]);
 if(!implementation||'0x'+implementation.slice(-40).toLowerCase()!==IMPLEMENTATION)throw fail('BGOV implementation changed. Eligibility verification requires review.');
 if(!counter)throw fail('BGOV certificate count unavailable.');const count=BigInt(counter);if(count<0n||count>20000n)throw fail('BGOV certificate supply requires verifier review.');
 const totals=Object.fromEntries(wallets.map(w=>[w,0n])),jobs=[];
 for(const wallet of wallets)for(let start=1n;start<=count;start+=256n){const ids=Array.from({length:Number(count-start+1n<256n?count-start+1n:256n)},(_,i)=>start+BigInt(i));jobs.push({wallet,ids});}
 let cursor=0;await Promise.all(Array.from({length:Math.min(8,jobs.length)},async()=>{while(cursor<jobs.length){const {wallet,ids}=jobs[cursor++];const values=await client.readContract({address:BGOV,abi,functionName:'balanceOfBatch',args:[ids.map(()=>wallet),ids],blockNumber:block.number});if(!Array.isArray(values)||values.length!==ids.length||values.some(v=>typeof v!=='bigint'||v<0n))throw fail('Invalid BGOV balance response.');totals[wallet]+=values.reduce((a,b)=>a+b,0n);}}));
 const canonical=await client.getBlock({blockNumber:block.number});if(canonical.hash!==block.hash)throw fail('BGOV chain changed during verification. Retry.');
 const checkedAt=new Date(now).toISOString(),validUntil=new Date(now+MAX_AGE_MS).toISOString();return Object.fromEntries(wallets.map(w=>[w,{balance:totals[w].toString(),blockNumber:block.number.toString(),blockHash:block.hash,checkedAt,validUntil}]));
}
export async function refreshBGOV(sql,principals,{force=false,read=readBGOV}={}){
 const wallets=[...new Set(principals.filter(w=>typeof w==='string'&&/^0x[a-f0-9]{40}$/.test(w)))];if(!wallets.length)return {};
 const cached=await sql`SELECT principal,balance::text,block_number::text,block_hash,checked_at,valid_until FROM roles_bgov_balances WHERE principal=ANY(${wallets}::text[]) AND valid_until>now()+interval '5 seconds'`;
 const missing=force?wallets:wallets.filter(w=>!cached.some(r=>r.principal===w));
 let fresh;if(missing.length){try{fresh=await read(missing);}catch{await sql`UPDATE roles_bgov_balances SET valid_until=now() WHERE principal=ANY(${missing}::text[])`;throw fail('BGOV holdings could not be verified. Role permissions stay paused; retry shortly.');}
 for(const wallet of missing){const o=fresh[wallet];if(!o||!/^\d+$/.test(o.balance)||!/^\d+$/.test(o.blockNumber)||!/^0x[a-f0-9]{64}$/i.test(o.blockHash)||Date.parse(o.validUntil)<=Date.now())throw fail('Invalid BGOV verification evidence.');await sql`INSERT INTO roles_bgov_balances(principal,balance,block_number,block_hash,checked_at,valid_until) VALUES(${wallet},${o.balance}::numeric,${o.blockNumber}::bigint,${o.blockHash},${o.checkedAt}::timestamptz,${o.validUntil}::timestamptz) ON CONFLICT(principal) DO UPDATE SET balance=excluded.balance,block_number=excluded.block_number,block_hash=excluded.block_hash,checked_at=excluded.checked_at,valid_until=excluded.valid_until WHERE excluded.block_number>=roles_bgov_balances.block_number`;}}
 const rows=await sql`SELECT principal,balance::text,block_number::text,block_hash,checked_at,valid_until FROM roles_bgov_balances WHERE principal=ANY(${wallets}::text[]) AND valid_until>now()`;
 if(force&&fresh)return fresh;
 if(rows.length!==wallets.length)throw fail('BGOV verification expired. Retry.');return Object.fromEntries(rows.map(r=>[r.principal,{balance:r.balance,blockNumber:r.block_number,blockHash:r.block_hash,checkedAt:new Date(r.checked_at).toISOString(),validUntil:new Date(r.valid_until).toISOString()}]));
}
export async function refreshIdentityBGOV(sql,identity,{authority=ecosystemAccess,env=process.env,read}={}){
 const rows=await sql`WITH subjects AS (SELECT ARRAY[${identity}]::text[]||COALESCE((SELECT array_agg(identity) FROM roles_identity_links WHERE profile_id=(SELECT profile_id FROM roles_identity_links WHERE identity=${identity})),ARRAY[]::text[]) AS identities), candidates AS (SELECT g->>'principal' AS principal FROM roles_authority_head h JOIN roles_authority_policies p ON p.digest=h.digest CROSS JOIN LATERAL jsonb_array_elements(p.document->'grants') g WHERE g->>'role' IN ('bittrees.partner','bittrees.junior-partner','bittrees.associate') UNION SELECT m->>'principal' FROM roles_partnership_councils c CROSS JOIN LATERAL jsonb_array_elements(c.document->'members') m WHERE m->>'role' IN ('bittrees.partner','bittrees.junior-partner','bittrees.associate') UNION SELECT value FROM roles_authority_head h JOIN roles_authority_policies p ON p.digest=h.digest CROSS JOIN LATERAL jsonb_array_elements_text(p.document->'partnership'->'initialPartners')) SELECT DISTINCT principal FROM candidates,subjects WHERE principal=ANY(subjects.identities)`;
 const principals=rows.map(r=>r.principal);if(!principals.length)return {};
 const [relation]=await sql`SELECT relkind='f' AS is_foreign FROM pg_class WHERE oid='roles_bgov_balances'::regclass`;
 if(relation?.is_foreign||env.ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY||env.ROLES_ECOSYSTEM_DECISION_PUBLIC_KEY){
  // Enrolled consumers ask the signed Roles service to refresh its own evidence,
  // even when their authority connection reaches Roles' physical table. Table
  // placement is not permission to run a second RPC verifier or mutate Roles.
  // A declined/unavailable central decision never falls back to a local reader.
  const decision=await authority('workflow',principals,{env});
  if(decision?.enrolled!==true||decision.authoritative!==true||decision.unavailableTiers?.length)throw fail('BGOV holdings could not be verified. Role permissions stay paused; retry shortly.');
  const cached=await sql`SELECT principal,balance::text,checked_at,valid_until FROM roles_bgov_balances WHERE principal=ANY(${principals}::text[]) AND checked_at>=now()-interval '30 seconds' AND checked_at<=now()+interval '1 second' AND valid_until>now()+interval '5 seconds' AND valid_until<=checked_at+interval '30 seconds'`;
  if(cached.length!==principals.length)throw fail('BGOV holdings could not be verified. Role permissions stay paused; retry shortly.');
  return Object.fromEntries(cached.map(r=>[r.principal,{balance:r.balance,validUntil:new Date(r.valid_until).toISOString()}]));
 }
 return refreshBGOV(sql,principals,{read});
}
