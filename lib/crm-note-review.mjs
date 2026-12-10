import { z } from 'zod';
import { crmAssignment } from './crm-assignment-claim.mjs';
import { crmAssignmentLifecycleEnabled, intakeCrmAssignment } from './crm-assignment-lifecycle.mjs';
import { authorityCte } from './storage.mjs';

const request = z.strictObject({
  action: z.literal('approve-crm-note'), confirmed: z.literal(true),
  workflowId: crmAssignment.shape.workflowId, runId: z.uuid(), revision: z.int().positive(),
});
const fail = (message, status) => Object.assign(new Error(message), { status });
export const crmNoteReviewEnabled = (readApproval, env = process.env) =>
  typeof readApproval === 'function' && env.WORKFLOW_CRM_NOTE_REVIEW_ENABLED === '1' && crmAssignmentLifecycleEnabled(env);

export async function visibleCrmNoteReviews(sql, owner, runIds) {
  return sql`
    SELECT n.run_id, n.task_id, n.task_revision, n.workspace, n.principal
    FROM workflow_crm_note_reviews n JOIN workflow_runs r ON r.id=n.run_id
    JOIN workflow_definitions w ON w.id=n.workflow_id
    WHERE n.run_id=ANY(${runIds}::uuid[]) AND r.actor=${owner} AND r.workflow_id=w.id
      AND r.revision=n.run_revision AND r.document->>'status'='paused'
      AND r.document->'crmNoteReview'='true'::jsonb AND w.status='active' AND w.revision=n.workflow_revision
      AND n.queued_at IS NULL AND n.revoked_at IS NULL AND n.expires_at>clock_timestamp()
  `;
}

export async function approveCrmNote(sql, owner, workflowId, body, options) {
  const { readApproval, refreshAuthority, token } = options;
  const parsed = request.safeParse(body);
  if (!parsed.success || body.workflowId !== workflowId) throw fail('Confirm the exact note review and run revision.', 400);
  const [record] = await sql.query(`WITH ${authorityCte}
    SELECT n.*, r.operation_id, a.digest AS policy_digest
    FROM workflow_crm_note_reviews n JOIN workflow_runs r ON r.id=n.run_id
    JOIN workflow_definitions w ON w.id=n.workflow_id JOIN workflow_devices d ON d.id=n.connection_id
    CROSS JOIN authority a
    WHERE n.run_id=$4::uuid AND n.run_revision=$5 AND n.workflow_id=$3 AND r.workflow_id=w.id AND r.actor=$1
      AND r.document->'crmNoteReview'='true'::jsonb
      AND ((n.queued_at IS NULL AND r.revision=n.run_revision AND r.document->>'status'='paused')
        OR (n.queued_at IS NOT NULL AND r.document->>'crmAssignmentId'=r.operation_id::text))
      AND w.status='active' AND w.revision=n.workflow_revision AND w.document->>'adapter'='local-ai'
      AND d.owner=$1 AND d.workflow_id=$3 AND d.principal=n.principal AND d.tenant=n.tenant AND d.workspace=n.workspace::text
      AND d.revoked_at IS NULL AND d.expires_at>clock_timestamp()
      AND n.revoked_at IS NULL AND n.expires_at>clock_timestamp()`,
  [owner, 'workflow.execute', workflowId, body.runId, body.revision]);
  if (!record) throw fail('The note review, device, or Roles authority is unavailable or changed.', 409);

  const assignment = crmAssignment.parse({
    assignmentId: record.operation_id, taskId: record.task_id, taskRevision: record.task_revision,
    projectId: record.project_id, workflowId, workflowRevision: record.workflow_revision, principal: record.principal,
  });
  const review = {
    owner, originalRunId: record.run_id, originalRunRevision: record.run_revision,
    connectionId: record.connection_id, tenant: record.tenant, workspace: record.workspace,
    credentialId: record.credential_id, runtimeBindingDigest: record.runtime_digest,
    leaseId: record.runtime_lease_id, policyDigest: record.policy_digest,
  };

  let source;
  try {
    source = await readApproval({ ...review, assignment: { ...assignment }, destination: 'crm-task-note-only' });
  } catch {
    throw fail('CRM consent or agent authorization could not be verified. The review remains held.', 503);
  }
  if (!source) throw fail('Current CRM note consent and agent authorization are required.', 403);
  const result = await intakeCrmAssignment(sql, assignment.assignmentId, {
    authorization: 'Bearer ' + token, 'x-bittrees-crm-proof': source.crmProof,
  }, { assignment }, { ...options, refreshAuthority, review, noteDecision: source.decision });
  return { id: result.runId, queued: true, replayed: result.replayed };
}
