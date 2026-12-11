import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { completeCrmAssignment, intakeCrmAssignment } from '../lib/crm-assignment-lifecycle.mjs';
import { canonical } from '../lib/device-roles-proof.mjs';
import {
  autoNoteDraftReceiptMessage, autoNoteHandoffDigest, receiveAutoNoteDraft,
} from '../staging/dao-pilot/autonote-draft-intake.mjs';

test('staged AutoNote intake acknowledges one exact unassigned draft and never authorizes worker work', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected outbound request'));
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  await db.exec(`CREATE TABLE staged_autonote_draft_receipts (
    operation_id uuid PRIMARY KEY, fingerprint text NOT NULL, acknowledgment jsonb NOT NULL
  )`);
  const sql = { query: async (statement, args) => (await db.query(statement, args)).rows };
  const keys = generateKeyPairSync('ed25519');
  const crmKey = keys.publicKey.export({ type: 'spki', format: 'pem' });
  let now = Date.now();
  const clock = () => now;
  const segment = { id: 's3', start: 38, end: 57, text: 'I’ll prepare three fictional sample recordings.' };
  const action = { id: 'a1', text: 'Prepare three fictional sample recordings.', evidence: [segment.id] };
  const caller = { principal: 'person:' + randomUUID(), tenant: 'synthetic', workspaceId: randomUUID() };
  const handoff = {
    version: 1, operationId: randomUUID(), ...caller, approvalId: randomUUID(),
    source: {
      meetingId: randomUUID(), revision: 1, actionId: action.id, citationIds: action.evidence,
      projectionDigest: createHash('sha256').update(canonical({ segment, action })).digest('hex'),
    },
  };
  const sourceDigest = autoNoteHandoffDigest(handoff);
  const originalDraft = { draftId: randomUUID(), draftRevision: 1, status: 'draft', assigneeId: null };
  function signed(proofChanges = {}) {
    const proof = {
      version: 1, kind: 'autonote-draft-receipt', issuer: 'https://crm.bittrees.org', audience: 'https://workflow.bittrees.org',
      operationId: handoff.operationId, sourceDigest, ...originalDraft, issuedAt: now, expiresAt: now + 5000,
      ...proofChanges,
    };
    return { proof, signature: sign(null, Buffer.from(autoNoteDraftReceiptMessage(proof)), keys.privateKey).toString('base64') };
  }
  const deadline = now + 60_000;
  let role = 'editor', approvalRead = 0, draftRead = 0;
  const currentApproval = {
    operationId: handoff.operationId, sourceDigest, approvalId: handoff.approvalId, approved: true, expiresAt: deadline,
  };
  const currentDraft = {
    operationId: handoff.operationId, sourceDigest, workspaceId: handoff.workspaceId, ...originalDraft, expiresAt: deadline,
  };
  const dependencies = () => ({
    enabled: true, caller, sql, crmKey, clock,
    readRole: async () => ({ ...caller, role, expiresAt: deadline }),
    readApproval: async () => { approvalRead++; return currentApproval; },
    readDraft: async () => { draftRead++; return currentDraft; },
  });
  const request = (body = { handoff, receipt: signed() }, pathOperation = handoff.operationId) =>
    new Request('https://workflow-fixture.invalid/api/staging/autonote-drafts/' + pathOperation, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  const invoke = async (req = request(), deps = dependencies()) => {
    const response = await receiveAutoNoteDraft(req, deps);
    return { status: response.status, body: await response.json() };
  };
  const deny = async (result, status, reason) => assert.deepEqual(await result, { status, body: { state: 'held', reason } });
  const receipts = () => sql.query('SELECT acknowledgment FROM staged_autonote_draft_receipts', []);
  await deny(invoke(request(), {}), 404, 'disabled');
  await deny(invoke(request(undefined, randomUUID())), 409, 'handoff-mismatch');
  await deny(invoke(request({
    handoff: { ...handoff, source: { ...handoff.source, citationIds: ['other'] } }, receipt: signed(),
  })), 409, 'handoff-mismatch');
  await deny(invoke(request({ handoff, receipt: { ...signed(), signature: 'forged' } })), 403, 'invalid-draft-proof');
  await deny(invoke(request({ handoff, receipt: signed({ issuedAt: now - 1000, expiresAt: now - 1 }) })), 403, 'invalid-draft-proof');
  await deny(invoke(request(), { ...dependencies(), caller: { ...caller, workspaceId: randomUUID() } }), 403, 'caller-scope');
  role = 'viewer';
  await deny(invoke(), 403, 'role-unavailable');
  assert.equal(approvalRead, 0);
  role = 'editor';
  currentApproval.approved = false;
  await deny(invoke(), 409, 'approval-changed');
  assert.equal(draftRead, 0);
  currentApproval.approved = true;
  currentDraft.assigneeId = randomUUID();
  await deny(invoke(), 409, 'draft-changed');
  currentDraft.assigneeId = null;
  await deny(invoke(request(), { ...dependencies(), readDraft: async () => ({ ...currentDraft, expiresAt: now - 1 }) }),
    409, 'evidence-expired');
  assert.deepEqual(await receipts(), []);

  // First accepted request loses its reply. A fresh handler/dependency assembly
  // then reads the same durable receipt using a fresh signature and the same ID.
  const lost = await receiveAutoNoteDraft(request(), dependencies());
  assert.equal(lost.status, 201);
  now += 5001;
  const recovered = await invoke();
  const acknowledgment = {
    operationId: handoff.operationId, sourceDigest,
    draftId: originalDraft.draftId, draftRevision: originalDraft.draftRevision,
  };
  assert.deepEqual(recovered, { status: 200, body: { state: 'draft-acknowledged', receipt: acknowledgment, replayed: true } });
  assert.deepEqual(await Promise.all([invoke(), invoke()]), [recovered, recovered]);
  assert.deepEqual(await receipts(), [{ acknowledgment }]);

  // A changed source projection or revoked grant blocks even a known receipt.
  currentApproval.sourceDigest = autoNoteHandoffDigest({
    ...handoff, source: { ...handoff.source, revision: 2 },
  });
  await deny(invoke(), 409, 'approval-changed');
  currentApproval.sourceDigest = autoNoteHandoffDigest({
    ...handoff, source: { ...handoff.source, projectionDigest: 'f'.repeat(64) },
  });
  await deny(invoke(), 409, 'approval-changed');
  currentApproval.sourceDigest = sourceDigest;
  currentApproval.approved = false;
  await deny(invoke(), 409, 'approval-changed');
  currentApproval.approved = true;
  role = 'viewer';
  await deny(invoke(), 403, 'role-unavailable');
  role = 'editor';
  currentDraft.draftId = randomUUID();
  await deny(invoke(request({ handoff, receipt: signed({ draftId: currentDraft.draftId }) })), 409, 'operation-conflict');
  assert.deepEqual(await receipts(), [{ acknowledgment }]);

  const assignment = {
    assignmentId: handoff.operationId, taskId: originalDraft.draftId, taskRevision: originalDraft.draftRevision,
    projectId: randomUUID(), workflowId: 'staged-autonote', workflowRevision: 1, principal: 'agent:' + randomUUID(),
  };
  const proof = Buffer.from(JSON.stringify(signed())).toString('base64url');
  const token = 'synthetic-token'.repeat(4);
  const headers = { authorization: 'Bearer ' + token, 'x-bittrees-crm-proof': proof };
  const forbidden = { query: () => assert.fail('Draft receipt reached worker storage') };
  await assert.rejects(intakeCrmAssignment(forbidden, assignment.assignmentId, headers, { assignment }, { token, crmKey, now }),
    /Invalid CRM proof/);
  await assert.rejects(completeCrmAssignment(forbidden, randomUUID(), handoff.operationId, 'PUT', headers, {}, { token, crmKey, now }),
    /Invalid CRM proof/);
  const runId = randomUUID();
  const substituted = {
    proof: {
      version: 1, kind: 'result-receipt', issuer: 'https://crm.bittrees.org', audience: 'https://workflow.bittrees.org',
      assignmentDigest: 'a'.repeat(64), connectionId: randomUUID(), runId, leaseId: randomUUID(),
      crmOperationId: handoff.operationId, resultDigest: sourceDigest, issuedAt: now, expiresAt: now + 5000,
    },
    signature: signed().signature,
  };
  await assert.rejects(completeCrmAssignment(forbidden, runId, handoff.operationId, 'PUT', {
    ...headers, 'x-bittrees-crm-proof': Buffer.from(JSON.stringify(substituted)).toString('base64url'),
  }, {}, { token, crmKey, now }), /CRM proof rejected/);
  assert.deepEqual(await sql.query('SELECT id FROM workflow_runs', []), []);
  assert.deepEqual(await sql.query('SELECT id FROM workflow_device_jobs', []), []);
  t.diagnostic(JSON.stringify({ fixtureReceipt: acknowledgment, draftAcknowledgments: 1, workflowRuns: 0, deviceJobs: 0 }));
});
