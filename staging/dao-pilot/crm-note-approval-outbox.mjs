import { z } from 'zod';

const pinSchema = z.strictObject({
  ownerId: z.uuid(), datasetId: z.uuid(), reviewId: z.string().regex(/^[0-9a-f]{64}$/),
  originalOperationId: z.uuid(), originalRunId: z.uuid(),
});
const held = () => ({ state: 'held' });

// Private, default-off staging host. changeConsent is CRM's existing owner
// service. The CRM trigger records delivery in that service's transaction.
// Neither the caller nor the approval response supplies queue identifiers.
export function createCrmNoteApprovalHost({ enabled = false, pool, pin, changeConsent, queue, readCommitted } = {}) {
  if (enabled !== true) return { recover: async () => held(), approve: async () => held() };
  const expected = pinSchema.parse(pin);
  const scope = [expected.reviewId, expected.ownerId, expected.datasetId, expected.originalOperationId, expected.originalRunId];
  const where = `o.review_id=$1 AND o.owner_id=$2::uuid AND o.dataset_id=$3::uuid
    AND o.operation_id=$4::uuid AND o.run_id=$5::uuid AND o.expires_at>clock_timestamp()
    AND EXISTS (SELECT 1 FROM crm_workflow_task_consents c WHERE c.review_id=o.review_id
      AND c.owner_id=o.owner_id AND c.dataset_id=o.dataset_id AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp())`;
  const readState = async () => (await pool.query(
    `SELECT o.state FROM crm_note_staging.approval_outbox o WHERE ${where}`, scope,
  )).rows[0]?.state;

  async function recover() {
    try {
      const current = await readState();
      if (current === 'delivered') return { state: 'queued' };
      if (current !== 'pending' && current !== 'forwarding') return held();
      const claim = await pool.query(
        `UPDATE crm_note_staging.approval_outbox o SET state='forwarding'
          WHERE ${where} AND o.state='pending' RETURNING o.operation_id`, scope,
      );
      // The compare-and-set statement has committed before calling Workflows.
      // An original send with an unknown outcome is reconciled by read only.
      const receipt = claim.rowCount === 1 ? await queue() : await readCommitted();
      if (receipt?.originalRunId !== expected.originalRunId ||
          receipt.originalOperationId !== expected.originalOperationId) return held();
      const saved = await pool.query(
        `UPDATE crm_note_staging.approval_outbox o SET state='delivered',delivered_at=clock_timestamp()
          WHERE ${where} AND o.state='forwarding' RETURNING o.operation_id`, scope,
      );
      return saved.rowCount === 1 || await readState() === 'delivered' ? { state: 'queued' } : held();
    } catch { return held(); }
  }

  return {
    recover,
    async approve(owner, body) {
      const result = await changeConsent(owner, body);
      if (result.status !== 'approved' || owner !== expected.ownerId ||
          body.datasetId !== expected.datasetId || body.reviewId !== expected.reviewId) return result;
      return { ...result, delivery: (await recover()).state };
    },
  };
}
