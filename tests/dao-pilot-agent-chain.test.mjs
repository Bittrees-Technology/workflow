import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyDaoAgentUpdate } from '../staging/dao-pilot/agent-assignment-rest.mjs';
import {
  completeDaoAgentChain, DAO_AGENT_CHAIN_TEMPLATE, tickDaoAgentChain,
} from '../staging/dao-pilot/agent-chain.mjs';
import { completion, decide, hash, requestFor, reserveDaoSuccessor, withDaoAgentFixture } from './fixtures/dao-pilot-agents.mjs';

const sourceTemplate = { id: DAO_AGENT_CHAIN_TEMPLATE, revision: 1 };
const approveTemplate = source => {
  const { previousRevision, previouslyReady, ready, ...event } = source.event;
  source.event = { ...event, kind: 'template-started', template: sourceTemplate };
  source.approval.template = sourceTemplate;
};

function rollbackHandoff(transaction) {
  return run => transaction(sql => {
    const failing = (parts, ...params) => {
      if (parts.join('').includes("jsonb_set(document,'{daoChain}'")) throw new Error('simulated handoff persistence failure');
      return sql(parts, ...params);
    };
    failing.query = sql.query;
    return run(failing);
  });
}

test('one approved two-agent template atomically closes A and schedules exactly B after fresh checks', async t => {
  assert.deepEqual(await completeDaoAgentChain(), { state: 'disabled' });
  assert.deepEqual(await tickDaoAgentChain(), { state: 'disabled' });
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected outbound request'));
  await withDaoAgentFixture(async ({
    a, b, second, secondReview, current, decisionKey, keys, readCurrent, issueCrmProof,
    sql, transaction, token, crmKey, submitPrepared,
  }) => {
    const template = { ...sourceTemplate, firstRouteId: a.routeId, nextRouteId: b.routeId };
    await reserveDaoSuccessor(sql, a, b);
    await assert.rejects(submitPrepared(b), /Assignment, workflow or authority changed/);
    let activeTemplate = template;
    const readTemplate = async () => activeTemplate;
    const predecessor = { version: 1, source: 'crm', referenceId: hash('exact synthetic predecessor') };
    const options = {
      sql, transaction, readTemplate, token, crmKey, decisionKey, readCurrent, refreshAuthority: async () => {},
      predecessorReference: () => predecessor,
      readPredecessor: async (operation, expected) => {
        assert.deepEqual(operation, {
          kind: 'receipt', assignmentId: a.intake.assignmentId, runId, leaseId: finishA.leaseId, crmOperationId: finishA.crmOperationId,
        });
        assert.deepEqual(expected, {
          assignmentDigest: hash(a.intake.body.assignment), connectionId: a.pin.connectionId, runId, leaseId: finishA.leaseId,
          crmOperationId: finishA.crmOperationId, resultDigest: finishA.resultDigest,
        });
        return predecessor;
      },
    };
    const invoke = (route, update) =>
      applyDaoAgentUpdate({ enabled: true, route, update, decision: decide(keys, route, update) }, options);
    const first = await submitPrepared(a);
    const runId = first.runId;
    const firstClaim = await invoke(a, requestFor(a, 'claim'));
    const finishA = completion(issueCrmProof, a, firstClaim);
    const completeA = (update = finishA, overrides = {}) =>
      completeDaoAgentChain({ enabled: true, template, first: a, next: b, update, decision: decide(keys, a, update) },
        { ...options, ...overrides });
    const receiptA = { operationId: finishA.operationId, resultDigest: finishA.resultDigest, crmOperationId: finishA.crmOperationId };
    const readA = async () => {
      const [row] = await sql`SELECT revision, document FROM workflow_runs WHERE id=${runId}::uuid`;
      return row;
    };
    const bJobs = () => sql`SELECT run_id,state,attempts FROM workflow_device_jobs WHERE connection_id=${b.pin.connectionId}::uuid`;
    const readTarget = async ({ receipt, next }) => {
      assert.deepEqual(receipt, receiptA);
      assert.deepEqual(next, b);
      return {
        input: structuredClone(second), review: secondReview,
        decision: decide(keys, b, requestFor(b, 'claim', b.intake.assignmentId)),
        crmProof: issueCrmProof({
          kind: 'assignment', connectionId: b.pin.connectionId, assignmentDigest: hash(b.intake.body.assignment),
        }, b.intake.validUntil),
      };
    };
    const tick = (optionsOverride = {}, occurrence = 'scheduled') =>
      tickDaoAgentChain({ enabled: true, occurrence, runId }, { ...options, readTarget, ...optionsOverride });

    await assert.rejects(completeA({ ...finishA, crmProof: 'e30' }), /CRM proof/);
    const wrongA = completion(issueCrmProof, a, firstClaim, { resultDigest: hash('other result') });
    await assert.rejects(completeA({ ...finishA, crmProof: wrongA.crmProof }), /receipt mismatch/);
    await assert.rejects(completeA(finishA, {
      refreshAuthority: async () => { activeTemplate = { ...template, revision: 2 }; },
    }), /template changed during completion/);
    activeTemplate = template;
    await assert.rejects(completeA(finishA, { transaction: rollbackHandoff(transaction) }), /persistence failure/);
    assert.equal((await readA()).document.status, 'running', 'Both completion and handoff roll back');
    assert.equal((await readA()).document.crmCompletionReceipt, undefined);
    assert.deepEqual(await tick(), { state: 'empty' });
    assert.deepEqual(await bJobs(), []);

    // Drop the reply after commit and recover using the original completion ID.
    await completeA();
    const saved = await readA();
    assert.equal(saved.document.daoChain.state, 'pending');
    assert.deepEqual(saved.document.daoChain.next, b);
    assert.deepEqual(saved.document.crmCompletionReceipt, receiptA);
    await assert.rejects(submitPrepared(b), /Assignment, workflow or authority changed/);
    const readBack = await invoke(a, { ...finishA, kind: 'completion' });
    assert.deepEqual(await completeA(), readBack);
    await assert.rejects(completeA({ ...finishA, operationId: randomUUID() }), /original operation changed/);
    assert.equal((await readA()).revision, saved.revision);
    assert.deepEqual(await tick({}, 'manual'), { state: 'ignored' });
    assert.deepEqual(await bJobs(), []);

    const expectHold = async (reason, overrides) => {
      assert.deepEqual(await tick(overrides), { state: 'held', reason, operationId: receiptA.operationId });
      assert.equal((await readA()).document.daoChain.reason, reason);
      assert.deepEqual(await bJobs(), []);
    };
    activeTemplate = { ...template, revision: 2 };
    await expectHold('template-changed');
    const heldRevision = (await readA()).revision;
    await expectHold('template-changed');
    assert.equal((await readA()).revision, heldRevision, 'An unchanged hold does not rewrite the run');
    activeTemplate = template;
    await expectHold('target-expired', { clock: () => b.intake.validUntil });
    await expectHold('target-source-unavailable', { readTarget: async () => { throw new Error('source down'); } });
    await expectHold('predecessor-unverified', { readPredecessor: async () => ({ ...predecessor, referenceId: 'f'.repeat(64) }) });
    const unsupported = structuredClone(b);
    unsupported.intake.body.predecessor = predecessor;
    await assert.rejects(submitPrepared(unsupported), /Invalid assignment payload/);
    const changeTarget = change => async binding => {
      const target = await readTarget(binding);
      change(target);
      return target;
    };
    await expectHold('target-source-changed', {
      readTarget: changeTarget(target => { target.input.currentTask.source = 'other-source'; }),
    });
    await expectHold('target-source-changed', {
      readTarget: changeTarget(target => { target.input.currentTask.taskRevision++; }),
    });
    await expectHold('target-authorization-rejected', {
      readTarget: changeTarget(target => { target.crmProof = finishA.crmProof; }),
    });
    await expectHold('target-authorization-rejected', {
      readTarget: changeTarget(target => { target.decision = decide(keys, a, requestFor(a, 'claim', b.intake.assignmentId)); }),
    });
    await expectHold('target-authorization-rejected', {
      readTarget: changeTarget(target => {
        target.decision = decide(keys, b, requestFor(b, 'claim', b.intake.assignmentId), {
          checkedAt: Date.now() - 10_000, expiresAt: Date.now() - 5_000,
        });
      }),
    });
    current.set(b.routeId, 'revoked');
    await expectHold('target-authorization-rejected');
    current.set(b.routeId, 'active');
    await expectHold('target-authorization-rejected', {
      refreshAuthority: async () => { current.set(b.routeId, 'revoked'); },
    });
    current.set(b.routeId, 'active');
    let revokeSource = false;
    await expectHold('target-source-changed', {
      readPredecessor: async () => { revokeSource = true; return predecessor; },
      readTarget: changeTarget(target => { target.input.approval.revoked = revokeSource; }),
    });
    await sql`UPDATE workflow_devices SET revoked_at=now() WHERE id=${b.pin.connectionId}::uuid`;
    await expectHold('target-device-or-policy-changed');
    await sql`UPDATE workflow_devices SET revoked_at=NULL WHERE id=${b.pin.connectionId}::uuid`;
    await assert.rejects(tick({ transaction: rollbackHandoff(transaction) }), /persistence failure/);
    assert.deepEqual(await bJobs(), [], 'A dispatch interrupted before commit cannot strand a B job');

    // A restarted scheduler needs the durable run ID. It gets no caller-supplied B.
    const restart = JSON.parse(JSON.stringify({ enabled: true, occurrence: 'scheduled', runId }));
    await tickDaoAgentChain(restart, { ...options, readTarget });
    const released = await tickDaoAgentChain(restart, { ...options, readTarget: async () => assert.fail('Duplicate release') });
    assert.deepEqual(released, {
      state: 'dispatched', runId: (await readA()).document.daoChain.targetRunId,
      assignmentId: b.intake.assignmentId, operationId: receiptA.operationId,
    });
    assert.deepEqual(await bJobs(), [{ run_id: released.runId, state: 'queued', attempts: 0 }]);
    assert.deepEqual(await submitPrepared(b), { runId: released.runId, replayed: true });
    assert.deepEqual((await readA()).document.daoChain.predecessor, predecessor);
    await assert.rejects(invoke(a, requestFor(b, 'claim', b.intake.assignmentId)), /recipient/);
    const claimB = await invoke(b, requestFor(b, 'claim', b.intake.assignmentId));
    const finishB = completion(issueCrmProof, b, claimB, { resultDigest: hash('approved B result') });
    const terminal = await invoke(b, finishB);
    assert.deepEqual(await invoke(b, { ...finishB, kind: 'completion' }), terminal);
    assert.deepEqual(await bJobs(), [{ run_id: released.runId, state: 'completed', attempts: 1 }]);
    assert.equal((await sql`SELECT id FROM workflow_runs`).length, 2);
    assert.deepEqual(await tick(), released);
  }, approveTemplate);
  assert.equal(network.mock.callCount(), 0);
});
