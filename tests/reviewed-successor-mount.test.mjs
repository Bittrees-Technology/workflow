import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { canonical, DECISION_ENDPOINT, decisionMessage, verifyDecision } from '../lib/device-roles-proof.mjs';
import { claimCrmAssignment } from '../lib/crm-assignment-claim.mjs';
import { intakeCrmAssignment, completeCrmAssignment } from '../lib/crm-assignment-lifecycle.mjs';
import { planReviewedSuccessors, reviewedSuccessorGraphDigest } from '../lib/reviewed-successor-plan.mjs';
import { fixtureSqlAdapter, withDaoIntakeFixture } from './fixtures/private-note-intake.mjs';

const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
class FixtureHold extends Error {
  constructor(plan) { super('Fixture rejected successor batch'); this.plan = plan; }
}

test('fixture mount commits the signed Workflow completion and two successor reservations atomically', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-successor-outbox-'));
  const directory = join(root, 'pgdata'), workflowId = randomUUID();
  let durable;
  try {
    await withDaoIntakeFixture(async ({ source: { scope }, sql, transaction, token, crmKey, issueCrmProof }) => {
      // Never a migration. This table and fault injection belong only to the disposable fixture.
      await sql.query(`CREATE TABLE synthetic_successor_outbox(
        workspace uuid NOT NULL, run_id uuid NOT NULL REFERENCES workflow_runs(id),
        dispatch_key text NOT NULL, intent jsonb NOT NULL,
        admissible boolean NOT NULL CONSTRAINT successor_fixture_commit_allowed CHECK (admissible),
        PRIMARY KEY(workspace,dispatch_key)
      )`, []);
      const keys = generateKeyPairSync('ed25519'), decisionKey = keys.publicKey.export({ format: 'pem', type: 'spki' });
      const role = ({ allowed = true, expired = false, ...fields }) => {
        const issuedAt = Date.now() - (expired ? 6000 : 0);
        const request = {
          version: 1, source: 'mcp.bittrees.org', audience: DECISION_ENDPOINT,
          requestId: randomUUID(), principal: scope.principal, credentialId: 'c'.repeat(64),
          delegationId: randomUUID(), tenant: scope.tenant, workspace: scope.workspaceId,
          project: 'workflow', stage: 'execute', issuedAt, ...fields,
        };
        const decision = {
          version: 1, issuer: 'https://roles.bittrees.org', audience: 'https://mcp.bittrees.org',
          request, allowed, requiresSourceAuthorization: true, checkedAt: issuedAt, expiresAt: issuedAt + 5000,
        };
        return { decision, signature: sign(null, Buffer.from(decisionMessage(decision)), keys.privateKey).toString('base64') };
      };
      const assignment = {
        assignmentId: randomUUID(), taskId: randomUUID(), taskRevision: 1, projectId: scope.projectId,
        workflowId, workflowRevision: 1, principal: scope.principal,
      };
      const assignmentDigest = hash(assignment), claimOperation = randomUUID(), operationId = randomUUID();
      const crmOperationId = randomUUID(), resultDigest = 'b'.repeat(64);
      const issue = fields => issueCrmProof({
        assignmentDigest, connectionId: scope.connectionId, ...fields,
      }, Date.parse(scope.expiresAt));
      const authorization = 'Bearer ' + token;
      const options = { token, crmKey, decisionKey, refreshAuthority: async () => {} };
      const { runId } = await intakeCrmAssignment(sql, assignment.assignmentId, {
        authorization, 'x-bittrees-crm-proof': issue({ kind: 'assignment' }),
      }, { assignment }, options);
      const workflowResource = 'workflow:' + workflowId;
      const lease = await claimCrmAssignment(sql, assignment.assignmentId, {
        authorization, 'idempotency-key': claimOperation, 'x-bittrees-connection-id': scope.connectionId,
        'x-bittrees-roles-decision': encode(role({
          action: 'workflow:claim', resource: workflowResource, operationId: claimOperation,
          parametersDigest: hash({ tool: 'workflow_claim', arguments: {
            connectionId: scope.connectionId, workflowId, operationId: claimOperation, assignmentDigest,
          } }),
        })),
      }, { assignment }, options);
      assert.equal(lease.runId, runId);
      const source = { kind: 'workflow', id: workflowId, revision: 1 };
      const task = { kind: 'task', id: randomUUID(), revision: 2 };
      const workflow = { kind: 'workflow', id: randomUUID(), revision: 3 };
      const graph = { id: randomUUID(), revision: 4, root: source, nodes: [source, task, workflow],
        edges: [{ from: source, to: task }, { from: source, to: workflow }] };
      const graphDigest = reviewedSuccessorGraphDigest(graph);
      const expectedReceipt = { source, runId, operationId, resultDigest };
      const complete = (tx, { wrongResult = false } = {}) => {
        const args = { runId, operationId, method: 'PUT', connectionId: scope.connectionId, assignmentDigest,
          leaseId: lease.leaseId, crmOperationId, resultDigest };
        return completeCrmAssignment(tx, runId, operationId, 'PUT', {
          authorization, 'idempotency-key': operationId,
          'x-bittrees-crm-proof': issue({ kind: 'result-receipt', runId, leaseId: lease.leaseId, crmOperationId, resultDigest }),
          'x-bittrees-roles-decision': encode(role({
            resource: workflowResource, action: 'workflow:complete', operationId,
            parametersDigest: hash({ tool: 'workflow_crm_completion', arguments: args }),
          })),
        }, { assignment, claim: lease, crmOperationId, resultDigest: wrongResult ? 'c'.repeat(64) : resultDigest }, options);
      };
      // Test-only custody for this one pre-reviewed graph. Production has no route for this mount.
      await sql`UPDATE workflow_runs SET document=document||${JSON.stringify({ fixtureGraphDigest: graphDigest })}::jsonb
        WHERE id=${runId}::uuid`;
      const mount = ({ enabled = false, failSecond = false, denyTarget = false, expiredTarget = false, wrongResult = false } = {},
        useTransaction = transaction) => {
        if (enabled !== true) return { state: 'disabled' };
        return useTransaction(async tx => {
          await complete(tx, { wrongResult });
          const [row] = await tx`SELECT workflow_id,document FROM workflow_runs WHERE id=${runId}::uuid FOR UPDATE`;
          const readback = row.document.crmCompletionReceipt;
          assert.equal(row.document.status, 'completed');
          assert.equal(row.workflow_id, source.id);
          assert.equal(row.document.definitionRevision, source.revision);
          assert.equal(readback.crmOperationId, crmOperationId);
          const verifiedReceipt = { source, runId, operationId: readback.operationId, resultDigest: readback.resultDigest };
          const approvals = [task, workflow].map(target => {
            const resource = target.kind + ':' + target.id;
            const parametersDigest = hash({ workspace: scope.workspaceId, graphDigest, target, receipt: verifiedReceipt });
            const purpose = { resource, action: 'fixture:successor', operationId, parametersDigest };
            const signed = role({ ...purpose, allowed: !denyTarget || target !== workflow, expired: expiredTarget && target === workflow });
            for (const [k,v] of Object.entries(purpose)) assert.equal(signed.decision.request[k], v);
            assert.equal(signed.decision.request.workspace, scope.workspaceId);
            const decision = verifyDecision(signed, signed.decision.request, decisionKey);
            return { target, allowed: decision.allowed, graphDigest, receipt: verifiedReceipt, expiresAt: decision.expiresAt };
          });
          const plan = planReviewedSuccessors({
            enabled: true, graph, pinnedGraphDigest: row.document.fixtureGraphDigest, activeGraphDigest: graphDigest,
            source, expectedReceipt, verifiedReceipt, approvals, now: Date.now(),
          });
          if (plan.state !== 'ready') throw new FixtureHold(plan);
          for (const [index, planned] of plan.plans.entries()) {
            const intent = { target: planned.target, graphDigest, receipt: expectedReceipt };
            await tx`INSERT INTO synthetic_successor_outbox(workspace,run_id,dispatch_key,intent,admissible)
              VALUES(${scope.workspaceId}::uuid,${runId}::uuid,${planned.idempotencyKey},${JSON.stringify(intent)}::jsonb,${!(failSecond&&index===1)})
              ON CONFLICT(workspace,dispatch_key) DO NOTHING`;
            const [existing] = await tx`SELECT intent FROM synthetic_successor_outbox WHERE workspace=${scope.workspaceId}::uuid
              AND dispatch_key=${planned.idempotencyKey}`;
            assert.equal(canonical(existing.intent), canonical(intent), 'existing key must still match exact payload');
          }
          return plan;
        }).catch(error => {
          if (error instanceof FixtureHold) return error.plan;
          throw error;
        });
      };
      const outbox = () => sql`SELECT dispatch_key,intent FROM synthetic_successor_outbox ORDER BY dispatch_key`;
      const state = async () => {
        const [value] = await sql`SELECT r.document->>'status' AS workflow_state, j.state AS job_state
          FROM workflow_runs r JOIN workflow_device_jobs j ON j.run_id=r.id WHERE r.id=${runId}::uuid`;
        return value;
      };
      assert.deepEqual(mount(), { state: 'disabled' });
      assert.deepEqual(await outbox(), []);
      await assert.rejects(mount({ enabled: true, wrongResult: true }), /receipt mismatch/);
      assert.deepEqual(await outbox(), []);
      assert.deepEqual(await state(), { workflow_state: 'running', job_state: 'running' });

      await assert.rejects(mount({ enabled: true, failSecond: true }), /successor_fixture_commit_allowed/);
      assert.deepEqual(await outbox(), [], 'second insert failure also rolls back the first');
      assert.deepEqual(await state(), { workflow_state: 'running', job_state: 'running' }, 'Workflow completion rolls back too');

      const hold = await mount({ enabled: true, denyTarget: true });
      assert.deepEqual(hold, { state: 'held', reason: 'approval-unavailable' });
      assert.deepEqual(await outbox(), [], 'denial cannot release the approved subset');
      assert.deepEqual(await state(), { workflow_state: 'running', job_state: 'running' });
      await assert.rejects(mount({ enabled: true, expiredTarget: true }), /Roles authority decision rejected/);
      assert.deepEqual(await outbox(), []);
      assert.deepEqual(await state(), { workflow_state: 'running', job_state: 'running' });
      const [first, retry] = await Promise.all([mount({ enabled: true }), mount({ enabled: true })]);
      assert.equal(first.state, 'ready');
      assert.deepEqual(first, retry);
      assert.deepEqual(first.plans.map(value => value.target.kind), ['task', 'workflow']);
      assert.deepEqual(await state(), { workflow_state: 'completed', job_state: 'completed' });
      const rows = await outbox();
      assert.equal(rows.length, 2);
      assert.equal((await sql`SELECT count(*)::int AS n FROM workflow_runs`)[0].n, 1, 'fixture reserves, never dispatches');
      durable = { mount, first, rows, runId, receipt: { operationId, resultDigest, crmOperationId } };
    }, { workflowId, directory, validForMs: 120000 });
    const reopened = new PGlite(directory);
    try {
      const runTransaction = run => reopened.transaction(tx => run(fixtureSqlAdapter(tx)));
      assert.deepEqual(await durable.mount({ enabled: true }, runTransaction), durable.first);
      assert.deepEqual((await reopened.query('SELECT dispatch_key,intent FROM synthetic_successor_outbox ORDER BY dispatch_key')).rows, durable.rows);
      const [saved] = (await reopened.query("SELECT document->'crmCompletionReceipt' AS receipt FROM workflow_runs WHERE id=$1", [durable.runId])).rows;
      assert.deepEqual(saved.receipt, durable.receipt);
    } finally { await reopened.close(); }
  } finally { await rm(root, { force: true, recursive: true }); }
});
