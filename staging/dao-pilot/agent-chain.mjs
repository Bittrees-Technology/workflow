import { createHash } from 'node:crypto';
import { z } from 'zod';
import { intakeCrmAssignment } from '../../lib/crm-assignment-lifecycle.mjs';
import { canonical } from '../../lib/device-roles-proof.mjs';
import {
  applyDaoAgentUpdate, exactDaoAgentAssignment, prepareDaoAgentRoute, requireDaoAgentDecision,
} from './agent-assignment-rest.mjs';

export const DAO_AGENT_CHAIN_TEMPLATE = 'a53ccad0-d8ab-4ce0-95bb-0bffc8840969';
const templateSchema = z.strictObject({
  id: z.literal(DAO_AGENT_CHAIN_TEMPLATE),
  revision: z.int().positive(),
  firstRouteId: z.string().regex(/^[a-f0-9]{64}$/),
  nextRouteId: z.string().regex(/^[a-f0-9]{64}$/),
});
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const same = (left, right) => left != null && right != null && canonical(left) === canonical(right);
const conflict = message => Object.assign(new Error(message), { status: 409 });

async function lockRun(sql, runId) {
  const [run] = await sql`SELECT r.document->'crmCompletionReceipt' AS receipt,
    r.document->'daoChain' AS handoff, r.document->>'status' AS status,
    r.operation_id AS assignment_id, r.document->>'crmAssignmentDigest' AS assignment_digest,
    j.connection_id,j.lease_id
    FROM workflow_runs r LEFT JOIN workflow_device_jobs j ON j.run_id=r.id AND j.step_index=0 AND j.state='completed'
    WHERE r.id=${runId}::uuid FOR UPDATE OF r`;
  return run;
}

async function saveHandoff(sql, runId, handoff) {
  await sql`UPDATE workflow_runs
    SET document=jsonb_set(document,'{daoChain}',${handoff}::jsonb),revision=revision+1,updated_at=clock_timestamp()
    WHERE id=${runId}::uuid`;
  return handoff;
}

// The template and routes come from reviewed server-side custody. The worker
// supplies only the ordinary completion request and its source/Role proofs.
export async function completeDaoAgentChain({ enabled = false, template, first, next, update, decision } = {}, options = {}) {
  if (enabled !== true) return { state: 'disabled' };
  const approved = templateSchema.parse(template);
  const from = exactDaoAgentAssignment(first);
  const to = exactDaoAgentAssignment(next);
  if (update.kind !== 'complete' || approved.firstRouteId !== first.routeId || approved.nextRouteId !== next.routeId
      || from.assignmentId === to.assignmentId || first.pin.principal === next.pin.principal
      || first.pin.connectionId === next.pin.connectionId || first.pin.tenant !== next.pin.tenant) {
    throw conflict('Exact two-agent template required.');
  }
  const { transaction, readTemplate, clock = Date.now } = options;
  return transaction(async sql => {
    const run = await lockRun(sql, update.runId);
    if (!run) throw conflict('Initial assignment is unavailable.');
    const previous = run.handoff;
    if (previous
        ? !same(previous.template, approved) || previous.receipt.operationId !== update.operationId
        : !same(await readTemplate(approved.id, sql), approved) || clock() >= next.intake.validUntil) {
      throw conflict('Approved template or original operation changed.');
    }
    if (!previous) {
      const marker = { assignmentId: from.assignmentId, targetRouteId: next.routeId };
      const [reserved] = await sql`SELECT id FROM workflow_definitions WHERE id=${to.workflowId}
        AND document->'daoPredecessor'=${marker}::jsonb FOR SHARE`;
      if (!reserved) throw conflict('Approved successor was not reserved before completion.');
    }

    const confirmed = await applyDaoAgentUpdate({ enabled: true, route: first, update, decision }, {
      ...options, sql, refreshAuthority: owner => options.refreshAuthority(owner, sql),
    });
    const receipt = { ...confirmed.effect, crmOperationId: update.crmOperationId };
    if (previous) {
      if (!same(previous.receipt, receipt) || !same(run.receipt, receipt)) throw conflict('Original completion changed.');
      return confirmed;
    }
    if (run.receipt) throw conflict('Initial assignment already completed outside this template.');
    if (!same(await readTemplate(approved.id, sql), approved) || clock() >= next.intake.validUntil) {
      throw conflict('Approved template changed during completion.');
    }
    await saveHandoff(sql, update.runId, {
      state: 'pending', template: approved, receipt, next,
    });
    return confirmed;
  });
}

