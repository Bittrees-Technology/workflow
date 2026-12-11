import {sourceRef} from './work-source-ref.mjs';
import {z} from 'zod';
import {createHash,createPrivateKey,createPublicKey,sign,verify} from 'node:crypto';
import {canonical} from './device-roles-proof.mjs';
import {fail} from './model.mjs';
export const digest=value=>createHash('sha256').update(canonical(value)).digest('hex');
export const domains={event:'Bittrees Work Item Event v1\n',completion:'Bittrees Work Completion v1\n',validation:'Bittrees Work Validation v1\n'};
const hex=z.string().regex(/^[a-f0-9]{64}$/),stamp=z.iso.datetime({offset:true}),id=z.uuid(),revision=z.int().positive();
const principal=kind=>z.string().refine(v=>v.startsWith(kind+':')&&/^[a-f0-9-]{36}$/.test(v.slice(kind.length+1))&&id.safeParse(v.slice(kind.length+1)).success);
const agent=principal('agent'),person=principal('person');
const criterion=z.strictObject({id:z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),statement:z.string().min(1).max(4000),evidenceType:z.enum(['source-receipt','citation','exact-outcome','human-decision']),required:z.boolean()});
export const workItem=z.strictObject({
 version:z.literal(1),workId:id,revision,source:z.enum(['crm','agent','bounties','autonote','news','index','research','manual']),
 sourceRef,title:z.string().min(1).max(200),description:z.string().max(4000),projectId:id,ownerId:id,
 requiredRole:z.strictObject({label:z.string().min(1).max(128),resource:z.string().min(1).max(512),workflowId:z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),workflowRevision:revision}),
 acceptanceCriteria:z.array(criterion).min(1).max(50).refine(v=>new Set(v.map(c=>c.id)).size===v.length),
 riskClass:z.enum(['internal-draft','internal-write','external-write','financial','governance']),reviewMode:z.enum(['agent-reviewer','human','agent+human-sample']),
 priority:z.enum(['low','normal','high','urgent']),dueAt:stamp.nullable(),expiresAt:stamp.nullable(),dependsOn:z.array(id).max(100).refine(v=>new Set(v).size===v.length),parentWorkId:id.nullable(),
 status:z.enum(['open','assigned','in_progress','needs_review','blocked','done','cancelled']),
 evidence:z.array(z.strictObject({kind:z.enum(['source-receipt','lease','model-run','validator','completion']),operationId:id,digest:hex,at:stamp,source:z.enum(['crm','workflow','ai','mcp','roles'])})).max(1000),
 reviewState:z.enum(['pending','accepted','rejected']),createdAt:stamp,updatedAt:stamp,
}).refine(v=>(v.sourceRef.kind!=='task'||v.projectId===v.sourceRef.projectId)&&!v.dependsOn.includes(v.workId)&&v.parentWorkId!==v.workId)
.refine(v=>!['external-write','financial','governance'].includes(v.riskClass)||v.reviewMode==='human');
export const workEvent=z.strictObject({
 version:z.literal(1),eventId:id,eventType:z.enum(['work.created','work.assigned']),workId:id,workRevision:revision,occurredAt:stamp,
 issuer:z.literal('https://crm.bittrees.org'),audience:z.literal('https://workflow.bittrees.org'),payloadDigest:hex,
 payload:z.strictObject({workItem,autoStart:z.boolean()}),issuedAt:z.int().positive(),expiresAt:z.int().positive(),
});
const scope={version:z.literal(1),issuer:z.literal('https://workflow.bittrees.org'),audience:z.literal('https://crm.bittrees.org'),
 workId:id,workRevision:revision,workflowId:z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),workflowRevision:revision,runId:id,resultDigest:hex,evidenceDigest:hex,issuedAt:z.int().positive(),expiresAt:z.int().positive(),keyId:hex};
