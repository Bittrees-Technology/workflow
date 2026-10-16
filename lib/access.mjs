import {refreshIdentityBGOV,bgovEligible} from './bgov.mjs';
// Version 2. Shared verbatim with Roles. Read only approved shared policy grants;
// source observations, role names and sign-in eligibility never grant access.
export const projectResource=site=>'project:'+site;
export const roleResource=(site,role)=>projectResource(site)+':role:'+encodeURIComponent(role.trim().toLowerCase());
export function identityContext(identity,profileId=null,identities=[]){
 return {identity,subjects:[...new Set([identity,...(profileId?['person:'+profileId,...identities]:[])].filter(Boolean))]};
}
const context=value=>typeof value==='string'?identityContext(value):value||identityContext(null);
export function currentGrants(policy,value,now=Date.now()){
 const c=context(value);
 if(!c.identity||!policy||!Number.isFinite(Date.parse(policy.expiresAt))||Date.parse(policy.expiresAt)<=now||!policy.scopes?.some(s=>s.id==='workflow'&&s.mode==='roles-authoritative')||policy.suspensions?.some(s=>s.scope==='workflow'&&c.subjects.includes(s.principal)))return [];
 return (policy.grants||[]).flatMap(g=>{
  const role=policy.roles?.find(r=>r.id===g.role);
  const matches=role?.authentication==='wallet'?/^0x[a-f0-9]{40}$/.test(c.identity)&&g.principal===c.identity:role?.authentication==='verified-identity'&&c.subjects.includes(g.principal);
  return matches&&bgovEligible(g.role,g.principal,policy.bgov,now)&&role.scope==='workflow'&&Date.parse(g.expiresAt)>now?[{...g,definition:role}]:[];
 });
}
export function decision(policy,value,action,resource,now=Date.now()){
 return currentGrants(policy,value,now).some(g=>g.definition.actions.includes(action)&&g.resources.includes(resource));
}
export const admin=(p,c)=>decision(p,c,'workflow.manage','registry');
export const ecosystemView=(p,c)=>admin(p,c)||decision(p,c,'workflow.ecosystem.read','ecosystem')||decision(p,c,'workflow.read','registry');
export const canManageProject=(p,c,site)=>admin(p,c)||decision(p,c,'workflow.project.manage',projectResource(site));
export const canViewProject=(p,c,site)=>ecosystemView(p,c)||canManageProject(p,c,site)||decision(p,c,'workflow.project.read',projectResource(site));
export const canViewWorkflow=(p,c,w)=>canViewProject(p,c,w.site)||decision(p,c,'workflow.read',w.id)||decision(p,c,'workflow.execute',w.id)||(w.roles||[]).some(r=>decision(p,c,'workflow.role.read',roleResource(w.site,r)));
export const canExecute=(p,c,w)=>!w.sourceSync&&(canManageProject(p,c,w.site)||decision(p,c,'workflow.execute',w.id));
// Ecosystem viewing does not grant execution, management or private run evidence.
export const canReadRun=(p,c,w)=>canManageProject(p,c,w.site)||decision(p,c,'workflow.read','registry')||decision(p,c,'workflow.history.read',w.id)||decision(p,c,'workflow.history.read',projectResource(w.site))||decision(p,c,'workflow.history.read','registry');
export const allowed=(p,c,action,resource)=>admin(p,c)||decision(p,c,action,resource);
export function projectRoleViews(policy,c,workflows){
 const projects=[...new Set(workflows.map(w=>w.site))].filter(site=>canViewProject(policy,c,site)||decision(policy,c,'workflow.roles.read',projectResource(site))).sort();
 return projects.map(project=>({project,canManage:canManageProject(policy,c,project),roles:[...new Set(workflows.filter(w=>w.site===project).flatMap(w=>w.roles))].sort().map(name=>({name,resource:roleResource(project,name)})),policyRoles:(policy?.roles||[]).filter(r=>r.scope==='workflow'&&(ecosystemView(policy,c)||r.id===`workflow.project.${project}.administrator`||r.id.startsWith(`workflow.role.${project}.`)||(policy.grants||[]).some(g=>g.role===r.id&&g.resources.some(resource=>resource===projectResource(project)||resource.startsWith(projectResource(project)+':role:')||workflows.some(w=>w.site===project&&w.id===resource))))).map(r=>({id:r.id,actions:r.actions,authentication:r.authentication}))}));
}
export async function accessSnapshot(sql,identity,{authoritySql=sql}={}){
 let bgovError;try{await refreshIdentityBGOV(authoritySql,identity);}catch(e){bgovError=e;}
 const [r]=await sql`SELECT (SELECT document FROM roles_workflow_policy()) AS policy,(SELECT profile_id FROM roles_identity_links WHERE identity=${identity}) AS profile_id,COALESCE((SELECT jsonb_agg(identity ORDER BY identity) FROM roles_identity_links WHERE profile_id=(SELECT profile_id FROM roles_identity_links WHERE identity=${identity})),'[]'::jsonb) AS identities`;
 const policy=r?.policy||null,c=identityContext(identity,r?.profile_id||null,r?.identities||[]);
 if(bgovError&&!currentGrants(policy,c).length)throw bgovError;
 return {policy,context:c};
}
