import { createHash } from 'node:crypto';
import { z } from 'zod';
import { claimCrmAssignment, crmAssignment } from '../../lib/crm-assignment-claim.mjs';
import { completeCrmAssignment } from '../../lib/crm-assignment-lifecycle.mjs';
import { canonical, DECISION_ENDPOINT, verifyDecision } from '../../lib/device-roles-proof.mjs';
import { authorityCte } from '../../lib/storage.mjs';
import { prepareDaoPilotAssignment } from './crm-trigger.mjs';

const uuid = z.uuid();
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const recipient = z.strictObject({
  principal: crmAssignment.shape.principal, connectionId: uuid,
  tenant: z.string().min(1).max(128), workspace: z.string().min(1).max(128),
});
const pinSchema = z.strictObject({
  ...recipient.shape, approvalId: uuid,
  roleId: z.string().regex(/^[a-z][a-z0-9._:-]{0,127}$/),
  credentialId: hex, runtimeBindingDigest: hex, leaseId: uuid, policyVersion: z.int().positive(), policyDigest: hex,
});
const base = { recipient, assignmentId: uuid };
const completionFields = {
  operationId: uuid, runId: uuid, leaseId: uuid, leaseExpiresAt: z.int().positive(),
  crmOperationId: uuid, resultDigest: hex, crmProof: z.string().regex(/^[A-Za-z0-9_-]{1,16384}$/),
};
const updateSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...base, kind: z.literal('claim'), operationId: uuid }),
  z.strictObject({ ...base, kind: z.literal('progress') }),
  z.strictObject({ ...base, ...completionFields, kind: z.literal('complete') }),
  z.strictObject({ ...base, ...completionFields, kind: z.literal('completion') }),
]);
const deny = message => Object.assign(new Error(message), { status: 403 });
const routeDigest = (namespace, assignment, pin, validUntil) => digest({ namespace, assignment, pin, validUntil });

// Both inputs are owned by the staging source: the Ready proposal and its
// separately reviewed Roles binding. Neither input is supplied by a worker.
export function prepareDaoAgentRoute({ enabled = false, input, review } = {}, asOf) {
  if (enabled !== true) return { disposition: 'disabled' };
  const ready = prepareDaoPilotAssignment(input, asOf);
  if (ready.disposition !== 'ready') return ready;
  const pin = pinSchema.parse(review);
  const assignment = ready.intake.body.assignment;
  if (pin.approvalId !== ready.approvalId || pin.principal !== assignment.principal
      || pin.connectionId !== ready.intake.connectionId || pin.tenant !== input.scope.tenant
      || pin.workspace !== input.scope.workspaceId) {
    return { disposition: 'held', reason: 'agent-review-mismatch' };
  }
  const routeId = routeDigest(ready.namespace, assignment, pin, ready.intake.validUntil);
  return { ...ready, pin, routeId };
}

export function exactDaoAgentAssignment(route) {
  const { pin, routeId, intake } = route;
  const { assignment } = intake.body;
  if (route.disposition !== 'ready' || intake.assignmentId !== assignment.assignmentId
      || intake.connectionId !== pin.connectionId || assignment.principal !== pin.principal
      || routeId !== routeDigest(route.namespace, assignment, pin, intake.validUntil)) {
    throw deny('Reviewed application binding changed.');
  }
  return assignment;
}

export async function requireDaoAgentDecision(route, decision, { action, operationId, parameters }, {
  sql, readCurrent, decisionKey, clock = Date.now,
}) {
  const assignment = exactDaoAgentAssignment(route);
  const { pin, routeId, intake } = route;
  const request = decision?.decision?.request;
  let signed;
  try { signed = verifyDecision(decision, request, decisionKey, clock()); }
  catch { throw deny('Current signed Roles decision required.'); }
  if (!signed.allowed || signed.policyVersion !== pin.policyVersion || signed.policyDigest !== pin.policyDigest
      || signed.leaseId !== pin.leaseId || request.leaseId !== pin.leaseId || request.delegationId !== null
      || request.version !== 1 || request.source !== 'mcp.bittrees.org' || request.audience !== DECISION_ENDPOINT
      || request.principal !== pin.principal || request.credentialId !== pin.credentialId
      || request.runtimeBindingDigest !== pin.runtimeBindingDigest || request.tenant !== pin.tenant
      || request.workspace !== pin.workspace || request.project !== 'workflow' || request.stage !== 'execute'
      || request.resource !== 'workflow:' + assignment.workflowId || request.operationId !== operationId
      || request.action !== action || request.parametersDigest !== digest(parameters)) {
    throw deny('Roles decision does not match the reviewed agent, policy or operation.');
  }
  const current = await readCurrent(routeId, sql);
  if (current?.routeId !== routeId || current.state !== 'active'
      || current.policyVersion !== pin.policyVersion || current.policyDigest !== pin.policyDigest
      || clock() >= Math.min(intake.validUntil, signed.expiresAt)) {
    throw deny('Current application binding is held, changed or expired.');
  }
}