export const workCompletion=z.strictObject({...scope,kind:z.literal('work-completion'),completedAt:stamp});
export const workValidation=z.strictObject({...scope,kind:z.literal('work-validation'),validatorId:z.string().min(1).max(128),validatorRevision:revision,
 validatorKind:z.enum(['agent-reviewer','human']),validatorPrincipal:z.union([agent,person]),generatorPrincipal:agent,decision:z.enum(['accepted','rejected']),
 criteriaResults:z.array(z.strictObject({criterionId:criterion.shape.id,met:z.boolean(),evidenceDigest:hex})).min(1).max(50),approvalRef:z.string().min(1).max(200).nullable(),decidedAt:stamp,
}).refine(v=>v.validatorPrincipal!==v.generatorPrincipal)
.refine(v=>v.validatorKind==='human'?v.validatorPrincipal.startsWith('person:')&&v.approvalRef!==null:v.validatorPrincipal.startsWith('agent:')&&v.approvalRef===null)
.refine(v=>new Set(v.criteriaResults.map(r=>r.criterionId)).size===v.criteriaResults.length);
export function publicKeyId(pem){
 if(typeof pem!=='string'||!pem.startsWith('-----BEGIN PUBLIC KEY-----'))throw Error('SPKI public PEM required');
 const key=createPublicKey(pem);if(key.asymmetricKeyType!=='ed25519')throw Error('Ed25519 required');
 return createHash('sha256').update(key.export({type:'spki',format:'der'})).digest('hex');
}
export function signWorkPayload(event,domain,pem){
 const key=createPrivateKey(pem);if(key.asymmetricKeyType!=='ed25519')throw fail('Work signing key unavailable.',503);
 return {event,signature:sign(null,Buffer.from(domain+canonical(event)),key).toString('base64'),keyId:publicKeyId(createPublicKey(key).export({type:'spki',format:'pem'}))};
}
const envelope=schema=>z.strictObject({event:schema,signature:z.string().regex(/^[A-Za-z0-9+/]{86}==$/),keyId:hex});
export function fresh(e,lifetime,now=Date.now()){
 if(e.issuedAt>now||now-e.issuedAt>900000||e.expiresAt<=now||e.expiresAt<=e.issuedAt||e.expiresAt-e.issuedAt>lifetime)throw fail('Expired or stale work evidence.',403);
}
function authenticate(raw,schema,domain,pem,now,lifetime){
 try{
 const p=envelope(schema).parse(raw);
 if(p.keyId!==publicKeyId(pem)||!verify(null,Buffer.from(domain+canonical(p.event)),createPublicKey(pem),Buffer.from(p.signature,'base64'))||('keyId' in p.event&&p.event.keyId!==p.keyId))throw Error();
 fresh(p.event,lifetime,now);return p;
 }catch{throw fail('Signed work evidence rejected.',403);}
}
export function verifyWorkEvent(raw,pem,now=Date.now()){
 const p=authenticate(raw,workEvent,domains.event,pem,now,86400000),e=p.event,w=e.payload.workItem;
 if(e.payloadDigest!==digest(e.payload)||e.workId!==w.workId||e.workRevision!==w.revision||Date.parse(e.occurredAt)>e.issuedAt||
 Date.parse(w.updatedAt)>e.issuedAt||Date.parse(w.createdAt)>Date.parse(w.updatedAt)||
 w.status!==(e.eventType==='work.created'?'open':'assigned')||(w.expiresAt!==null&&Date.parse(w.expiresAt)<=now))throw fail('Work event binding rejected.',403);
 return p;
}
export function verifyWorkValidation(raw,keys,now=Date.now()){
 const candidate=envelope(workValidation).safeParse(raw);
 if(!candidate.success||!Object.hasOwn(keys,candidate.data.event.validatorId))throw fail('Signed validation rejected.',403);
 const p=authenticate(raw,workValidation,domains.validation,keys[candidate.data.event.validatorId],now,300000);
 if(Date.parse(p.event.decidedAt)>p.event.issuedAt)throw fail('Validation time rejected.',403);return p;
}
export function validatorKeys(raw){
 try{if(typeof raw!=='string'||raw.length>128000)throw Error();
 const keys=z.record(z.string().min(1).max(128),z.string().min(1).max(8192)).parse(JSON.parse(raw));
 for(const pem of Object.values(keys))publicKeyId(pem);return keys;
 }catch{throw fail('Validator key registry unavailable.',503);}
}
