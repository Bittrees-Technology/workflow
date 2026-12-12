import {identityContext} from './access.mjs';
import {refreshIdentityBGOV} from './bgov.mjs';

export function rolesStatus(policy,now=Date.now()){
 const policyActive=typeof policy?.expiresAt==='string'&&Date.parse(policy.expiresAt)>now;
 return {
  authority:'https://roles.bittrees.org',
  policyActive,
  workflowAuthorityActive:policyActive&&Array.isArray(policy.scopes)&&
   policy.scopes.some(s=>s?.id==='workflow'&&s.mode==='roles-authoritative'),
  consumerEnforcement:'required-at-execution',
  liveExecution:'not-verified'
 };
}

export class RolesUnavailable extends Error {
 constructor(cause){
  super('Roles authority unavailable.',{cause});
  this.status=503;
 }
}

// Workflow requires a successful refresh before reading any grants. The shared
// access module's snapshot permits a fallback to other grants on refresh failure.
// Keep its decision functions in sync with Roles, but never use that fallback.
export async function accessSnapshot(sql,identity,{authoritySql=sql,readProjectAdministration}={}){
 let row;
 try{
  await refreshIdentityBGOV(authoritySql,identity);
  [row]=await sql`SELECT p.document AS policy,links.profile_id,
   COALESCE((SELECT jsonb_agg(identity ORDER BY identity) FROM roles_identity_links
             WHERE profile_id=links.profile_id),'[]'::jsonb) AS identities
   FROM roles_authority_head h JOIN roles_workflow_policy() p ON p.digest=h.digest
   LEFT JOIN roles_identity_links links ON links.identity=${identity}
   WHERE h.singleton=true`;
 }catch(error){throw new RolesUnavailable(error);}
 const policy=row?.policy;
 if(!rolesStatus(policy).policyActive)throw new RolesUnavailable();
 const context=identityContext(identity,row.profile_id,row.identities);
 // The separate, optional registry decision controls role metadata only.
 if(readProjectAdministration&&identity){
  try{context.projectAdministration=await readProjectAdministration(identity);}
  catch{context.projectAdministration=null;}
  if(!rolesStatus(policy).policyActive)throw new RolesUnavailable();
 }
 return {policy,context};
}
