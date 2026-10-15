import {workflowRoleDefinitions} from './role-definitions.mjs';
import {catalog} from './catalog.mjs';
import {randomBytes} from 'node:crypto';
export const REQUESTED_ADMIN='0xe5350d96fc3161bf5c385843ec5ee24e8b465b2f';
export function workflowProposal(head,now=Date.now()){
 const expiresAt=new Date(now+30*86400000).toISOString();
 const base=head.document?structuredClone(head.document):{version:1,audience:'https://roles.bittrees.org',chainId:1,scopes:[],roles:[],grants:[],suspensions:[]};
 const policy={...base,revision:Number(head.revision)+1,previousDigest:head.digest,issuedAt:new Date(now).toISOString(),expiresAt:head.document?.expiresAt&&Date.parse(head.document.expiresAt)>now?head.document.expiresAt:expiresAt,nonce:randomBytes(32).toString('hex')};
 policy.scopes=policy.scopes.filter(s=>s.id!=='workflow').concat({id:'workflow',domain:'workflow.bittrees.eth',mode:'roles-authoritative'});
 const definitions=workflowRoleDefinitions(catalog);
 const ids=new Set(policy.roles.map(r=>r.id));
 policy.roles=policy.roles.filter(r=>r.id!=='workflow.administrator').concat(definitions.filter(r=>r.id==='workflow.administrator'||!ids.has(r.id))); 
 policy.grants=policy.grants.filter(g=>g.id!=='workflow-raging-admin').concat({id:'workflow-raging-admin',principal:REQUESTED_ADMIN,role:'workflow.administrator',resources:['registry'],expiresAt:policy.expiresAt});
 return policy;
}
