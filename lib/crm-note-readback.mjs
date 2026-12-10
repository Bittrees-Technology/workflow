import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { crmAssignment } from './crm-assignment-claim.mjs';
import { crmAssignmentLifecycleEnabled } from './crm-assignment-lifecycle.mjs';
import { canonical, DECISION_ENDPOINT, verifyDecision } from './device-roles-proof.mjs';
import { authorityCte } from './storage.mjs';

const bodySchema = z.strictObject({
  version: z.literal(1), connectionId: z.uuid(), assignment: crmAssignment,
  originalRunId: z.uuid(), originalRunRevision: z.int().positive(),
  destination: z.literal('crm-task-note-only'),
});
const purposes = { paused: 'workflow_crm_paused_note_readback', committed: 'workflow_crm_task' };
const hex = z.string().regex(/^[0-9a-f]{64}$/);
const policyRevision = z.int().positive();
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const denied = () => Object.assign(new Error('Current exact CRM note readback is unavailable.'), { status: 403 });
export const crmNoteReadbackEnabled = (env = process.env) =>
  env.WORKFLOW_CRM_NOTE_READBACK_ENABLED === '1' && crmAssignmentLifecycleEnabled(env);

export function authorizeCrmNoteReadback(phase, runId, headers, raw, { token, decisionKey, clock = Date.now }) {
  const given = Buffer.from(typeof headers.authorization === 'string' ? headers.authorization : '');
  const expected = Buffer.from('Bearer ' + (token ?? ''));
  if (!token || token.length < 32 || given.length !== expected.length || !timingSafeEqual(given, expected) ||
      Object.hasOwn(headers, 'cookie') || Object.hasOwn(headers, 'origin')) throw denied();
  try {
    const input = typeof raw === 'string' ? raw : JSON.stringify(raw);
    if (!input || Buffer.byteLength(input) > 8000 || !Object.hasOwn(purposes, phase)) throw denied();
    const body = bodySchema.parse(JSON.parse(input));
    if (runId !== body.originalRunId) throw denied();
    const encoded = headers['x-bittrees-roles-decision'];
    if (typeof encoded !== 'string' || !/^[A-Za-z0-9_-]{1,16384}$/.test(encoded)) throw denied();
    const envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(encoded, 'base64url')));
    const request = envelope?.decision?.request;
    const now = clock();
    const decision = verifyDecision(envelope, request, decisionKey, now);
    const { assignment, connectionId } = body;
    const assignmentDigest = digest(assignment);
    if (!decision.allowed || decision.expiresAt <= decision.checkedAt ||
        !policyRevision.safeParse(decision.policyVersion).success || !hex.safeParse(decision.policyDigest).success ||
        request.version !== 1 || request.source !== 'mcp.bittrees.org' || request.audience !== DECISION_ENDPOINT ||
        !z.uuid().safeParse(request.requestId).success || request.delegationId !== null ||
        !z.uuid().safeParse(request.leaseId).success || decision.leaseId !== request.leaseId ||
        !hex.safeParse(request.credentialId).success || !hex.safeParse(request.runtimeBindingDigest).success ||
        !z.uuid().safeParse(request.workspace).success || typeof request.tenant !== 'string' || !request.tenant || request.tenant.length > 128 ||
        !Number.isSafeInteger(request.issuedAt) || request.issuedAt > now + 1000 || request.issuedAt < now - 15000 ||
        request.stage !== 'execute' || request.project !== 'workflow' || request.resource !== 'workflow:' + assignment.workflowId ||
        request.action !== 'workflow:claim' || request.principal !== assignment.principal || request.operationId !== assignment.assignmentId ||
        request.parametersDigest !== digest({ tool: purposes[phase], arguments: { connectionId, workflowId: assignment.workflowId, assignmentDigest } })) {
      throw denied();
    }
    return { body, assignmentDigest, request, decision };
  } catch { throw denied(); }
}

