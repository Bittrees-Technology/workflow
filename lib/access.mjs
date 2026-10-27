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
  if(policy.workflowMembershipMode==='explicit-grants'&&g.id?.startsWith('council.'))return [];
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
export function projectRoleViews(policy,c,workflows,now=Date.now()){
 const definitions=(policy?.roles||[]).filter(r=>r.scope==='workflow');
 const projectIds=[...new Set([...workflows.map(w=>w.site),...definitions.flatMap(r=>{const match=/^workflow\.project\.([a-z][a-z0-9-]*)\.administrator$/.exec(r.id);return match?[match[1]]:[];})])].sort();
 const active=[...new Set((policy?.grants||[]).map(g=>g.principal))].flatMap(principal=>currentGrants(policy,principal,now));
 const views=projectIds.filter(site=>canViewProject(policy,c,site)||decision(policy,c,'workflow.roles.read',projectResource(site))).map(project=>{
  const items=workflows.filter(w=>w.site===project),resource=projectResource(project);
  const relevant=value=>value===resource||value.startsWith(resource+':role:')||items.some(w=>w.id===value);
  const policyRoles=definitions.filter(r=>r.id===`workflow.project.${project}.administrator`||r.id.startsWith(`workflow.role.${project}.`)||(policy.grants||[]).some(g=>g.role===r.id&&g.resources.some(relevant))).map(r=>{
   const grants=active.filter(g=>g.role===r.id&&g.resources.some(relevant));
   return {id:r.id,actions:r.actions,authentication:r.authentication,assignmentCount:grants.length,memberCount:new Set(grants.map(g=>g.principal)).size};
  });
  return {project,canManage:canManageProject(policy,c,project),roles:[...new Map(items.flatMap(w=>w.roles).map(name=>[roleResource(project,name),name])).entries()].sort((a,b)=>a[1].localeCompare(b[1])).map(([resource,name])=>{const workflows=items.filter(w=>w.roles.some(label=>roleResource(project,label)===resource)&&canViewWorkflow(policy,c,w)).map(w=>({id:w.id,name:w.name||w.id,kind:w.kind}));return {name,resource,workflowCount:workflows.length,workflows,workflowUrl:'https://workflow.bittrees.org/?site='+encodeURIComponent(project)+'&role='+encodeURIComponent(name)};}),policyRoles,catalogUrl:'https://roles.bittrees.org/role-inventory?project='+encodeURIComponent(project),policyRevision:policy?.revision||0};
 });
 if(projectAdministrator(policy,c,now)||projectRoleReviewer(policy,c,now)){
  const metadata=[{id:'superadmin',actions:['project.admin'],authentication:'wallet'},{id:'admin',actions:['project.admin'],authentication:'wallet'},{id:'roles-reviewer',actions:['role.roles-reviewer'],authentication:'verified-identity'}];
  for(const t of context(c).projectAdministration?.roleTemplates||[])metadata.push({id:t.id,name:t.name,description:t.description,scope:t.scope,revision:t.revision,actions:['role.roles-reviewer'],authentication:'verified-identity'});
  const existing=views.find(v=>v.project==='workflow');
  if(existing)existing.policyRoles=[...existing.policyRoles,...metadata];
  else views.push({project:'workflow',canManage:projectAdministrator(policy,c,now),roles:[],policyRoles:metadata,catalogUrl:'https://roles.bittrees.org/role-inventory?project=workflow',policyRevision:policy?.revision||0,coverage:'Role metadata only. Workflow contents, execution and run history retain their own checks.'});
 }
 return views;
}
export function projectRoleReviewer(policy,value,now=Date.now()){
 const c=context(value),e=c.projectAdministration,r=e?.request;
 const identityProved=/^0x[a-f0-9]{40}$/.test(c.identity||'')?r?.authenticatedWallet===c.identity&&r.subjects?.includes(c.identity):
  typeof c.identity==='string'&&r?.authenticatedWallet===null&&r.verifiedEmails?.some(v=>v.email===c.identity&&r.subjects?.includes(v.subject));
 return Boolean(identityProved&&r?.project==='workflow'&&e?.authoritative&&e.enrolled&&e.actions?.includes('role.roles-reviewer')&&
  Number.isSafeInteger(e.checkedAt)&&Number.isSafeInteger(e.expiresAt)&&e.checkedAt<=now+1000&&e.expiresAt>now&&e.expiresAt>e.checkedAt&&e.expiresAt-e.checkedAt<=5000&&
  policy&&Date.parse(policy.expiresAt)>now&&policy.scopes?.some(s=>s.id==='workflow'&&s.mode==='roles-authoritative')&&
  !policy.suspensions?.some(s=>['workflow','ecosystem.workflow','role-admin'].includes(s.scope)&&c.subjects.includes(s.principal)));
}
// Registry administration opens role management, not private workflow definitions,
// execution or run evidence. The callback must verify the signed source decision.
export function projectAdministrator(policy,value,now=Date.now()){
 const c=context(value),e=c.projectAdministration,r=e?.request;
 return Boolean(/^0x[a-f0-9]{40}$/.test(c.identity||'')&&e?.authoritative&&e.enrolled&&
  r?.project==='workflow'&&r.authenticatedWallet===c.identity&&r.subjects?.includes(c.identity)&&
  e.actions?.includes('project.admin')&&Number.isSafeInteger(e.checkedAt)&&Number.isSafeInteger(e.expiresAt)&&
  e.checkedAt<=now+1000&&e.expiresAt>now&&e.expiresAt>e.checkedAt&&e.expiresAt-e.checkedAt<=5000&&
  policy&&Date.parse(policy.expiresAt)>now&&policy.scopes?.some(s=>s.id==='workflow'&&s.mode==='roles-authoritative')&&
  !policy.suspensions?.some(s=>['workflow','ecosystem.workflow','role-admin'].includes(s.scope)&&c.subjects.includes(s.principal)));
}
export async function accessSnapshot(sql,identity,{authoritySql=sql,readProjectAdministration}={}){
 let bgovError;try{await refreshIdentityBGOV(authoritySql,identity);}catch(e){bgovError=e;}
 const [r]=await sql`SELECT (SELECT document FROM roles_workflow_policy()) AS policy,(SELECT profile_id FROM roles_identity_links WHERE identity=${identity}) AS profile_id,COALESCE((SELECT jsonb_agg(identity ORDER BY identity) FROM roles_identity_links WHERE profile_id=(SELECT profile_id FROM roles_identity_links WHERE identity=${identity})),'[]'::jsonb) AS identities`;
 const policy=r?.policy||null,c=identityContext(identity,r?.profile_id||null,r?.identities||[]);
 if(readProjectAdministration&&identity){try{c.projectAdministration=await readProjectAdministration(identity);}catch{c.projectAdministration=null;}}
 if(bgovError&&!currentGrants(policy,c).length&&!projectAdministrator(policy,c)&&!projectRoleReviewer(policy,c))throw bgovError;
 return {policy,context:c};
}
