// Operator-only synthetic fixtures. Keys are generated in memory, never provisioned.
import {randomUUID,generateKeyPairSync} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';
import {createHandler} from '../../api/index.mjs';
import {digest,domains,signWorkPayload,publicKeyId} from '../../lib/work-contract.mjs';
export const keys=()=>{
 const k=generateKeyPairSync('ed25519');return {public:k.publicKey.export({type:'spki',format:'pem'}),private:k.privateKey.export({type:'pkcs8',format:'pem'})};
};
export async function fixture(t){
 const db=new PGlite();t.after(()=>db.close());
 await db.exec(readFileSync(new URL('../../schema.sql',import.meta.url),'utf8'));
 await db.exec(`CREATE TABLE roles_authority_head(singleton boolean PRIMARY KEY,digest text);
 CREATE TABLE fixture_policy(digest text,document jsonb);
 CREATE FUNCTION roles_workflow_policy() RETURNS TABLE(digest text,document jsonb) LANGUAGE sql AS $$ SELECT * FROM fixture_policy $$;`);
 const migration=readFileSync(new URL('../../migrations/006-work-intake.sql',import.meta.url),'utf8');
 await db.exec(migration);await db.exec(migration);
 const sql={query:async(q,p)=>(await db.query(q,p)).rows};
 const crm=keys(),workflow=keys(),validator=keys(),now=Date.now(),projectId=randomUUID();
 const role='project:crm:role:evidence-reviewer';
 const definition={name:'Synthetic governed work',site:'crm',roles:['evidence-reviewer'],kind:'automated',control:'hub',adapter:'local-ai',steps:[{mode:'automated',title:'Review',description:'Synthetic only'}]};
 await db.query('INSERT INTO workflow_definitions(id,document) VALUES($1,$2)',['fixture-work',definition]);
 const policy={expiresAt:new Date(now+3600000).toISOString(),scopes:[{id:'workflow',mode:'roles-authoritative'}],roles:[{id:'workflow.role.crm.evidence-reviewer',scope:'workflow',actions:['workflow.role.read']}],grants:[{role:'workflow.role.crm.evidence-reviewer',resources:[role]}]};
 await db.query('INSERT INTO fixture_policy VALUES($1,$2)',['fixture',policy]);
 const item={version:1,workId:randomUUID(),revision:2,source:'crm',sourceRef:{kind:'task',id:randomUUID(),revision:2,projectId},title:'Fictional cited task',description:'This text grants no tool authority.',projectId,ownerId:randomUUID(),requiredRole:{label:'Display only',resource:role,workflowId:'fixture-work',workflowRevision:1},
 acceptanceCriteria:[{id:'receipt',statement:'One independently verified source receipt',evidenceType:'source-receipt',required:true}],riskClass:'internal-draft',reviewMode:'agent-reviewer',priority:'normal',dueAt:null,expiresAt:new Date(now+3600000).toISOString(),dependsOn:[],parentWorkId:null,status:'assigned',evidence:[{kind:'source-receipt',operationId:randomUUID(),digest:'a'.repeat(64),at:new Date(now).toISOString(),source:'crm'}],reviewState:'pending',createdAt:new Date(now).toISOString(),updatedAt:new Date(now).toISOString()};
 const env={WORKFLOW_WORK_INTAKE_ENABLED:'1',CRM_WORK_EVENT_PUBLIC_KEY:crm.public,WORK_VALIDATOR_PUBLIC_KEYS_JSON:JSON.stringify({reviewer:validator.public}),WORKFLOW_WORK_EVENT_PRIVATE_KEY:workflow.private};
 const previous=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 t.after(()=>{for(const [k,v] of Object.entries(previous))if(v===undefined)delete process.env[k];else process.env[k]=v;});
 let opens=0;const noNetwork=()=>{throw Error('Fixture outbound request forbidden');};
 const handler=()=>createHandler({connect:()=>{opens++;return sql;},fetcher:noNetwork,readAdministration:noNetwork,reportFailure:r=>t.diagnostic(JSON.stringify(r))});
 let http=handler();
 const call=async(body,path='triggers/work',method='POST')=>{
 let status,data;await http({url:'/api/'+path,method,headers:{},body},{setHeader(){},status(s){status=s;return this;},json(d){data=d;}});return {status,data};};
 const event=(change={},work=item)=>{
 const payload={workItem:structuredClone(work),autoStart:false};
 return {version:1,eventId:randomUUID(),eventType:'work.assigned',workId:work.workId,workRevision:work.revision,occurredAt:new Date(now).toISOString(),issuer:'https://crm.bittrees.org',audience:'https://workflow.bittrees.org',payloadDigest:digest(payload),payload,issuedAt:now,expiresAt:now+86400000,...change};
 };
 const packet=(eventValue=event(),key=crm)=>signWorkPayload(eventValue,domains.event,key.private);
 const count=async(table)=>(await sql.query('SELECT count(*)::int AS n FROM '+table))[0].n;
 const complete=async(runId)=>{
 const connectionId=randomUUID(),generatorPrincipal='agent:'+randomUUID(),receipt={operationId:randomUUID(),crmOperationId:randomUUID(),resultDigest:'d'.repeat(64)};
 await db.query('INSERT INTO workflow_devices(id,owner,principal,tenant,workspace,workflow_id,label) VALUES($1,$2,$3,$4,$5,$6,$7)',[connectionId,'person:'+item.ownerId,generatorPrincipal,'fixture',randomUUID(),'fixture-work','Synthetic']);
 await db.query("INSERT INTO workflow_device_jobs(id,run_id,connection_id,step_index,state,lease_id,evidence_hash) VALUES($1,$2,$3,0,'completed',$4,$5)",[randomUUID(),runId,connectionId,randomUUID(),receipt.resultDigest]);
 await db.query("UPDATE workflow_runs SET document=document||$2::jsonb WHERE id=$1",[runId,{status:'completed',crmAssignmentDigest:'a'.repeat(64),crmCompletionReceipt:receipt}]);
 return {receipt,generatorPrincipal};
 };
 const validation=(runId,source,changes={})=>{
 const clock=Date.now();return {version:1,kind:'work-validation',issuer:'https://workflow.bittrees.org',audience:'https://crm.bittrees.org',workId:item.workId,workRevision:item.revision,workflowId:'fixture-work',workflowRevision:1,runId,resultDigest:source.receipt.resultDigest,evidenceDigest:digest(source.receipt),issuedAt:clock,expiresAt:clock+300000,keyId:publicKeyId(validator.public),validatorId:'reviewer',validatorRevision:1,validatorKind:'agent-reviewer',validatorPrincipal:'agent:'+randomUUID(),generatorPrincipal:source.generatorPrincipal,decision:'accepted',criteriaResults:[{criterionId:'receipt',met:true,evidenceDigest:'e'.repeat(64)}],approvalRef:null,decidedAt:new Date(clock).toISOString(),...changes};
 };
 return {db,sql,item,crm,workflow,validator,definition,policy,event,packet,call,count,complete,validation,opens:()=>opens,restart:()=>{http=handler();}};
}
