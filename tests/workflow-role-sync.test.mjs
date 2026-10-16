import test from 'node:test';
import assert from 'node:assert/strict';
import {projectRoleViews,identityContext} from '../lib/access.mjs';
const now=Date.now(),viewer='0x'+'1'.repeat(40),staff='0x'+'2'.repeat(40);
const role=(id,actions)=>({id,scope:'workflow',actions,authentication:'wallet'});
const grant=(id,principal,role,resources)=>({id,principal,role,resources,expiresAt:new Date(now+60000).toISOString()});
function fixture(){return {revision:5,expiresAt:new Date(now+120000).toISOString(),scopes:[{id:'workflow',mode:'roles-authoritative'}],suspensions:[],roles:[role('partner',['workflow.ecosystem.read']),role('workflow.project.roles.administrator',['workflow.project.manage']),role('workflow.project.crm.administrator',['workflow.project.manage'])],grants:[grant('view',viewer,'partner',['ecosystem']),grant('staff',staff,'workflow.project.roles.administrator',['project:roles'])]};}
test('project role views use current scoped grants, include unfilled roles, and expose no principals',()=>{
 const p=fixture(),before=JSON.stringify(p),views=projectRoleViews(p,identityContext(viewer),[],now);
 assert.deepEqual(views.map(v=>v.project),['crm','roles']);
 assert.equal(views[0].policyRoles[0].memberCount,0);assert.equal(views[1].policyRoles[0].memberCount,1);
 assert.equal(views[1].policyRoles.length,1);assert.equal(views[1].policyRevision,5);
 assert(!JSON.stringify(views).includes(staff));assert.equal(JSON.stringify(p),before);
});
test('expired and suspended assignments disappear from counts; labels alone never create assignments',()=>{
 for(const mutate of [p=>p.grants[1].expiresAt=new Date(now-1).toISOString(),p=>p.suspensions.push({scope:'workflow',principal:staff}),p=>p.grants.splice(1)]){
 const p=fixture();mutate(p);const view=projectRoleViews(p,identityContext(viewer),[{id:'task',site:'roles',roles:['Administrator']}],now).find(v=>v.project==='roles');
 assert.equal(view.policyRoles[0].assignmentCount,0);assert.equal(view.roles[0].name,'Administrator');
 }
});
test('signed-out and unassigned identities cannot inspect project roles',()=>{assert.deepEqual(projectRoleViews(fixture(),identityContext(null),[],now),[]);assert.deepEqual(projectRoleViews(fixture(),identityContext('0x'+'3'.repeat(40)),[],now),[]);});

test('one project role links multiple workflows without creating execution authority or crossing projects',async()=>{
 const {canViewWorkflow,canExecute,roleResource}=await import('../lib/access.mjs');
 const p=fixture();p.grants=p.grants.filter(g=>g.principal!==staff);p.roles.push(role('reviewer',['workflow.role.read']));p.grants.push(grant('reviewer',staff,'reviewer',[roleResource('roles','Reviewer')]));
 const workflows=[{id:'one',name:'First review',site:'roles',roles:['Reviewer'],kind:'human'},{id:'two',name:'Second review',site:'roles',roles:['reviewer'],kind:'automated'},{id:'three',name:'Other project',site:'crm',roles:['Reviewer']}];
 const before=JSON.stringify(p),view=projectRoleViews(p,identityContext(viewer),workflows,now).find(v=>v.project==='roles');
 assert.equal(view.roles.length,1);assert.equal(view.roles[0].workflowCount,2);assert.deepEqual(view.roles[0].workflows.map(w=>w.id),['one','two']);
 assert(canViewWorkflow(p,identityContext(staff),workflows[0]));assert(canViewWorkflow(p,identityContext(staff),workflows[1]));assert(!canViewWorkflow(p,identityContext(staff),workflows[2]));
 assert(workflows.every(w=>!canExecute(p,identityContext(staff),w)));assert.equal(JSON.stringify(p),before);
});
