// Historical fixture integrity only: this never establishes fresh authority.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash,createPublicKey,verify} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {canonical} from '../../lib/device-roles-proof.mjs';
const digest=value=>createHash('sha256').update(canonical(value)).digest('hex');
function signature(packet,pem,domain){
 assert.ok(pem.startsWith('-----BEGIN PUBLIC KEY-----'));
 const key=createPublicKey(pem);assert.equal(key.asymmetricKeyType,'ed25519');
 assert.equal(packet.keyId,createHash('sha256').update(key.export({type:'spki',format:'der'})).digest('hex'));
 assert.ok(verify(null,Buffer.from(domain+canonical(packet.event)),key,Buffer.from(packet.signature,'base64')),'signature integrity');
}
export function auditEvidence(e){
 signature(e.sourceEnvelope,e.publicKeys.source,'Bittrees Work Item Event v1\n');
 signature(e.canonicalEnvelope,e.publicKeys.crm,'Bittrees Work Item Event v1\n');
 signature(e.completionEnvelope,e.publicKeys.workflow,'Bittrees Work Completion v1\n');
 signature(e.validationEnvelope,e.publicKeys.validator,'Bittrees Work Validation v1\n');
 signature(e.rejectionEvidence.validation,e.publicKeys.validator,'Bittrees Work Validation v1\n');
 for(const p of [e.sourceEnvelope,e.canonicalEnvelope])assert.equal(p.event.payloadDigest,digest(p.event.payload));
 const c=e.completionEnvelope.event,v=e.validationEnvelope.event,n=e.noteReadback;
 for(const field of ['workId','workRevision','workflowId','workflowRevision','runId','resultDigest','evidenceDigest'])assert.equal(c[field],v[field],field);
 assert.equal(c.workRevision,1);assert.equal(c.runId,e.runId);assert.equal(c.workId,e.workId);
 assert.equal(v.decision,'accepted');assert.notEqual(v.generatorPrincipal,v.validatorPrincipal);
 assert.equal(v.approvalRef,e.approvalReference.approvalRef);
 assert.equal(e.currentCrmItem.workItem.status,'done');assert.equal(e.currentCrmItem.recordVersion,4);
 assert.equal(e.recoveryEvidence.databaseRestart,true);assert.equal(e.recoveryEvidence.state,'done');
 assert.equal(e.rejectionEvidence.status,'blocked');assert.equal(e.rejectionEvidence.notes,0);
 assert.equal(n.id,e.noteId);assert.equal(n.id,e.noteReceipt.record_id);assert.equal(e.noteReceipt.operation_id,e.noteOperationId);
 assert.equal(n.data.ownerId,e.fixture.ownerId);assert.equal(n.data.projectId,e.fixture.projectId);
 assert.equal(n.data.source,'workflow:'+e.runId);assert.equal(e.doneReceipt.operation_id,e.runId);
 const result={model:'deterministic-fixture',modelDigest:'no-model-or-paid-inference',inputHash:e.claim.data.job.inputHash,output:n.data.description};
 assert.equal(digest(result),c.resultDigest,'source note matches the generated evidence');
 for(const field of ['workflowRuns','deviceJobs','deterministicResults','crmNotes','validations','completions'])assert.equal(e.counters[field],1,field);
 assert.equal(e.recoveryEvidence.attempts,1);assert.equal(e.counters.networkCalls,0);assert.equal(e.counters.actualModelInvocations,0);
 return {historicalEvidence:true,signatures:5,workId:e.workId,runId:e.runId,noteId:e.noteId,resultDigest:c.resultDigest,evidenceDigest:c.evidenceDigest};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const raw=readFileSync(process.argv[2],'utf8');assert.ok(Buffer.byteLength(raw)<1000000,'bounded fixture evidence');
 console.log(JSON.stringify(auditEvidence(JSON.parse(raw)),null,2));
}
