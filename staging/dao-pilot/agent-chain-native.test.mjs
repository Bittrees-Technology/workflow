import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import {
  completion, decide, hash, requestFor, reserveDaoSuccessor, withDaoAgentFixture,
} from '../../tests/fixtures/dao-pilot-agents.mjs';
import { applyDaoAgentUpdate } from './agent-assignment-rest.mjs';
import { completeDaoAgentChain, DAO_AGENT_CHAIN_TEMPLATE, tickDaoAgentChain } from './agent-chain.mjs';
import { openDisposableCrm, protectedCrmPredecessor } from './crm-postgres-source.fixture.mjs';
import { openRolesReadiness } from './roles-readiness.fixture.mjs';

const sourceTemplate = { id: DAO_AGENT_CHAIN_TEMPLATE, revision: 1 };
const approveTemplate = source => {
  const { previousRevision, previouslyReady, ready, ...event } = source.event;
  source.event = { ...event, kind: 'template-started', template: sourceTemplate };
  source.approval.template = sourceTemplate;
};
const local = (root, path) => pathToFileURL(resolve(root, path));

async function naturalCycle(service, timerSource) {
  let wakeCount = 0;
  let deadline;
  let nativeTimer;
  const startedAt = Date.now();
  try {
    await new Promise((done, reject) => {
      deadline = setTimeout(() => reject(Error('Native cycle did not settle')), 42_000);
      nativeTimer = runInNewContext(timerSource + '\nassignmentTimer;', {
        setInterval, started: false, startupFixtureBuild: true, assignmentServiceFixture: { natural: true }, stopping: false,
        console: { error(label) { assert.equal(label, 'ASSIGNMENT_NATURAL_TICK'); wakeCount++; } },
        assignments: { tick: () => service.tick().then(done, reject) },
      });
    });
    assert.equal(wakeCount, 1);
    assert.ok(Date.now() - startedAt >= 30_000);
    return Date.now() - startedAt;
  } finally {
    clearInterval(nativeTimer);
    clearTimeout(deadline);
  }
}

