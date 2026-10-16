import {randomUUID} from 'node:crypto';
import {makeFeedRequest,verifyFeedResponse} from '../../shared/workflow-feed.mjs';
import {neon} from '@neondatabase/serverless';
import {validProjectId} from '../sites.mjs';
import {normalizeSource} from './contract.mjs';
export function sourceConnections(env=process.env){
 const values=JSON.parse(env.WORKFLOW_SOURCE_DATABASES||'{}');
 if(!values||Array.isArray(values)||typeof values!=='object')throw Error('Invalid workflow source configuration');
 return Object.entries(values).map(([project,url])=>{
  if(!validProjectId(project)||typeof url!=='string'||!/^postgres(ql)?:\/\//.test(url))throw Error('Invalid workflow source configuration');
  return {project,sql:neon(url,{fetchOptions:{signal:AbortSignal.timeout(6000)}})};
 });
}
export async function readSources(context,{connections=()=>sourceConnections(),now=()=>new Date()}={}){
 // An unauthenticated request never contacts a source. The database function
 // itself filters owner metadata before returning it to the hub.
 if(!context?.identity)return {workflows:[],sources:[]};
 const entries=connections();
 const feedKeys=JSON.parse(process.env.WORKFLOW_SOURCE_FEED_PUBLIC_KEYS||'{}');
 for(const [project,publicKey] of Object.entries(feedKeys)){
  if(!validProjectId(project))throw Error('Unregistered workflow source');
  entries.push({project,sql:{query:async(_q,args)=>{
   const subjects=args[0].filter(s=>/^0x[a-f0-9]{40}$/.test(s)||/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s));
   const envelope=makeFeedRequest(project,subjects,process.env.ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY,randomUUID());
   const response=await fetch(envelope.request.audience,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(envelope),signal:AbortSignal.timeout(6000),redirect:'error',cache:'no-store'});
   if(!response.ok)throw Error('Source unavailable');
   const reader=response.body.getReader();let body='',size=0;const decoder=new TextDecoder();
   for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>2000000){await reader.cancel();throw Error('Source too large');}body+=decoder.decode(value,{stream:true});}
   return verifyFeedResponse(JSON.parse(body),envelope.request,publicKey).map(document=>({document}));
  }}});
 }
 const results=await Promise.all(entries.map(async({project,sql})=>{
  try{
   const rows=await sql.query('SELECT document FROM workflow_sync.catalogue($1::text[]) LIMIT 1001',[context.subjects]);
   if(rows.length>1000)throw Error('Source catalogue requires pagination');
   const workflows=rows.map(r=>normalizeSource(project,r.document,context,now())).filter(Boolean);
   if(new Set(workflows.map(w=>w.id)).size!==workflows.length)throw Error('Duplicate source identifiers');
   return {workflows,source:{project,status:'current',checkedAt:now().toISOString()}};
  }catch{
   // Never report an unreachable source as an empty successful snapshot or
   // silently retain a private process after its source revokes ownership.
   return {workflows:[],source:{project,status:'unavailable',checkedAt:now().toISOString()}};
  }
 }));
 return {workflows:results.flatMap(r=>r.workflows),sources:results.map(r=>r.source)};
}