export async function readCrmNoteReview(sql, phase, authorized, { clock = Date.now, expectedOwner, deadline } = {}) {
  const { body, assignmentDigest, request, decision } = authorized;
  const { assignment, connectionId } = body;
  const [device] = await sql`SELECT owner FROM workflow_devices WHERE id=${connectionId}::uuid`;
  if (!device || (expectedOwner !== undefined && device.owner !== expectedOwner)) throw denied();
  const [row] = await sql.query(`WITH ${authorityCte}, exact_review AS (
    SELECT n.run_id,n.run_revision,n.workflow_id,n.workflow_revision,n.task_id,n.task_revision,n.project_id,n.connection_id,
      n.principal,n.tenant,n.workspace,n.credential_id,n.runtime_digest,n.runtime_lease_id,n.crm_owner_id,n.queued_at,
      n.queued_policy_digest,n.queued_policy_revision,r.actor,r.operation_id,r.revision,
      r.document->>'status' AS run_state,r.document->>'crmAssignmentId' AS assigned_id,
      r.document->>'crmAssignmentDigest' AS assigned_digest,h.revision AS policy_revision,a.digest AS policy_digest,
      LEAST(n.expires_at,d.expires_at,a.expires_at,to_timestamp($19/1000.0)) AS deadline
    FROM workflow_crm_note_reviews n JOIN workflow_runs r ON r.id=n.run_id
    JOIN workflow_definitions w ON w.id=n.workflow_id JOIN workflow_devices d ON d.id=n.connection_id
    JOIN roles_authority_head h ON h.singleton=true AND h.revision=$18 CROSS JOIN authority a
    WHERE n.run_id=$4::uuid AND n.run_revision=$5 AND n.workflow_id=$3 AND r.workflow_id=w.id AND r.actor=$1
      AND r.operation_id=$6::uuid AND r.document->'crmNoteReview'='true'::jsonb
      AND n.task_id=$7::uuid AND n.task_revision=$8 AND n.project_id=$9::uuid AND n.principal=$10
      AND n.connection_id=$11::uuid AND n.tenant=$12 AND n.workspace=$13::uuid
      AND n.credential_id=$14 AND n.runtime_digest=$15 AND n.runtime_lease_id=$16::uuid
      AND n.revoked_at IS NULL AND d.revoked_at IS NULL AND d.expires_at IS NOT NULL AND d.owner=$1
      AND d.workflow_id=$3 AND d.principal=n.principal AND d.tenant=n.tenant AND d.workspace=n.workspace::text
      AND n.workflow_revision=$17 AND w.revision=n.workflow_revision AND w.status='active'
      AND (r.document->>'definitionRevision')::int=w.revision
      AND w.document->>'adapter'='local-ai' AND w.document->>'site'='crm' AND w.document->>'control'='hub'
      AND w.document->>'kind'='automated' AND NOT (w.document ? 'daoPredecessor')
      AND jsonb_array_length(w.document->'steps')=1 AND jsonb_array_length(r.document->'steps')=1
      AND r.document->'steps'->0->>'mode'='automated' AND a.digest=$20
  )
  SELECT n.*,jobs.job_count,j.connection_id AS job_connection,j.step_index,j.state AS job_state,events.event_count
  FROM exact_review n
  CROSS JOIN LATERAL (SELECT count(*)::int AS job_count FROM workflow_device_jobs WHERE run_id=n.run_id) jobs
  LEFT JOIN workflow_device_jobs j ON j.run_id=n.run_id AND j.step_index=0 AND j.connection_id=n.connection_id
  CROSS JOIN LATERAL (
    SELECT count(*)::int AS event_count, count(*) FILTER(WHERE actor=n.actor AND workflow_id=n.workflow_id)::int AS matches
    FROM workflow_events WHERE run_id=n.run_id AND action='run.crm-note-approved'
  ) events
  WHERE n.deadline>clock_timestamp() AND (
    ($21='paused' AND n.crm_owner_id IS NOT NULL AND n.queued_at IS NULL AND n.run_state='paused'
      AND n.revision=n.run_revision AND n.assigned_id IS NULL AND n.assigned_digest IS NULL AND jobs.job_count=0 AND events.event_count=0)
   OR
    ($21='committed' AND n.queued_at IS NOT NULL AND n.run_state='running' AND n.revision>n.run_revision
      AND n.queued_policy_digest=n.policy_digest AND n.queued_policy_revision=n.policy_revision
      AND n.assigned_id=n.operation_id::text AND n.assigned_digest=$22 AND jobs.job_count=1
      AND j.state IN ('queued','running') AND events.event_count=1 AND events.matches=1)
  )`, [device.owner, 'workflow.execute', assignment.workflowId, body.originalRunId, body.originalRunRevision,
    assignment.assignmentId, assignment.taskId, assignment.taskRevision, assignment.projectId, assignment.principal,
    connectionId, request.tenant, request.workspace, request.credentialId, request.runtimeBindingDigest,
    request.leaseId, assignment.workflowRevision, decision.policyVersion, Math.min(decision.expiresAt, deadline ?? Infinity),
    decision.policyDigest, phase, assignmentDigest]);
  const readAt = clock();
  const expiresAt = new Date(row?.deadline).getTime();
  if (!row || !Number.isFinite(expiresAt) || expiresAt <= readAt) throw denied();
  const identity = {
    version: 1, connectionId: row.connection_id, originalRunId: row.run_id, originalRunRevision: row.run_revision,
    assignment: {
      assignmentId: row.operation_id, taskId: row.task_id, taskRevision: row.task_revision, projectId: row.project_id,
      workflowId: row.workflow_id, workflowRevision: row.workflow_revision, principal: row.principal,
    },
    tenant: row.tenant, workspace: row.workspace, credentialId: row.credential_id,
    runtimeBindingDigest: row.runtime_digest, runtimeLeaseId: row.runtime_lease_id, revoked: false,
  };
  if (phase === 'paused') return {
    ...identity, destination: 'crm-task-note-only', ownerId: row.crm_owner_id, operationId: row.operation_id,
    status: 'paused', completeTask: false, expiresAt,
  };
  const queuedAt = new Date(row.queued_at).getTime();
  if (!Number.isFinite(queuedAt) || queuedAt > readAt) throw denied();
  return {
    ...identity, originalOperationId: row.operation_id, owner: row.actor, policyVersion: row.policy_revision,
    policyDigest: row.policy_digest, reviewExpiresAt: expiresAt, queuedAt, readAt, runState: row.run_state,
    runRevision: row.revision, runAssignmentId: row.assigned_id, runAssignmentDigest: row.assigned_digest,
    jobCount: row.job_count, jobConnectionId: row.job_connection, jobIndex: row.step_index, jobState: row.job_state,
    approvalEventCount: row.event_count,
  };
}
