import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { grantDevice } from '../../lib/device-worker.mjs';
import { canonical, DECISION_ENDPOINT, decisionMessage } from '../../lib/device-roles-proof.mjs';
import { prepareDaoAgentRoute } from '../../staging/dao-pilot/agent-assignment-rest.mjs';
import { withDaoIntakeFixture } from './dao-pilot-intake.mjs';

export async function reserveDaoSuccessor(sql, first, next) {
  const marker = { assignmentId: first.intake.assignmentId, targetRouteId: next.routeId };
  await sql`UPDATE workflow_definitions SET document=jsonb_set(document,'{daoPredecessor}',${marker}::jsonb)
    WHERE id=${next.intake.body.assignment.workflowId}`;
}

export const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
export const recipient = route => {
  const { principal, connectionId, tenant, workspace } = route.pin;
  return { principal, connectionId, tenant, workspace };
};
export const requestFor = (route, kind, operationId = randomUUID()) => ({
  kind, assignmentId: route.intake.assignmentId, recipient: recipient(route),
  ...(kind === 'progress' ? {} : { operationId }),
});

export function decide(keys, route, update, changes = {}) {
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

export function completion(issuer, route, claimReceipt, changes = {}) {
  const message = {
    ...requestFor(route, 'complete'), runId: claimReceipt.effect.runId,
    leaseId: claimReceipt.effect.leaseId, leaseExpiresAt: claimReceipt.effect.expiresAt,
    crmOperationId: randomUUID(), resultDigest: hash('independently reviewed fixture note'), ...changes,
  };
  message.crmProof = issuer({
    kind: 'result-receipt', runId: message.runId, leaseId: message.leaseId,
    connectionId: route.pin.connectionId, assignmentDigest: hash(route.intake.body.assignment),
    crmOperationId: message.crmOperationId, resultDigest: message.resultDigest,
  }, route.intake.validUntil);
  return message;
}

export function withDaoAgentFixture(run, configureTarget = () => {}, fixtureOptions) {
  return withDaoIntakeFixture(async fixture => {
    const { source, sql, now, owner } = fixture;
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
    configureTarget(second);
    const [existingPolicy] = await sql`SELECT document FROM roles_authority_policies WHERE digest='fixture-policy'`;
    let policy = existingPolicy.document;
    policy.roles.push({ id: 'fixture-second', scope: 'workflow', authentication: 'wallet', actions: ['workflow.execute'] });
    policy.grants.push({ role: 'fixture-second', principal: owner, resources: [second.scope.workflowId], expiresAt: second.scope.expiresAt });
    const review = (input, roleId) => ({
      roleId, approvalId: input.approval.id, principal: input.scope.principal,
      connectionId: input.scope.connectionId, tenant: input.scope.tenant, workspace: input.scope.workspaceId,
      policyVersion: 1, leaseId: randomUUID(),
      credentialId: roleId === 'fixture-executor' && fixtureOptions?.firstCredentialId
        ? fixtureOptions.firstCredentialId : hash('key:' + roleId),
      runtimeBindingDigest: hash('runtime:' + roleId),
    });
    const firstReview = review(source, 'fixture-executor');
    const secondReview = review(second, 'fixture-second');
    let policyDigest;
    if (fixtureOptions?.configurePolicy) {
      ({ policy, policyDigest } = await fixtureOptions.configurePolicy({ policy, owner, now, second, secondReview }));
    } else policyDigest = hash(policy);
    firstReview.policyDigest = secondReview.policyDigest = policyDigest;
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
    const bind = (input, roleReview) => prepareDaoAgentRoute({ enabled: true, input, review: roleReview }, now);
    const a = bind(source, firstReview);
    const b = bind(second, secondReview);
    const keys = generateKeyPairSync('ed25519');
    const decisionKey = keys.publicKey.export({ type: 'spki', format: 'pem' });
    const current = new Map([[a.routeId, 'active'], [b.routeId, 'active']]);
    const readCurrent = async (routeId, connection = sql) => {
      const [head] = await connection`SELECT revision,digest FROM roles_authority_head WHERE singleton=true`;
      return { routeId, state: current.get(routeId), policyVersion: head.revision, policyDigest: head.digest };
    };
    return run({ ...fixture, a, b, bind, second, secondReview, policyDigest, keys, decisionKey, current, readCurrent });
  }, fixtureOptions);
}
