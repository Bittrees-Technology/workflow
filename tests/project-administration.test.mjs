import test from 'node:test';import assert from 'node:assert/strict';
import {readProjectAdministration} from '../adapters/project-administration.mjs';
const wallet='0x'+'1'.repeat(40);
test('administration asks Roles for the verified wallet and exact workflow scope',async()=>{
 let calls=0;const result={authoritative:true};const access=async(project,subjects,options)=>{calls++;assert.equal(project,'workflow');assert.deepEqual(subjects,[wallet]);assert.deepEqual(options,{authenticatedWallet:wallet});return result};
 assert.equal(await readProjectAdministration(wallet,{access}),result);
 for(const identity of ['person@example.invalid','person:linked',null])assert.equal(await readProjectAdministration(identity,{access}),null);
 assert.equal(calls,1);
});
test('unavailable signed authority is never converted into administration',async()=>{
 await assert.rejects(readProjectAdministration(wallet,{access:async()=>{throw Error('signature rejected')}}),/signature rejected/);
});
