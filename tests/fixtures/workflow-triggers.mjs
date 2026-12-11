import {createHandler} from '../../api/index.mjs';
import {randomUUID,sign,createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {admissionFixture} from './work-admission.mjs';
import {triggerTransactions} from '../../lib/workflow-trigger-host.mjs';
import {grantDevice,deviceCall} from '../../lib/device-worker.mjs';
import {admitWorkRun} from '../../lib/work-admission.mjs';
import {emitWorkCompletion} from '../../lib/work-intake.mjs';
import {digest,domains,publicKeyId,signWorkPayload} from '../../lib/work-contract.mjs';
import {decisionMessage} from '../../lib/device-roles-proof.mjs';

export async function triggerFixture(t){
 const f=await admissionFixture(t);await f.db.exec(readFileSync(new URL('../../migrations/008-reviewed-workflow-triggers.sql',import.meta.url),'utf8'));
 await f.db.exec(readFileSync(new URL('../../migrations/008-reviewed-workflow-triggers.sql',import.meta.url),'utf8'));
 const saved=process.env.WORKFLOW_PHASE4_TRIGGERS_ENABLED;process.env.WORKFLOW_PHASE4_TRIGGERS_ENABLED='1';
 t.after(()=>{if(saved===undefined)delete process.env.WORKFLOW_PHASE4_TRIGGERS_ENABLED;else process.env.WORKFLOW_PHASE4_TRIGGERS_ENABLED=saved;});
 f.policy.roles.find(r=>r.id==='owner').actions.push('workflow.manage');
 let fault=null;
 const client={async query(q,p=[]){if(fault)await fault(q,p);return f.db.query(q,p);},release(){}};
 const base=triggerTransactions({async connect(){return client;}});let tail=Promise.resolve();
 const transaction=fn=>{const p=tail.then(()=>base(fn));tail=p.catch(()=>{});return p;};
 const handler=createHandler({connect:()=>f.sql,connectAuthority:()=>f.sql,readAdministration:async()=>null,reportFailure:r=>t.diagnostic(JSON.stringify(r))});
 const workHttp=async(body,path='triggers/work')=>{let status,data;await handler({url:'/api/'+path,method:'POST',headers:{},body},{setHeader(){},status(s){status=s;return this;},json(d){data=d;}});return {status,data};};
 const create=async()=>{
  const workflowId=randomUUID(),connectionId=randomUUID(),principal='agent:'+randomUUID();
  f.policy.grants.find(g=>g.role==='owner').resources.push(workflowId);await f.sql.query('UPDATE fixture_policy SET document=$1',[f.policy]);
  await f.sql.query('INSERT INTO workflow_definitions(id,document) VALUES($1,$2)',[workflowId,f.definition]);
  const scope={connectionId,principal,tenant:'fixture-tenant',workspace:'fixture-workspace'};
  await grantDevice(f.sql,f.owner,{id:connectionId,principal,workflowId,tenant:scope.tenant,workspace:scope.workspace,label:'Disposable reviewed target',expiresAt:null,confirmed:true});
  const item={...structuredClone(f.item),workId:randomUUID(),requiredRole:{...f.item.requiredRole,workflowId}};
  return {workflowId,scope,item,packet:f.packet(f.event({},item))};
 };
 const approval=()=>({approvedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+600000).toISOString(),slaMs:600000,confirmed:true,additionalSpendingUSD:0});
 const schedule=(node)=>({id:randomUUID(),workflowId:node.workflowId,workflowRevision:1,...node.scope,...approval(),spec:{type:'interval',everyMs:60000,anchor:new Date().toISOString(),timezone:'Europe/Lisbon'}});
 const receive=async node=>{const response=await workHttp(node.packet);if(response.status!==200)throw Error(JSON.stringify(response));node.runId=response.data.runId;return node.runId;};
 const admit=async(node,a)=>{await receive(node);return admitWorkRun(f.sql,f.owner,{runId:node.runId,workflowId:node.workflowId,workflowRevision:1,workId:node.item.workId,workRevision:node.item.revision,...node.scope,approvedAt:a.approvedAt,expiresAt:a.expiresAt,confirmed:true});};
 const call=async(node,operation,a,{allowed=true,principal=node.scope.principal}={})=>{
  const now=Date.now(),request={version:1,source:'mcp.bittrees.org',audience:'https://roles.bittrees.org/api/authority/mcp-decision',requestId:randomUUID(),principal,credentialId:'c'.repeat(64),delegationId:randomUUID(),tenant:node.scope.tenant,workspace:node.scope.workspace,project:'workflow',resource:'workflow:'+node.workflowId,action:'workflow:'+operation,operationId:a.operationId,stage:'execute',parametersDigest:digest({tool:'workflow_'+operation,arguments:a}),issuedAt:now};
  const decision={version:1,issuer:'https://roles.bittrees.org',audience:'https://mcp.bittrees.org',request,allowed,requiresSourceAuthorization:true,checkedAt:now,expiresAt:now+5000};
  return deviceCall(f.sql,{authorization:'Bearer '+f.token},{operation,arguments:a,decision:{decision,signature:sign(null,Buffer.from(decisionMessage(decision)),f.roles.private).toString('base64')}},{token:f.token,decisionKey:f.roles.public,refreshAuthority:async()=>{}});
 };
 const args=node=>({connectionId:node.scope.connectionId,workflowId:node.workflowId,operationId:node.runId});
 const complete=async(node)=>{
  const lease=await call(node,'claim',args(node));if(!lease.job)throw Error('Missing fixture job');
  const evidence={model:'deterministic-fixture',modelDigest:'no-paid-model',inputHash:lease.job.inputHash,output:'One fictional result for '+node.workflowId};
  await call(node,'complete',{...args(node),jobId:lease.job.id,leaseId:lease.job.leaseId,evidence});
  const envelope=await emitWorkCompletion(f.sql,node.runId,f.workflow.private);return {lease,envelope};
 };
 const validate=async(node,envelope,decision='accepted',overrides={})=>{
  const now=Date.now(),v={...envelope.event,kind:'work-validation',keyId:publicKeyId(f.validator.public),issuedAt:now,expiresAt:now+300000,
   validatorId:'reviewer',validatorRevision:1,validatorKind:'agent-reviewer',validatorPrincipal:'agent:'+randomUUID(),generatorPrincipal:node.scope.principal,decision,
   criteriaResults:node.item.acceptanceCriteria.map(c=>({criterionId:c.id,met:decision==='accepted',evidenceDigest:envelope.event.evidenceDigest})),approvalRef:null,decidedAt:new Date(now).toISOString(),...overrides};delete v.completedAt;
  return workHttp(signWorkPayload(v,domains.validation,f.validator.private),'triggers/work-validation');
 };
 const chain=async()=>{
  const nodes=[];for(let i=0;i<3;i++)nodes.push(await create());
  const graphNodes=nodes.map(n=>({kind:'workflow',id:n.workflowId,revision:1}));
  const graph={id:randomUUID(),revision:1,root:graphNodes[0],nodes:graphNodes,edges:[{from:graphNodes[0],to:graphNodes[1]},{from:graphNodes[1],to:graphNodes[2]}]};
  const a=approval();await admit(nodes[0],a);
  return {nodes,review:{rootRunId:nodes[0].runId,graph,targets:nodes.slice(1).map((n,i)=>({node:graphNodes[i+1],packet:n.packet,...n.scope})),...a}};
 };
 return {...f,transaction,create,approval,schedule,receive,admit,call,args,complete,validate,chain,setFault:value=>{fault=value;}};
}
