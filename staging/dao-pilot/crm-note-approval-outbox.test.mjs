import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createCrmNoteApprovalHost } from './crm-note-approval-outbox.mjs';

test('CRM note outbox commits with consent, resumes pending, and never resends an uncertain operation', async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE crm_workflow_task_consents (
      review_id text PRIMARY KEY,owner_id uuid,dataset_id uuid,expires_at timestamptz,review jsonb,revoked_at timestamptz
    ); ` + readFileSync(new URL('./crm-note-approval-outbox.sql', import.meta.url), 'utf8'));
    const pin = { reviewId: '1'.repeat(64), ownerId: randomUUID(), datasetId: randomUUID(),
      originalOperationId: randomUUID(), originalRunId: randomUUID() };
    const task = randomUUID();
    const principal = 'agent:' + randomUUID();
    await db.query(`INSERT INTO crm_note_staging.approval_outbox
      (review_id,owner_id,dataset_id,operation_id,run_id,task_id,task_revision,workflow_id,workflow_revision,principal,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,2,'staged',1,$7,clock_timestamp()+interval '1 minute')`, [
      pin.reviewId, pin.ownerId, pin.datasetId, pin.originalOperationId, pin.originalRunId, task, principal,
    ]);
    const review = { completeTask: false, tasks: [{ id: task, version: 2 }],
      workflow: 'staged', workflowRevision: 1, device: principal };
    const insert = (handle, payload) => handle.query(`INSERT INTO crm_workflow_task_consents
      VALUES($1,$2,$3,clock_timestamp()+interval '1 minute',$4,null)`,
    [pin.reviewId, pin.ownerId, pin.datasetId, payload]);
    const state = async () => (await db.query('SELECT state FROM crm_note_staging.approval_outbox')).rows[0].state;
    const pool = { query: async (...args) => {
      const result = await db.query(...args);
      return { rows: result.rows, rowCount: result.rows.length };
    } };
    let sends = 0, reads = 0, receipt;
    const start = () => createCrmNoteApprovalHost({ enabled: true, pool, pin,
      changeConsent: async () => assert.fail('Use the committed consent already in the fixture'),
      queue: async () => { sends++; throw Error('Lost commit reply'); },
      readCommitted: async () => { reads++; return receipt; },
    });
    await assert.rejects(db.transaction(async connection => {
      await insert(connection, review);
      const { rows } = await connection.query('SELECT state FROM crm_note_staging.approval_outbox');
      assert.equal(rows[0].state, 'pending');
      throw Error('Fixture rollback before commit');
    }), /Fixture rollback/);
    assert.equal(await state(), 'prepared');
    assert.deepEqual(await start().recover(), { state: 'held' });
    await insert(db, { ...review, tasks: {} });
    assert.equal(await state(), 'prepared');
    await db.query('DELETE FROM crm_workflow_task_consents');
    await insert(db, review);
    assert.equal(await state(), 'pending');

    // Restore only the host after approval. Its first startup dispatches.
    assert.deepEqual(await start().recover(), { state: 'held' });
    assert.equal(await state(), 'forwarding');
    assert.equal(sends, 1);

    // A read with the wrong operation cannot acknowledge the original.
    receipt = { originalRunId: pin.originalRunId, originalOperationId: randomUUID() };
    assert.deepEqual(await start().recover(), { state: 'held' });
    assert.equal(await state(), 'forwarding');
    // Revocation blocks even read-only acknowledgement.
    await db.query('UPDATE crm_workflow_task_consents SET revoked_at=clock_timestamp()');
    receipt.originalOperationId = pin.originalOperationId;
    assert.deepEqual(await start().recover(), { state: 'held' });
    assert.equal(reads, 1);
    // Reset only the disposable revocation fixture to prove exact readback.
    await db.query('UPDATE crm_workflow_task_consents SET revoked_at=null');
    assert.deepEqual(await start().recover(), { state: 'queued' });
    assert.deepEqual(await start().recover(), { state: 'queued' });
    assert.equal(await state(), 'delivered');
    assert.equal(sends, 1);
    assert.equal(reads, 2);
  } finally { await db.close(); }
});