// Called only by the staging scheduler with a known A run ID. It uses the
// stored handoff after a restart. No worker can supply or replace B here.
export async function tickDaoAgentChain({ enabled = false, occurrence, runId } = {}, options = {}) {
  if (enabled !== true) return { state: 'disabled' };
  if (occurrence !== 'scheduled') return { state: 'ignored' };
  const { transaction, readTemplate, readTarget, readPredecessor, predecessorReference,
    token, crmKey, refreshAuthority, clock = Date.now } = options;
  return transaction(async sql => {
    const run = await lockRun(sql, runId);
    const handoff = run?.handoff;
    if (!handoff) return { state: 'empty' };
    const { template, receipt, next } = handoff;
    const hold = async reason => {
      if (handoff.state !== 'held' || handoff.reason !== reason) {
        await saveHandoff(sql, runId, { ...handoff, state: 'held', reason });
      }
      return { state: 'held', reason, operationId: receipt.operationId };
    };
    if (run.status !== 'completed' || !same(run.receipt, receipt)) {
      if (handoff.state === 'dispatched') throw conflict('Committed receipt changed after dispatch.');
      return hold('initial-receipt-changed');
    }
    const expected = {
      assignmentDigest: run.assignment_digest, connectionId: run.connection_id, runId, leaseId: run.lease_id,
      crmOperationId: receipt.crmOperationId, resultDigest: receipt.resultDigest,
    };
    if (handoff.state === 'dispatched') {
      if (!same(handoff.predecessor, predecessorReference(expected))) {
        throw conflict('Committed predecessor reference changed.');
      }
      return { state: 'dispatched', runId: handoff.targetRunId, assignmentId: next.intake.assignmentId, operationId: receipt.operationId };
    }

    let activeTemplate;
    try { activeTemplate = await readTemplate(template.id, sql); }
    catch { return hold('template-unavailable'); }
    if (!same(activeTemplate, template) || template.nextRouteId !== next.routeId) return hold('template-changed');
    if (clock() >= next.intake.validUntil) return hold('target-expired');
    let targetFailure;
    const readReviewedTarget = async () => {
      let candidate;
      try { candidate = await readTarget({ template, receipt, next }, sql); }
      catch {
        targetFailure = 'target-source-unavailable';
        throw conflict('Current target source is unavailable.');
      }
      try {
        const event = candidate.input.event;
        const fresh = prepareDaoAgentRoute({ enabled: true, input: candidate.input, review: candidate.review }, new Date(clock()).toISOString());
        if (event.kind === 'template-started' && event.template.id === template.id
            && event.template.revision === template.revision && fresh.routeId === next.routeId) return candidate;
      } catch {
        // A malformed source projection cannot confirm the exact revision.
      }
      targetFailure = 'target-source-changed';
      throw conflict('Current target source does not confirm the approval.');
    };

    const assignment = exactDaoAgentAssignment(next);
    const { pin } = next;
    const parameters = { tool: 'workflow_claim', arguments: {
      connectionId: pin.connectionId, workflowId: assignment.workflowId,
      operationId: assignment.assignmentId, assignmentDigest: digest(assignment),
    } };
    const checkRoles = decision => requireDaoAgentDecision(next, decision, {
      action: 'workflow:claim', operationId: assignment.assignmentId, parameters,
    }, { ...options, sql });

    let released, predecessor;
    try {
      const target = await readReviewedTarget();
      await checkRoles(target.decision);
      const [device] = await sql`SELECT d.id FROM workflow_devices d CROSS JOIN roles_authority_head h
        WHERE d.id=${pin.connectionId}::uuid AND d.principal=${pin.principal} AND d.tenant=${pin.tenant}
          AND d.workspace=${pin.workspace} AND d.workflow_id=${assignment.workflowId} AND d.revoked_at IS NULL
          AND h.singleton AND h.revision=${pin.policyVersion} AND h.digest=${pin.policyDigest}
        FOR SHARE OF d,h`;
      if (!device) return hold('target-device-or-policy-changed');
      released = await intakeCrmAssignment(sql, assignment.assignmentId, {
        authorization: 'Bearer ' + token, 'x-bittrees-crm-proof': target.crmProof,
      }, next.intake.body, { token, crmKey, now: clock(), predecessorRunId: runId, refreshAuthority: async owner => {
        await refreshAuthority(owner, sql);
        await checkRoles(target.decision);
        try {
          const current = await readPredecessor({
            kind: 'receipt', assignmentId: run.assignment_id, runId, leaseId: run.lease_id, crmOperationId: receipt.crmOperationId,
          }, expected);
          if (same(current, predecessorReference(expected))) predecessor = current;
        } catch {
          // Source failure or inexact proof cannot authorize successor intake.
        }
        if (!predecessor) {
          targetFailure = 'predecessor-unverified';
          throw conflict('Original CRM predecessor could not be verified.');
        }
        if (!same(await readTemplate(template.id, sql), template)) throw conflict('Approved template changed.');
        await readReviewedTarget();
        await checkRoles(target.decision);
      } });
    } catch (error) {
      if (error.status === 403 || error.status === 409) return hold(targetFailure ?? 'target-authorization-rejected');
      throw error;
    }
    if (released.replayed) return hold('target-previously-queued');
    await saveHandoff(sql, runId, { state: 'dispatched', template, receipt, next, predecessor, targetRunId: released.runId });
    return { state: 'dispatched', runId: released.runId, assignmentId: assignment.assignmentId, operationId: receipt.operationId };
  });
}
