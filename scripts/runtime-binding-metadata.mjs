import {createHash} from 'node:crypto';
import {RUNTIME_SQL_LIMITS} from '../lib/bounded-sql.mjs';
const hash=value=>createHash('sha256').update(value).digest('hex');
function database(value){
 if(!value)return {configured:false};
 try{
  const u=new URL(value);if(!['postgres:','postgresql:'].includes(u.protocol))throw Error();
  return {configured:true,hostSHA256:hash(u.hostname.toLowerCase().replace(/-pooler(?=\.)/,'')),databaseSHA256:hash(decodeURIComponent(u.pathname.slice(1))),roleSHA256:hash(decodeURIComponent(u.username)),port:u.port||'5432'};
 }catch{return {configured:true,parseable:false};}
}
function rpc(value){
 if(!value)return {configured:false};
 try{
  const u=new URL(value);if(!['https:','http:'].includes(u.protocol))throw Error();
  const h=u.hostname.toLowerCase(),alchemy=h==='alchemy.com'||h.endsWith('.alchemy.com')||h.endsWith('.alchemyapi.io');
  const provider=alchemy?'alchemy':h==='publicnode.com'||h.endsWith('.publicnode.com')?'publicnode':'unclassified';
  const key=alchemy?u.pathname.match(/^\/v2\/([^/]+)$/)?.[1]:null;
  return {configured:true,provider,hostSHA256:hash(h),tls:u.protocol==='https:',anonymous:!u.username&&!u.password&&!u.search&&(u.pathname===''||u.pathname==='/'),...(key?{credentialFingerprint:hash(key)}:{})};
 }catch{return {configured:true,parseable:false};}
}
// Explicit operator opt-in, private build logs only. No URLs, user/database names,
// credentials, source calls or public output files. Fingerprints can be compared
// to independently verified provider metadata; they are not permission grants.
export function runtimeBindingMetadata(env){
 return {schema:'workflow.runtime-binding.v1',database:database(env.DATABASE_URL),authorityDatabase:database(env.ROLES_DATABASE_URL),bgovRpc:rpc(env.BGOV_RPC_URL),ethereumRpc:rpc(env.ETH_RPC_URL),applicationSqlLimits:RUNTIME_SQL_LIMITS};
}
