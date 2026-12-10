import { createHash } from 'node:crypto';
import { z } from 'zod';
import { crmAssignment } from './crm-assignment-claim.mjs';
import { crmAssignmentLifecycleEnabled, intakeCrmAssignment } from './crm-assignment-lifecycle.mjs';
import { authorityCte } from './storage.mjs';
import { canonical } from './device-roles-proof.mjs';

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

// Recover only the original durable browser approval receipt. The CRM paused
// issuer must reject after a commit; a retry cannot ask it to reopen consent.
async function readApprovedReceipt(sql, review, readBinding) {
  if (typeof readBinding !== 'function') return null;
  const bind = () => {
    const point = readBinding(structuredClone(review));
    return point && Number.isSafeInteger(point.deadline) && point.deadline > Date.now() &&
      typeof point.digest === 'string' && /^[a-f0-9]{64}$/.test(point.digest) ? point : null;
  };
  const before = bind();
  if (!before) return null;
  const { owner, originalRunId, originalRunRevision, connectionId, tenant, workspace,
    credentialId, runtimeBindingDigest, leaseId, policyDigest, assignment } = review;
  const assignmentDigest = createHash('sha256').update(canonical(assignment)).digest('hex');
  const [receipt] = await sql.query(`WITH ${authorityCte}, exact_receipt AS (
    SELECT r.id,LEAST(n.expires_at,d.expires_at,a.expires_at,to_timestamp($17/1000.0)) AS deadline
    FROM workflow_crm_note_reviews n JOIN workflow_runs r ON r.id=n.run_id
    JOIN workflow_definitions w ON w.id=n.workflow_id
    JOIN workflow_devices d ON d.id=n.connection_id
    JOIN roles_authority_head h ON h.singleton=true AND h.revision=n.queued_policy_revision
    CROSS JOIN authority a
    WHERE n.run_id=$4::uuid AND n.run_revision=$5 AND n.workflow_id=$3 AND n.workflow_revision=$6
      AND r.workflow_id=$3 AND r.operation_id=$7::uuid AND r.actor=$1 AND r.revision>n.run_revision
      AND r.document->'crmNoteReview'='true'::jsonb AND r.document->>'crmAssignmentId'=$7::text
      AND r.document->>'crmAssignmentDigest'=$16 AND (r.document->>'definitionRevision')::int=$6
      AND (r.document->>'status' IN ('running','completed')) AND jsonb_array_length(r.document->'steps')=1
      AND r.document->'steps'->0->>'mode'='automated'
      AND n.task_id=$8::uuid AND n.task_revision=$9 AND n.project_id=$10::uuid
      AND n.connection_id=$11::uuid AND n.principal=$12 AND n.tenant=$13 AND n.workspace=$14::uuid
      AND n.credential_id=$19 AND n.runtime_digest=$20 AND n.runtime_lease_id=$21::uuid
      AND n.revoked_at IS NULL AND n.queued_at<=clock_timestamp() AND n.queued_policy_digest=a.digest AND a.digest=$15
      AND w.status='active' AND w.revision=$6 AND NOT (w.document ? 'daoPredecessor')
      AND w.document->>'adapter'='local-ai' AND w.document->>'site'='crm' AND w.document->>'control'='hub'
      AND w.document->>'kind'='automated' AND jsonb_array_length(w.document->'steps')=1
      AND d.owner=$1 AND d.workflow_id=$3 AND d.principal=n.principal AND d.tenant=n.tenant AND d.workspace=n.workspace::text
      AND d.revoked_at IS NULL AND d.expires_at IS NOT NULL
      AND (SELECT count(*) FROM workflow_device_jobs j WHERE j.run_id=r.id)=1
      AND EXISTS (SELECT 1 FROM workflow_device_jobs j WHERE j.run_id=r.id AND j.connection_id=$11::uuid AND j.step_index=0
        AND ((r.document->>'status'='running' AND j.state IN ('queued','running'))
          OR (r.document->>'status'='completed' AND j.state='completed')))
      AND (SELECT count(*) FROM workflow_events e WHERE e.run_id=r.id AND e.action=$18)=1
      AND EXISTS (SELECT 1 FROM workflow_events e WHERE e.run_id=r.id AND e.action=$18 AND e.actor=$1 AND e.workflow_id=$3)
    ) SELECT id,deadline FROM exact_receipt WHERE deadline>clock_timestamp()`,
  [owner,'workflow.execute',assignment.workflowId,originalRunId,originalRunRevision,assignment.workflowRevision,
    assignment.assignmentId,assignment.taskId,assignment.taskRevision,assignment.projectId,connectionId,
    assignment.principal,tenant,workspace,policyDigest,assignmentDigest,before.deadline,'run.crm-note-approved',
    credentialId,runtimeBindingDigest,leaseId]);
  const after = bind(), deadline = new Date(receipt?.deadline).getTime();
  if (!receipt || !after || after.digest!==before.digest || after.deadline!==before.deadline ||
      !Number.isSafeInteger(deadline) || deadline <= Date.now() || deadline>before.deadline) return null;
  return {id:receipt.id,queued:true,replayed:true};
}

export async function approveCrmNote(sql, owner, workflowId, body, options) {
  const { readApproval, readReplayBinding, refreshAuthority, token } = options;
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

  const boundReview = { ...review, assignment, destination:'crm-task-note-only' };
  const recover = () => readApprovedReceipt(sql,boundReview,readReplayBinding);
  const unavailable = () => fail('The original note approval receipt is unavailable or changed.',409);
  if (record.queued_at !== null) {
    const receipt = await recover();
    if (!receipt) throw unavailable();
    return receipt;
  }
  let source;
  try {
    source = await readApproval(structuredClone(boundReview));
  } catch {
    const receipt = await recover();
    if (receipt) return receipt;
    throw fail('CRM consent or agent authorization could not be verified. The review remains held.', 503);
  }
  if (!source) {
    const receipt = await recover();
    if (receipt) return receipt;
    throw fail('Current CRM note consent and agent authorization are required.', 403);
  }
  const result = await intakeCrmAssignment(sql, assignment.assignmentId, {
    authorization: 'Bearer ' + token, 'x-bittrees-crm-proof': source.crmProof,
  }, { assignment }, { ...options, refreshAuthority, review, noteDecision: source.decision });
  if (result.replayed) {
    const receipt = await recover();
    if (!receipt) throw unavailable();
    return receipt;
  }
  return { id: result.runId, queued: true, replayed: false };
}
