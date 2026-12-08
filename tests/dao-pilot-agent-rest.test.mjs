import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import test from 'node:test';
import { grantDevice } from '../lib/device-worker.mjs';
import { canonical, DECISION_ENDPOINT, decisionMessage } from '../lib/device-roles-proof.mjs';
import { applyDaoAgentUpdate, prepareDaoAgentRoute } from '../staging/dao-pilot/agent-assignment-rest.mjs';
import { withDaoIntakeFixture } from './fixtures/dao-pilot-intake.mjs';

const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const recipient = route => {
  const { principal, connectionId, tenant, workspace } = route.pin;
  return { principal, connectionId, tenant, workspace };
};
const requestFor = (route, kind, operationId = randomUUID()) => ({
  kind, assignmentId: route.intake.assignmentId, recipient: recipient(route),
  ...(kind === 'progress' ? {} : { operationId }),
});

function decide(keys, route, update, changes = {}) {
  const { pin } = route;
  const assignment = route.intake.body.assignment;
  const base = { connectionId: pin.connectionId, workflowId: assignment.workflowId, assignmentDigest: hash(assignment) };
  const complete = ['complete', 'completion'].includes(update.kind);
  const parameters = complete
    ? { tool: 'workflow_crm_completion', arguments: {
        runId: update.runId, operationId: update.operationId, method: update.kind === 'complete' ? 'PUT' : 'GET',
        connectionId: pin.connectionId, assignmentDigest: hash(assignment), leaseId: update.leaseId,
        crmOperationId: update.crmOperationId, resultDigest: update.resultDigest,
      } }
    : update.kind === 'claim'
      ? { tool: 'workflow_claim', arguments: { ...base, operationId: update.operationId } }
      : { tool: 'workflow_crm_task', arguments: base };
  const checkedAt = Date.now();
  const request = {
    version: 1, source: 'mcp.bittrees.org', audience: DECISION_ENDPOINT, requestId: randomUUID(),
    principal: pin.principal, credentialId: pin.credentialId, runtimeBindingDigest: pin.runtimeBindingDigest,
    leaseId: pin.leaseId, delegationId: null, tenant: pin.tenant, workspace: pin.workspace,
    project: 'workflow', resource: 'workflow:' + assignment.workflowId,
    action: complete ? 'workflow:complete' : 'workflow:claim', stage: 'execute',
    operationId: update.operationId ?? null, parametersDigest: hash(parameters), issuedAt: checkedAt,
  };
  const decision = {
    version: 1, issuer: 'https://roles.bittrees.org', audience: 'https://mcp.bittrees.org',
    request, allowed: true, requiresSourceAuthorization: true, checkedAt, expiresAt: checkedAt + 5000,
    policyVersion: pin.policyVersion, policyDigest: pin.policyDigest, leaseId: pin.leaseId, ...changes,
  };
  return { decision, signature: sign(null, Buffer.from(decisionMessage(decision)), keys.privateKey).toString('base64') };
}

