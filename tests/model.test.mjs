import {workflowRoleDefinitions} from '../lib/role-definitions.mjs';
import {canViewWorkflow,canExecute} from '../lib/access.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import {decision,admin,advance,definition} from '../lib/model.mjs';
const wallet='0x'+'a'.repeat(40),now=Date.now();
const policy=()=>({expiresAt:new Date(now+600000).toISOString(),scopes:[{id:'workflow',mode:'roles-authoritative'}],roles:[{id:'workflow.administrator',scope:'workflow',actions:['workflow.manage'],authentication:'wallet'}],grants:[{principal:wallet,role:'workflow.administrator',resources:['registry'],expiresAt:new Date(now+500000).toISOString()}],suspensions:[]});
test('only a current exact-scope grant allows workflow administration',()=>{assert.equal(admin(null,wallet),false);assert.equal(admin(policy(),wallet),true);assert.equal(admin(policy(),'0x'+'b'.repeat(40)),false);const p=policy();p.scopes[0].mode='observation-only';assert.equal(admin(p,wallet),false);p.scopes[0].mode='roles-authoritative';p.grants[0].resources=['*'];assert.equal(admin(p,wallet),false);});
test('revocation, expiry and suspension fail closed',()=>{for(const change of [p=>p.grants=[],p=>p.expiresAt=new Date(now-1).toISOString(),p=>p.grants[0].expiresAt=new Date(now-1).toISOString(),p=>p.suspensions=[{principal:wallet,scope:'workflow'}]]){const p=policy();change(p);assert.equal(admin(p,wallet),false);}});
test('wallet-bound roles reject a claimed ENS string or email',()=>{const p=policy();for(const principal of ['raging.eth','someone@example.org']){p.grants[0].principal=principal;assert.equal(admin(p,principal),false);}});
test('an operator needs the exact workflow ID',()=>{const p=policy();p.roles[0].actions=['workflow.execute'];p.grants[0].resources=['my-workflow'];assert.equal(decision(p,wallet,'workflow.execute','my-workflow'),true);assert.equal(decision(p,wallet,'workflow.execute','other-workflow'),false);assert.equal(admin(p,wallet),false);});
test('human steps complete in order with evidence and terminal runs stay terminal',()=>{const r={status:'running',steps:[{mode:'human',status:'pending'},{mode:'human',status:'pending'}]};assert.throws(()=>advance(r,1,'Evidence'),/preceding/);assert.throws(()=>advance(r,0,''),/note/);const a=advance(r,0,'Reviewed at source');assert.equal(a.status,'running');assert.equal(r.steps[0].status,'pending');const b=advance(a,1,'Source receipt retained');assert.equal(b.status,'completed');assert.throws(()=>advance(b,1,'Repeated'),/not active/);assert.throws(()=>advance({...r,status:'paused'},0,'Evidence'),/not active/);});
test('human completion cannot fabricate an automated service receipt',()=>{assert.throws(()=>advance({status:'running',steps:[{mode:'automated',status:'pending'}]},0,'Pretend success'),/service result/);});
test('workflow registration rejects arbitrary adapters and mixed hub execution',()=>{const w={name:'New workflow',description:'A useful human workflow',site:'roles',kind:'human',roles:['Operations'],control:'hub',steps:[{title:'Review request',role:'Operations',description:'Check the evidence',mode:'human'}]};assert.equal(definition.safeParse(w).success,true);assert.equal(definition.safeParse({...w,kind:'automated',adapter:'arbitrary-url'}).success,false);assert.equal(definition.safeParse({...w,steps:[{...w.steps[0],mode:'automated'}]}).success,false);});

test('policy review preserves grants, revocations and scope definitions without a default appointment',async()=>{
 const {workflowProposal}=await import('../lib/proposal.mjs');
 const existing={...policy(),revision:5,roles:policy().roles,grants:[],suspensions:[{principal:wallet,scope:'workflow'}]};
 const proposal=workflowProposal({revision:5,digest:'b'.repeat(64),document:existing},now);
 assert.equal(proposal.revision,6);assert.equal(proposal.previousDigest,'b'.repeat(64));
 for(const key of ['roles','scopes','grants','suspensions','expiresAt'])assert.deepEqual(proposal[key],existing[key]);
 assert.equal(admin(proposal,wallet),false);assert.notEqual(proposal,existing);
 assert.throws(()=>workflowProposal({revision:5,digest:'b'.repeat(64),document:{...existing,expiresAt:new Date(now-1).toISOString()}},now),/Expired policy/);
 assert.throws(()=>workflowProposal({revision:0},now),/Current approved/);
});

test('RMA-20 Workflow Admin currently has manage, execute and read, including execution through registry management',()=>{
 const role=workflowRoleDefinitions([]).find(r=>r.id==='workflow.administrator');
 assert.deepEqual(role.actions,['workflow.manage','workflow.execute','workflow.read']);
 assert.equal(role.authentication,'wallet');
 const workflow={id:'review',site:'crm'};
 // Current behavior only. Separating execution from management is a P1 policy decision.
 for(const definition of [role,{...role,actions:['workflow.manage']}]){
  const p={...policy(),roles:[definition]};
  assert.equal(admin(p,wallet),true);
  assert.equal(canViewWorkflow(p,wallet,workflow),true);
  assert.equal(canExecute(p,wallet,workflow),true);
  assert.equal(canExecute(p,wallet,{...workflow,sourceSync:true}),false);
 }
});

test('registry controls and adapter limits match the builder',()=>{
 const step={title:'Draft',description:'Draft text',role:'Operations',mode:'automated'};
 const w={name:'Process',description:'Process text',site:'crm',roles:['Operations'],control:'hub',kind:'automated',adapter:'local-ai',steps:Array(30).fill(step)};
 assert.ok(definition.safeParse(w).success);
 assert.ok(!definition.safeParse({...w,steps:[...w.steps,step]}).success);
 assert.deepEqual(definition.safeParse({...w,adapter:'roles-health'}).error.issues[0].path,['steps']);
 assert.ok(definition.safeParse({...w,adapter:'roles-health',steps:[step]}).success);
 assert.ok(!definition.safeParse({...w,control:'source'}).success);
 assert.ok(definition.safeParse({...w,control:'source',adapter:undefined,steps:[step,{...step,mode:'human'}]}).success);
 assert.ok(!definition.safeParse({...w,kind:'human',steps:[{...step,mode:'human'}]}).success);
});
