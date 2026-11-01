import test from 'node:test';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';
import {runtimeBindingMetadata} from '../scripts/runtime-binding-metadata.mjs';
const hash=value=>createHash('sha256').update(value).digest('hex');
test('private preflight compares resource metadata without disclosing endpoint names or credentials',()=>{
 const env={DATABASE_URL:'postgresql://fixture_user:SECRET_PASSWORD@ep-fixture-pooler.eu.neon.tech/fixture_db?sslmode=require',ROLES_DATABASE_URL:'postgresql://fixture_role:OTHER_PASSWORD@ep-fixture.eu.neon.tech/fixture_roles',BGOV_RPC_URL:'https://eth-mainnet.g.alchemy.com/v2/SECRET_RPC_KEY',ETH_RPC_URL:'https://ethereum-rpc.publicnode.com'};
 const result=runtimeBindingMetadata(env),text=JSON.stringify(result);
 for(const secret of ['SECRET_PASSWORD','OTHER_PASSWORD','SECRET_RPC_KEY','fixture_user','fixture_role','fixture_db','fixture_roles','ep-fixture','postgresql://','https://'])assert(!text.includes(secret));
 assert.equal(result.database.hostSHA256,result.authorityDatabase.hostSHA256);
 assert.equal(result.database.databaseSHA256,hash('fixture_db'));assert.equal(result.database.roleSHA256,hash('fixture_user'));assert.equal(result.database.port,'5432');
 assert.equal(result.bgovRpc.provider,'alchemy');assert.equal(result.bgovRpc.credentialFingerprint,hash('SECRET_RPC_KEY'));assert.equal(result.bgovRpc.anonymous,false);assert.equal(result.ethereumRpc.provider,'publicnode');assert.equal(result.ethereumRpc.anonymous,true);
 assert.deepEqual(result.applicationSqlLimits,{statementMs:10000,lockMs:1500});
});
test('missing or malformed settings return bounded metadata without echoing input',()=>{
 assert.deepEqual(runtimeBindingMetadata({}).database,{configured:false});
 const value='not a URL SECRET_VALUE';const result=runtimeBindingMetadata({DATABASE_URL:value,BGOV_RPC_URL:value});assert.deepEqual(result.database,{configured:true,parseable:false});assert.deepEqual(result.bgovRpc,{configured:true,parseable:false});assert(!JSON.stringify(result).includes(value));
});
