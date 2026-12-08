import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyDaoAgentUpdate, prepareDaoAgentRoute } from '../staging/dao-pilot/agent-assignment-rest.mjs';
import { completion, decide, hash, recipient, requestFor, withDaoAgentFixture } from './fixtures/dao-pilot-agents.mjs';
import { withDaoIntakeFixture } from './fixtures/dao-pilot-intake.mjs';

test('default-off scoped Workflow seam pins two agents and rechecks independent source authority', async t => {
  assert.deepEqual(prepareDaoAgentRoute(), { disposition: 'disabled' });
  assert.deepEqual(await applyDaoAgentUpdate(), { disposition: 'disabled' });
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected outbound request'));
  await withDaoAgentFixture(async ({ source, submitPrepared, sql, token, crmKey, issueCrmProof,
    a, b, bind, secondReview, policyDigest, keys, decisionKey, current, readCurrent }) => {
    assert.equal(a.disposition, 'ready');
    assert.equal(b.disposition, 'ready');
    assert.equal(bind(source, secondReview).reason, 'agent-review-mismatch');
    assert.notEqual(a.pin.principal, b.pin.principal);
    assert.notEqual(a.pin.roleId, b.pin.roleId);
    const aRun = await submitPrepared(a);
    const bRun = await submitPrepared(b);
    assert.deepEqual(await submitPrepared(a), { runId: aRun.runId, replayed: true });

    const invoke = (route, update, { decision = decide(keys, route, update), refreshAuthority = async () => {} } = {}) =>
      applyDaoAgentUpdate({ enabled: true, route, update, decision }, {
        sql, token, crmKey, decisionKey, readCurrent, refreshAuthority,
      });

    const firstClaim = requestFor(a, 'claim');
    const secondClaim = requestFor(b, 'claim');
    await assert.rejects(invoke({ ...a, pin: { ...a.pin, roleId: b.pin.roleId } }, firstClaim), /binding changed/);
    await assert.rejects(invoke(a, { ...firstClaim, recipient: recipient(b) }), /recipient/);
    await assert.rejects(invoke(a, firstClaim, { decision: decide(keys, b, firstClaim) }), /Roles decision/);
    await assert.rejects(invoke(b, secondClaim, { decision: decide(keys, b, secondClaim, { policyVersion: 2 }) }), /Roles decision/);
    const [claimA, claimB] = await Promise.all([invoke(a, firstClaim), invoke(b, secondClaim)]);
    assert.equal(claimA.effect.runId, aRun.runId);
    assert.equal(claimB.effect.runId, bRun.runId);
    assert.equal(claimA.provenance.policyDigest, policyDigest);
    assert.deepEqual(await invoke(b, secondClaim), claimB);

    const progress = await invoke(b, requestFor(b, 'progress'));
    assert.equal(progress.effect.runId, bRun.runId);
    assert.equal(progress.effect.originalClaimId, secondClaim.operationId);
    await sql`UPDATE workflow_runs SET document=jsonb_set(document,'{status}','"paused"'),revision=revision+1 WHERE id=${aRun.runId}::uuid`;
    assert.equal((await invoke(a, requestFor(a, 'progress'))).effect.status, 'paused');
    await assert.rejects(invoke(a, firstClaim), /No current run/);
    assert.equal((await invoke(b, requestFor(b, 'progress'))).effect.jobState, 'running');
    current.set(a.routeId, 'revoked');
    await assert.rejects(invoke(a, firstClaim), /binding is held/);

    const finish = completion(issueCrmProof, b, claimB);
    await assert.rejects(invoke(b, { ...finish, crmProof: 'e30' }), /CRM proof/);
    const wrongSourceResult = completion(issueCrmProof, b, claimB, { resultDigest: hash('other source result') });
    await assert.rejects(invoke(b, { ...finish, crmProof: wrongSourceResult.crmProof }), /receipt mismatch/);
    await assert.rejects(invoke(b, finish, { refreshAuthority: async () => { current.set(b.routeId, 'paused'); } }), /binding is held/);
    const [before] = await sql`SELECT document->>'status' AS status FROM workflow_runs WHERE id=${bRun.runId}::uuid`;
    assert.equal(before.status, 'running');
    current.set(b.routeId, 'active');
    const completed = await invoke(b, finish);
    // A restart uses only the original route, operation, and source receipt.
    const restored = JSON.parse(JSON.stringify(b));
    const confirmed = await invoke(restored, { ...finish, kind: 'completion' });
    assert.deepEqual(confirmed, completed);
    assert.deepEqual(await invoke(b, finish), completed);
    const conflicting = completion(issueCrmProof, b, claimB, { operationId: finish.operationId, resultDigest: hash('conflicting note') });
    await assert.rejects(invoke(b, conflicting), /Completion, lease or authority changed/);

    const jobs = await sql`SELECT connection_id, state, attempts FROM workflow_device_jobs`;
    assert.deepEqual(jobs.find(job => job.connection_id === a.pin.connectionId), {
      connection_id: a.pin.connectionId, state: 'running', attempts: 1,
    });
    assert.deepEqual(jobs.find(job => job.connection_id === b.pin.connectionId), {
      connection_id: b.pin.connectionId, state: 'completed', attempts: 1,
    });
    assert.equal(jobs.length, 2, 'No successor or rerouted job from CRM completion');
    const completedRows = await sql`SELECT document->'crmCompletionReceipt' AS receipt FROM workflow_runs WHERE document ? 'crmCompletionReceipt'`;
    assert.deepEqual(completedRows, [{ receipt: { operationId: finish.operationId, crmOperationId: finish.crmOperationId, resultDigest: finish.resultDigest } }]);
  });
  assert.equal(network.mock.callCount(), 0);
});

test('typed CRM intake holds a multi-step plan without queuing an initial or successor job', async () => {
  await withDaoIntakeFixture(async ({ source, submit, sql }) => {
    const followUp = { title: 'Follow up', description: 'Continue the approved synthetic task.' };
    await sql`UPDATE workflow_definitions
      SET document=jsonb_set(document,'{steps}',(document->'steps')||jsonb_build_array(${followUp}::jsonb))
      WHERE id=${source.scope.workflowId}`;
    await assert.rejects(submit(source), /Assignment, workflow or authority changed/);
    assert.deepEqual(await sql`SELECT id FROM workflow_runs`, []);
    assert.deepEqual(await sql`SELECT id FROM workflow_device_jobs`, []);
  });
});