// Local, default-off dispatcher for a server-owned route. readCurrent reads
// the exact reviewed application binding afresh, including its pause/revocation
// state. It is separate from signed Roles authority and creates no grant.
export async function applyDaoAgentUpdate({ enabled = false, route, update, decision } = {}, {
  sql, readCurrent, token, crmKey, decisionKey, refreshAuthority, clock = Date.now,
} = {}) {
  if (enabled !== true) return { disposition: 'disabled' };
  const message = updateSchema.parse(update);
  const { pin, routeId } = route;
  const assignment = exactDaoAgentAssignment(route);
  const destination = recipient.parse(Object.fromEntries(Object.keys(recipient.shape).map(key => [key, pin[key]])));
  if (message.assignmentId !== assignment.assignmentId || canonical(message.recipient) !== canonical(destination)) {
    throw deny('Assignment recipient does not match the reviewed agent.');
  }
  const assignmentDigest = digest(assignment);
  const progress = message.kind === 'progress';
  const claim = message.kind === 'claim';
  const completion = !claim && !progress;
  const method = message.kind === 'completion' ? 'GET' : 'PUT';
  const operationId = progress ? null : message.operationId;
  const connectionId = pin.connectionId;
  const args = { connectionId, workflowId: assignment.workflowId, assignmentDigest };
  const parameters = completion
    ? { tool: 'workflow_crm_completion', arguments: {
        runId: message.runId, operationId, method, connectionId, assignmentDigest,
        leaseId: message.leaseId, crmOperationId: message.crmOperationId, resultDigest: message.resultDigest,
      } }
    : progress
      ? { tool: 'workflow_crm_task', arguments: args }
      : { tool: 'workflow_claim', arguments: { ...args, operationId } };

  const requireCurrent = () => requireDaoAgentDecision(route, decision, {
    action: completion ? 'workflow:complete' : 'workflow:claim', operationId, parameters,
  }, { sql, readCurrent, decisionKey, clock });
  await requireCurrent(); // Receive boundary.
  const options = { token, crmKey, decisionKey, now: clock(), refreshAuthority: async owner => {
    await refreshAuthority(owner);
    await requireCurrent(); // Protected action boundary, before the existing SQL source checks.
  } };
  const headers = {
    authorization: 'Bearer ' + token, 'idempotency-key': operationId,
    'x-bittrees-connection-id': connectionId,
    'x-bittrees-roles-decision': Buffer.from(JSON.stringify(decision)).toString('base64url'),
  };

  if (progress) {
    // Scoped projection of the existing assigned run, not a workflow mutation.
    const [device] = await sql`SELECT owner FROM workflow_devices WHERE id=${connectionId}::uuid`;
    if (!device) throw deny('Current assigned run is unavailable.');
    await options.refreshAuthority(device.owner);
    const rows = await sql.query(`WITH ${authorityCte}
      SELECT r.id, r.revision, r.document->>'status' AS status, j.state AS job_state, j.claim_operation
      FROM workflow_runs r JOIN workflow_device_jobs j ON j.run_id=r.id
      JOIN workflow_definitions w ON w.id=r.workflow_id JOIN workflow_devices d ON d.id=j.connection_id
      CROSS JOIN authority a
      WHERE r.operation_id=$4::uuid AND r.workflow_id=$3 AND r.actor=$1
        AND r.document->>'crmAssignmentDigest'=$5
        AND j.connection_id=$6::uuid AND d.principal=$7 AND d.owner=$1 AND d.workflow_id=$3
        AND d.tenant=$8 AND d.workspace=$9
        AND d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at>clock_timestamp()) AND j.step_index=0
        AND w.status='active' AND w.revision=$10
        AND a.expires_at>clock_timestamp() AND a.digest=$11`,
    [device.owner, 'workflow.execute', assignment.workflowId, assignment.assignmentId, assignmentDigest,
      connectionId, pin.principal, pin.tenant, pin.workspace, assignment.workflowRevision, pin.policyDigest]);
    if (rows.length !== 1) throw deny('Current assigned run is unavailable.');
    const { id: runId, revision, status, job_state: jobState, claim_operation: originalClaimId } = rows[0];
    const effect = { runId, revision, status, jobState, originalClaimId };
    return { disposition: 'confirmed', updateId: digest({ routeId, kind: 'progress', effect }), effect };
  }
  const effect = claim
    ? await claimCrmAssignment(sql, assignment.assignmentId, headers, { assignment }, options)
    : await completeCrmAssignment(sql, message.runId, operationId, method,
        { ...headers, 'x-bittrees-crm-proof': message.crmProof },
        { assignment, claim: { assignmentDigest, runId: message.runId, leaseId: message.leaseId, expiresAt: message.leaseExpiresAt },
          crmOperationId: message.crmOperationId, resultDigest: message.resultDigest }, options);
  return {
    disposition: 'confirmed', operationId,
    updateId: digest({ routeId, kind: claim ? 'claim' : 'complete', operationId }),
    provenance: { assignmentId: assignment.assignmentId, principal: pin.principal, connectionId, roleId: pin.roleId,
      leaseId: pin.leaseId, policyVersion: pin.policyVersion, policyDigest: pin.policyDigest },
    effect,
  };
}