test('default-off scoped Workflow seam pins two agents and rechecks independent source authority', async t => {
  assert.deepEqual(prepareDaoAgentRoute(), { disposition: 'disabled' });
  assert.deepEqual(await applyDaoAgentUpdate(), { disposition: 'disabled' });
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected outbound request'));
  await withDaoIntakeFixture(async ({ source, submitPrepared, sql, now, owner, token, crmKey, issueCrmProof }) => {
    const second = structuredClone(source);
    const secondRecipient = {
      principal: 'agent:' + randomUUID(), connectionId: randomUUID(),
      workflowId: 'staged-dao-pilot-second', workspaceId: randomUUID(),
    };
    const secondSource = { taskId: randomUUID(), projectId: randomUUID(), workspaceId: secondRecipient.workspaceId };
    Object.assign(second.scope, secondRecipient, { projectId: secondSource.projectId });
    Object.assign(second.event, secondSource, { eventId: randomUUID() });
    Object.assign(second.currentTask, secondSource);
    Object.assign(second.approval, secondRecipient, secondSource, { id: randomUUID() });
    const [existingPolicy] = await sql`SELECT document FROM roles_authority_policies WHERE digest='fixture-policy'`;
    const policy = existingPolicy.document;
    policy.roles.push({ id: 'fixture-second', scope: 'workflow', authentication: 'wallet', actions: ['workflow.execute'] });
    policy.grants.push({ role: 'fixture-second', principal: owner, resources: [second.scope.workflowId], expiresAt: second.scope.expiresAt });
    const policyDigest = hash(policy);
    await sql`INSERT INTO roles_authority_policies VALUES (${policyDigest}, ${policy}::jsonb)`;
    await sql`UPDATE roles_authority_head SET digest=${policyDigest}`;
    const workflow = {
      name: 'Isolated sibling', adapter: 'local-ai',
      steps: [{ title: 'Review sibling task', description: 'Read only the assigned sibling task.' }],
    };
    await sql`INSERT INTO workflow_definitions (id,document) VALUES (${second.scope.workflowId}, ${workflow}::jsonb)`;
    await grantDevice(sql, owner, {
      id: second.scope.connectionId, principal: second.scope.principal, workflowId: second.scope.workflowId,
      tenant: second.scope.tenant, workspace: second.scope.workspaceId, label: 'Fixture sibling',
      expiresAt: second.scope.expiresAt, confirmed: true,
    });

    const review = (input, roleId) => ({
      roleId, approvalId: input.approval.id, principal: input.scope.principal,
      connectionId: input.scope.connectionId, tenant: input.scope.tenant, workspace: input.scope.workspaceId,
      policyVersion: 1, policyDigest, leaseId: randomUUID(), credentialId: hash('key:' + roleId),
      runtimeBindingDigest: hash('runtime:' + roleId),
    });
    const firstReview = review(source, 'fixture-executor');
    const secondReview = review(second, 'fixture-second');
    const bind = (input, roleReview) => prepareDaoAgentRoute({ enabled: true, input, review: roleReview }, now);
    const a = bind(source, firstReview);
    const b = bind(second, secondReview);
    assert.equal(a.disposition, 'ready');
    assert.equal(b.disposition, 'ready');
    assert.equal(bind(source, secondReview).reason, 'agent-review-mismatch');
    assert.notEqual(a.pin.principal, b.pin.principal);
    assert.notEqual(a.pin.roleId, b.pin.roleId);
    const aRun = await submitPrepared(a);
    const bRun = await submitPrepared(b);
    assert.deepEqual(await submitPrepared(a), { runId: aRun.runId, replayed: true });

    const keys = generateKeyPairSync('ed25519');
    const decisions = keys.publicKey.export({ type: 'spki', format: 'pem' });
    const current = new Map([[a.routeId, 'active'], [b.routeId, 'active']]);
    const readCurrent = async routeId => {
      const [head] = await sql`SELECT revision,digest FROM roles_authority_head WHERE singleton=true`;
      return { routeId, state: current.get(routeId), policyVersion: head.revision, policyDigest: head.digest };
    };
    const invoke = (route, update, { decision = decide(keys, route, update), refreshAuthority = async () => {} } = {}) =>
      applyDaoAgentUpdate({ enabled: true, route, update, decision }, {
        sql, token, crmKey, decisionKey: decisions, readCurrent, refreshAuthority,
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

    function completion(route, claimReceipt, changes = {}) {
      const message = {
        ...requestFor(route, 'complete'), runId: claimReceipt.effect.runId,
        leaseId: claimReceipt.effect.leaseId, leaseExpiresAt: claimReceipt.effect.expiresAt,
        crmOperationId: randomUUID(), resultDigest: hash('independently reviewed fixture note'), ...changes,
      };
      message.crmProof = issueCrmProof({
        kind: 'result-receipt', runId: message.runId, leaseId: message.leaseId,
        connectionId: route.pin.connectionId, assignmentDigest: hash(route.intake.body.assignment),
        crmOperationId: message.crmOperationId, resultDigest: message.resultDigest,
      }, route.intake.validUntil);
      return message;
    }

    const finish = completion(b, claimB);
    await assert.rejects(invoke(b, { ...finish, crmProof: 'e30' }), /CRM proof/);
    const wrongSourceResult = completion(b, claimB, { resultDigest: hash('other source result') });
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
    const conflicting = completion(b, claimB, { operationId: finish.operationId, resultDigest: hash('conflicting note') });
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