test('natural native cycles enforce the predecessor and recover one B after a lost dispatch reply', { timeout: 105_000 }, async t => {
  const { DAO_AI_SOURCE: ai, DAO_CRM_SOURCE: crm } = process.env;
  assert.ok(ai && crm, 'Point DAO_AI_SOURCE and DAO_CRM_SOURCE at the reviewed local fixture sources');
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected outbound request'));
  const [{ AssignmentService }, { Vault }, { immediateTurn }, { crmPredecessorReference, verifyCrmPredecessorReference }] =
    await Promise.all([
      import(local(ai, 'modules/task-sync/assignment-service.ts')),
      import(local(ai, 'modules/storage/vault.ts')),
      import(local(ai, 'modules/models/local-turns.ts')),
      import(local(crm, 'lib/crm-predecessor-reference.mjs')),
    ]);
  const nativeSource = readFileSync(local(ai, 'apps/companion/start.ts'), 'utf8');
  const timer = nativeSource.match(/^const assignmentTimer = setInterval\([\s\S]*?^}, 30000\);/m)?.[0];
  assert.ok(timer, 'Expected the reviewed native assignment timer');
  const postgres = process.env.DAO_COMPOSE_CRM_POSTGRES === '1' ? await openDisposableCrm(crm) : null;
  if (postgres) t.after(() => postgres.close());
  const roles = process.env.DAO_ROLES_SOURCE ? await openRolesReadiness(process.env.DAO_ROLES_SOURCE) : null;
  if (roles) t.after(() => roles.close());
  const aDevice = postgres && generateKeyPairSync('ed25519');
  const firstCredentialId = aDevice && createHash('sha256')
    .update(aDevice.publicKey.export({ type: 'spki', format: 'pem' })).digest('hex');

  await withDaoAgentFixture(async fixture => {
    const { a, b, second, secondReview, sql, submitPrepared, keys, issueCrmProof, crmKey, current } = fixture;
    roles?.bind(b);
    await reserveDaoSuccessor(sql, a, b);
    const deny = () => assert.rejects(submitPrepared(b), /Assignment, workflow or authority changed/);
    await deny();
    const first = await submitPrepared(a);
    const runId = first.runId;
    const template = { ...sourceTemplate, firstRouteId: a.routeId, nextRouteId: b.routeId };
    const options = { ...fixture, readTemplate: async () => template, refreshAuthority: async () => {} };
    const invoke = (route, update) => applyDaoAgentUpdate({
      enabled: true, route, update, decision: decide(keys, route, update),
    }, options);
    const claimA = await invoke(a, requestFor(a, 'claim'));
    const resultA = { summary: 'Synthetic predecessor proof; owner review only.' };
    const completeA = completion(issueCrmProof, a, claimA, { resultDigest: hash(resultA) });
    const jobs = (connection = sql) => connection`SELECT run_id,state,attempts FROM workflow_device_jobs WHERE connection_id=${b.pin.connectionId}::uuid`;
    let activeTransaction;
    let terminalRead;
    const source = postgres && await protectedCrmPredecessor(postgres, a, aDevice, {
      assignmentDigest: hash(a.intake.body.assignment), connectionId: a.pin.connectionId,
      runId, leaseId: claimA.effect.leaseId, crmOperationId: completeA.crmOperationId,
    }, resultA, async () => {
      assert.ok(activeTransaction);
      assert.deepEqual(await jobs(activeTransaction), terminalRead ?? []);
    });
    if (source) {
      assert.equal(source.original.receipt.resultDigest, completeA.resultDigest);
      completeA.crmProof = Buffer.from(JSON.stringify(source.original.envelope)).toString('base64url');
    }
    await completeDaoAgentChain({
      enabled: true, template, first: a, next: b, update: completeA, decision: decide(keys, a, completeA),
    }, options);
    await deny();
    await postgres?.restart();

    let mode = 'wrong-receipt';
    let predecessorReads = 0;
    let rolesMode, inspected;
    const assignment = b.intake.body.assignment;
    const readPredecessor = async (operation, expected) => {
      predecessorReads++;
      assert.deepEqual(operation, {
        kind: 'receipt', assignmentId: a.intake.assignmentId, runId,
        leaseId: claimA.effect.leaseId, crmOperationId: completeA.crmOperationId,
      });
      assert.deepEqual(expected, {
        assignmentDigest: hash(a.intake.body.assignment), connectionId: a.pin.connectionId, runId,
        leaseId: claimA.effect.leaseId, crmOperationId: completeA.crmOperationId, resultDigest: completeA.resultDigest,
      });
      if (source) return source.lookup(operation, mode);
      if (mode === 'revoked-source') return { state: 'held' };
      const fields = mode === 'wrong-receipt' ? { ...expected, resultDigest: hash('other result') } : expected;
      const packet = issueCrmProof({ kind: 'result-receipt', ...fields }, a.intake.validUntil);
      const envelope = JSON.parse(Buffer.from(packet, 'base64url'));
      const at = mode === 'expired' ? envelope.proof.expiresAt : Date.now();
      return verifyCrmPredecessorReference(envelope, expected, crmKey, at);
    };
    const tick = () => tickDaoAgentChain({ enabled: true, occurrence: 'scheduled', runId }, {
      ...options, readPredecessor, predecessorReference: crmPredecessorReference,
      transaction: work => fixture.transaction(async connection => {
        activeTransaction = connection;
        try { return await work(connection); }
        finally { activeTransaction = undefined; }
      }),
      readTarget: async () => {
        if (roles) {
          const change = rolesMode === 'wrong-task' ? { assignment: { ...assignment, taskRevision: assignment.taskRevision + 1 } }
            : rolesMode === 'expired' ? { checkedAt: Date.now() - 2000, expiresAt: Date.now() - 1 } : {};
          try { inspected = await roles.read(change); }
          catch (error) {
            inspected = error;
            throw error;
          }
          if (!inspected.rolesAllowed) throw Error('Readiness inspection held the synthetic recipient');
        }
        const decision = rolesMode === 'substitute-readiness' ? inspected : decide(keys, b, requestFor(b, 'claim', assignment.assignmentId));
        const crmProof = issueCrmProof({
          kind: 'assignment', connectionId: b.pin.connectionId, assignmentDigest: hash(assignment),
        }, b.intake.validUntil);
        return { input: second, review: secondReview, decision, crmProof };
      },
    });
    if (roles) {
      const before = await roles.snapshot();
      const observed = await roles.read();
      assert.deepEqual(await roles.snapshot(), before);
      assert.equal(observed.status, 'roles-scope-current');
      assert.deepEqual({
        principal: observed.principal, credentialId: observed.credentialId, runtimeBindingDigest: observed.runtimeBindingDigest,
        leaseId: observed.leaseId, policyDigest: observed.policyDigest, policyVersion: observed.policyRevision,
      }, Object.fromEntries(['principal', 'credentialId', 'runtimeBindingDigest', 'leaseId', 'policyDigest', 'policyVersion']
        .map(key => [key, b.pin[key]])));
      const { principal, ...assignmentScope } = assignment;
      assert.deepEqual(observed.scope, {
        ...assignmentScope, tenant: b.pin.tenant, workspace: b.pin.workspace, sourceWorkspace: b.pin.workspace,
        connectionId: b.pin.connectionId, project: 'workflow', resource: 'workflow:' + assignment.workflowId,
        action: 'workflow:claim', completeTask: false,
      });
      assert.equal(observed.operation, 'workflow_crm_task');
      assert.equal(observed.parametersDigest, hash({ tool: 'workflow_crm_task', arguments: {
        connectionId: b.pin.connectionId, workflowId: assignment.workflowId, assignmentDigest: hash(assignment),
      } }));
      for (const flag of ['grantsAuthority', 'executionAuthorized', 'credentialPossessionVerified', 'sourceAuthorizationVerified']) {
        assert.equal(observed[flag], false);
      }

      for (rolesMode of ['wrong-task', 'expired', 'revoked', 'substitute-readiness']) {
        if (rolesMode === 'revoked') await roles.revokeCredential(true);
        const substituted = rolesMode === 'substitute-readiness';
        assert.equal((await tick()).reason, substituted ? 'target-authorization-rejected' : 'target-source-unavailable', rolesMode);
        if (substituted) assert.equal(inspected.rolesAllowed, true);
        else if (rolesMode === 'revoked') {
          assert.equal(inspected.status, 'roles-scope-denied');
          await roles.revokeCredential(false);
        } else assert.equal(inspected.status, 503);
        assert.equal(predecessorReads, 0);
        assert.deepEqual(await jobs(), []);
      }
      rolesMode = undefined;
      assert.deepEqual(await roles.snapshot(), before);
    }
    const rejectedModes = source
      ? ['wrong-receipt', 'expired', 'revoked-enrollment', 'uncertain']
      : ['wrong-receipt', 'expired', 'revoked-source'];
    for (mode of rejectedModes) {
      assert.equal((await tick()).reason, 'predecessor-unverified', mode);
      await deny();
      assert.deepEqual(await jobs(), []);
    }
    mode = 'current';
    current.set(b.routeId, 'revoked');
    assert.equal((await tick()).reason, 'target-authorization-rejected');
    current.set(b.routeId, 'active');
    assert.equal(predecessorReads, rejectedModes.length);
    if (source) assert.equal(source.reads, 3, 'Revoked enrollment was held before source read');

    let claimB, written, terminal;
    let losesReply = true;
    let intakeCount = 0;
    const modelDigest = 'a'.repeat(64);
    const validator = { id: 'fixture-review', revision: 'b'.repeat(64) };
    const instruction = 'Supply the synthetic B result.';
    const result = { summary: 'Synthetic B completed.' };
    const runNative = async () => {
      const epoch = randomUUID();
      let brokerFailure;
      const execute = async op => {
        if (op.kind === 'review') {
          const released = await tick();
          assert.equal(released.state, 'dispatched');
          assert.equal(released.operationId, completeA.operationId);
          assert.equal(released.assignmentId, assignment.assignmentId);
          if (losesReply) return Response.json({}, { status: 503 });
          return Response.json({ review: {
            version: 1, epoch, approvedAt: Date.now(), expiresAt: Date.now() + 60_000,
            profileId: 'fixture', modelDigest, validator, assignments: [assignment],
          } });
        }
        assert.equal(op.epoch, epoch);
        if (op.kind === 'authorize') {
          assert.deepEqual(op.binding.assignment, assignment);
          return Response.json({ authorized: true });
        }
        if (op.kind === 'model-admit') {
          assert.deepEqual(op.binding.assignment, assignment);
          const checkedAt = Date.now();
          return Response.json({ authorized: true, checkedAt, expiresAt: checkedAt + 900 });
        }
        if (op.kind === 'validate') {
          assert.deepEqual(op.input.assignment, assignment);
          assert.deepEqual(op.input.result, result);
          assert.equal(op.input.inputDigest, hash(instruction));
          const checkedAt = Date.now();
          return Response.json({ validation: {
            accepted: true, validatorId: validator.id, validatorRevision: validator.revision,
            assignmentDigest: hash(assignment), crmOperationId: op.input.crmOperationId,
            inputDigest: hash(instruction), resultDigest: hash(result), checkedAt, expiresAt: checkedAt + 5000,
          } });
        }
        assert.equal(op.kind, 'assignment');
        const input = op.input;
        assert.equal(input.assignmentId, assignment.assignmentId);
        if (input.kind === 'intake') {
          intakeCount++;
          const existing = await submitPrepared(b);
          assert.equal(existing.replayed, true);
          return Response.json(existing);
        }
        if (input.kind === 'task') return Response.json({ assignment, instruction });
        if (input.kind === 'claim') {
          assert.equal(claimB, undefined);
          claimB = await invoke(b, requestFor(b, 'claim', input.operationId));
          return Response.json(claimB.effect);
        }
        assert.equal(input.runId, claimB.effect.runId);
        assert.equal(input.leaseId, claimB.effect.leaseId);
        if (input.kind === 'write') {
          assert.equal(written, undefined);
          assert.deepEqual(input.result, result);
          written = { operationId: input.crmOperationId, resultDigest: hash(result) };
          return Response.json(written);
        }
        assert.equal(input.crmOperationId, written.operationId);
        if (input.kind === 'receipt') return Response.json(written);
        assert.equal(input.kind, 'complete');
        assert.equal(terminal, undefined);
        assert.equal(input.resultDigest, written.resultDigest);
        terminal = completion(issueCrmProof, b, claimB, {
          operationId: input.operationId, crmOperationId: written.operationId, resultDigest: written.resultDigest,
        });
        return Response.json((await invoke(b, terminal)).effect);
      };
      const service = new AssignmentService({
        path: ':memory:', runnerPath: ':memory:', vault: new Vault(randomBytes(32)),
        runtime: { pin: async () => ({ digest: modelDigest }), generate: async () => JSON.stringify(result) },
        profile: () => ({}), turn: immediateTurn, admission: () => true,
        client: { execute: async op => {
          try { return await execute(op); }
          catch (error) {
            brokerFailure = error;
            throw error;
          }
        } },
      });
      try {
        const elapsedMs = await naturalCycle(service, timer);
        if (brokerFailure) throw brokerFailure;
        return { elapsedMs, status: service.status() };
      } finally { await service.close(); }
    };
    const lost = await runNative();
    assert.equal(lost.status.phase, 'held');
    const [queued] = await jobs();
    assert.deepEqual(await jobs(), [{ run_id: queued.run_id, state: 'queued', attempts: 0 }]);
    assert.equal(intakeCount, 0);
    losesReply = false;
    const recovered = await runNative();
    assert.equal(recovered.status.assignments[0].phase, 'completed', JSON.stringify(recovered.status));
    assert.equal(recovered.status.assignments[0].modelGenerations, 1);
    assert.equal(intakeCount, 1);
    assert.equal(predecessorReads, rejectedModes.length + 1, 'Recovery used the committed dispatch without reauthorizing A');
    assert.deepEqual(await jobs(), [{ run_id: queued.run_id, state: 'completed', attempts: 1 }]);
    const receipt = await invoke(b, { ...terminal, kind: 'completion' });
    assert.deepEqual(receipt.effect, { operationId: terminal.operationId, resultDigest: written.resultDigest });
    if (source) {
      assert.equal(source.reads, 4);
      await source.changeConsent('revoke');
      terminalRead = await jobs();
      activeTransaction = sql;
      assert.deepEqual(await source.lookup({
        kind: 'receipt', assignmentId: a.intake.assignmentId, runId,
        leaseId: claimA.effect.leaseId, crmOperationId: completeA.crmOperationId,
      }, 'revoked-source'), { state: 'held' });
      activeTransaction = undefined;
      assert.equal(source.revoked, 1, 'The CRM handler rejected the revoked consent');
      assert.deepEqual(await jobs(), terminalRead);
      const { rows } = await postgres.pool().query(
        "SELECT (SELECT count(*)::int FROM records WHERE kind='notes') AS notes,(SELECT count(*)::int FROM crm_workflow_result_receipts) AS receipts",
      );
      assert.deepEqual(rows, [{ notes: 1, receipts: 1 }]);
      t.diagnostic(`PostgreSQL ${postgres.version} private socket restarted, one CRM A receipt, ${source.reads} protected reads`);
    }
    if (roles) t.diagnostic(`Pinned Roles verifier performed ${roles.selects} SELECT-only inspections; readiness never supplied execution authority`);
    t.diagnostic(`Two natural cycles (${lost.elapsedMs}ms / ${recovered.elapsedMs}ms), one B job, one terminal receipt`);
    t.diagnostic(JSON.stringify({
      fixtureOnly: true,
      predecessor: { taskId: a.intake.body.assignment.taskId, assignmentId: a.intake.assignmentId,
        runId, crmOperationId: completeA.crmOperationId, completionOperationId: completeA.operationId },
      successor: { taskId: assignment.taskId, assignmentId: assignment.assignmentId, runId: queued.run_id,
        crmOperationId: written.operationId, completionOperationId: terminal.operationId, resultDigest: written.resultDigest },
    }));
  }, approveTemplate, { validForMs: 95_000, crmKeys: postgres?.crm, firstCredentialId, configurePolicy: roles?.configurePolicy });
  assert.equal(network.mock.callCount(), 0);
});
