import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { canonical } from '../../lib/device-roles-proof.mjs';
import { crmResultAuthorityParameters } from '../../lib/crm-result-lease-proof.mjs';
import { openDisposableCrm } from './crm-postgres-source.fixture.mjs';

const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const packet = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const local = (root, path) => pathToFileURL(resolve(root, path));
const pem = key => key.export({ format: 'pem', type: key.type === 'private' ? 'pkcs8' : 'spki' });
const modelDigest = 'a'.repeat(64);
const validator = { id: 'fixture-review', revision: 'b'.repeat(64) };
const result = { summary: 'Synthetic note from the reviewed task.' };

export async function scheduledCycle(service, timerSource) {
  let timer, deadline, tick = 0;
  const startedAt = Date.now();
  try {
    await new Promise((done, reject) => {
      deadline = setTimeout(() => reject(Error('Native cycle did not settle')), 42_000);
      timer = runInNewContext(timerSource + '\nassignmentTimer;', {
        setInterval, started: false, startupFixtureBuild: true, assignmentServiceFixture: { natural: true }, stopping: false,
        console: { error(label) { assert.equal(label, 'ASSIGNMENT_NATURAL_TICK'); tick++; } },
        assignments: { tick: () => service.tick().then(done, reject) },
      });
    });
    assert.equal(tick, 1);
    assert.ok(Date.now() - startedAt >= 30_000);
    return Date.now() - startedAt;
  } finally { clearTimeout(deadline); clearInterval(timer); }
}

export async function runApprovedNote({ t, call, sql, assignment, runId, pin, configure, decide, claimParams, token, intakePath }) {
  const { DAO_AI_SOURCE: ai, DAO_CRM_SOURCE: crm } = process.env;
  assert.ok(ai && crm, 'Point both source variables at the reviewed local fixture sources');
  const [{ AssignmentService }, { Vault }, { immediateTurn }, { verifyCrmPredecessorReference }] = await Promise.all([
    import(local(ai, 'modules/task-sync/assignment-service.ts')),
    import(local(ai, 'modules/storage/vault.ts')),
    import(local(ai, 'modules/models/local-turns.ts')),
    import(local(crm, 'lib/crm-predecessor-reference.mjs')),
  ]);
  const timer = readFileSync(resolve(ai, 'apps/companion/start.ts'), 'utf8')
    .match(/^const assignmentTimer = setInterval\([\s\S]*?^}, 30000\);/m)?.[0];
  assert.ok(timer, 'Expected the reviewed native assignment timer');
  const pg = await openDisposableCrm(crm);
  try {
    const source = await pg.fixture({ assignment, pin });
    source.env.CRM_LEADS_ENABLED = 'true';
    await pg.pool().query("UPDATE records SET version=$1 WHERE id=$2 AND kind='tasks'", [assignment.taskRevision, assignment.taskId]);
    const staged = await pg.reviewTaskConsents(source.owner, source.dataset, source.env);
    const [review] = staged.requests;
    assert.equal(staged.requests.length, 1);
    assert.equal(review.completeTask, false);
    await pg.changeTaskConsent(source.owner, { datasetId: source.dataset, reviewId: review.reviewId, action: 'approve' }, source.env);
    const reader = async () => {
      const current = await pg.reviewTaskConsents(source.owner, source.dataset, source.env);
      const matches = current.active.filter(item => item.reviewId === review.reviewId);
      const record = matches[0]?.request;
      return matches.length === 1 && record?.completeTask === false && record.device === pin.principal
        && record.credential === pin.credentialId && record.workflow === assignment.workflowId
        && record.workflowRevision === assignment.workflowRevision && record.tasks.length === 1
        && record.tasks[0].id === assignment.taskId && record.tasks[0].version === assignment.taskRevision;
    };
    configure({ reader, crmPrivateKey: pg.crm.privateKey, crmPublicKey: pem(pg.crm.publicKey), workflowPrivateKey: pem(pg.workflow.privateKey), rolesKeys: pg.roles });
    const bridge = noteEffectBridge({ t, call, source, pg, sql, assignment, runId, pin, decide, claimParams,
      token, intakePath, verifyCrmPredecessorReference, result });
    let models = 0;
    let appError;
    const vaultKey = randomBytes(32);
    const runCycle = async () => {
      const epoch = randomUUID();
      const service = new AssignmentService({
        path: resolve(pg.directory, 'service.sqlite'), runnerPath: resolve(pg.directory, 'runner.sqlite'),
        vault: new Vault(vaultKey),
        runtime: { pin: async () => ({ digest: modelDigest }), generate: async () => { models++; return JSON.stringify(result); } },
        profile: () => ({}), turn: immediateTurn, admission: () => true,
        client: { execute: async op => {
          try { return await execute(op); } catch (error) { appError = error; throw error; }
        } },
      });
      const execute = async op => {
        if (op.kind === 'review') {
          // Discover only the durable approval and job actually committed by the
          // browser handler. A central completion remains readable while the
          // restarted runner reconciles an unacknowledged reply.
          const [job] = await sql`
            SELECT r.operation_id,n.task_id,n.task_revision,n.project_id,n.workflow_id,n.workflow_revision,n.principal
            FROM workflow_crm_note_reviews n
            JOIN workflow_runs r ON r.id=n.run_id JOIN workflow_device_jobs j ON j.run_id=r.id
            WHERE n.run_id=${runId} AND n.queued_at IS NOT NULL AND n.revoked_at IS NULL
              AND n.expires_at>clock_timestamp() AND r.document->>'status' IN ('running','completed')
          `;
          const discovered = job && { assignmentId: job.operation_id, taskId: job.task_id, taskRevision: job.task_revision,
            projectId: job.project_id, workflowId: job.workflow_id, workflowRevision: job.workflow_revision, principal: job.principal };
          if (discovered) assert.deepEqual(discovered, assignment);
          return Response.json({ review: {
            version: 1, epoch, approvedAt: Date.now(), expiresAt: Date.now() + 60_000,
            profileId: 'fixture', modelDigest, validator, completeTask: false,
            assignments: discovered && await reader() ? [discovered] : [],
          } });
        }
        assert.equal(op.epoch, epoch);
        if (!await reader()) return Response.json({}, { status: 403 });
        if (op.kind === 'authorize' || op.kind === 'model-admit') {
          assert.deepEqual(op.binding.assignment, assignment);
          const checkedAt = Date.now();
          return Response.json(op.kind === 'authorize' ? { authorized: true } :
            { authorized: true, checkedAt, expiresAt: checkedAt + 900 });
        }
        if (op.kind === 'validate') {
          assert.deepEqual(op.input.assignment, assignment);
          assert.deepEqual(op.input.result, result);
          const checkedAt = Date.now();
          return Response.json({ validation: {
            accepted: true, validatorId: validator.id, validatorRevision: validator.revision,
            assignmentDigest: hash(assignment), crmOperationId: op.input.crmOperationId,
            inputDigest: op.input.inputDigest, resultDigest: hash(result), checkedAt, expiresAt: checkedAt + 5000,
          } });
        }
        assert.equal(op.kind, 'assignment');
        const input = op.input;
        return bridge.forward(input);
      };
      try {
        const elapsedMs = await scheduledCycle(service, timer);
        if (appError) throw appError;
        return { elapsedMs, status: service.status() };
      } finally { await service.close(); }
    };


    return {
      close: pg.close,
      async complete() {
        const first = await runCycle();
        assert.equal(first.status.assignments[0].phase, 'completion-reconciliation', JSON.stringify(first.status));
        assert.equal(bridge.state().forcedLoss, true);
        assert.equal(bridge.state().terminalReads, 0);
        const firstOperation = bridge.state().completion.operationId;
        const replay = await runCycle();
        assert.equal(replay.status.assignments[0].phase, 'completed', JSON.stringify(replay.status));
        const { terminalReads, completion, readback, write, claims, writes } = bridge.state();
        assert.equal(terminalReads, 1);
        assert.equal(completion.operationId, firstOperation);
        assert.equal(readback.noteId, write.noteId);
        const notes = await pg.pool().query('SELECT operation_id,note_id FROM crm_workflow_result_receipts');
        assert.equal(notes.rowCount, 1);
        assert.equal(notes.rows[0].operation_id, write.receipt.operationId);
        const task = await pg.pool().query('SELECT version,data FROM records WHERE id=$1', [assignment.taskId]);
        assert.equal(task.rows[0].version, assignment.taskRevision);
        assert.equal(task.rows[0].data.status, 'Open');
        assert.deepEqual({ claims, writes, models }, { claims: 1, writes: 1, models: 1 });
        const [saved] = await sql`SELECT document FROM workflow_runs WHERE id=${runId}`;
        assert.equal(saved.document.status, 'completed');
        assert.deepEqual(saved.document.crmCompletionReceipt, { ...completion, crmOperationId: write.receipt.operationId });
        return { naturalMs: [first.elapsedMs, replay.elapsedMs], workflowReceipt: completion,
          crmOperationId: write.receipt.operationId, noteId: write.noteId, postgres: pg.version };
      },
    };
  } catch (error) {
    await pg.close();
    throw error;
  }
}

export function noteEffectBridge({t, call, source, pg, sql, assignment, runId, pin, decide, claimParams,
  token, intakePath, verifyCrmPredecessorReference, result}) {
    const bearer = { authorization: 'Bearer ' + token };
    const exact = async (path, body, options) => {
      const response = await call(path, body, { ...options, headers: { ...bearer, ...options?.headers } });
      assert.equal(response.status, 200, JSON.stringify({ path, response }));
      return response.data;
    };
    let claim, write, readback, completion;
    let terminalReads = 0;
    let claims = 0;
    let writes = 0;
    let forcedLoss = false;
    let intakes = 0;
    async function forward(input) {
        assert.equal(input.assignmentId, assignment.assignmentId);
        const readHeaders = tool => ({ 'x-bittrees-roles-decision': packet(decide('workflow:claim',
          assignment.assignmentId, { tool, arguments: {
            connectionId: pin.connectionId, workflowId: assignment.workflowId, assignmentDigest: hash(assignment),
          } })) });
        if (input.kind === 'intake') {
          intakes++;
          const issued = await source.call('assignment', input, 'running', readHeaders('workflow_crm_intake'));
          const replay = await exact(intakePath, { assignment }, { headers: { 'x-bittrees-crm-proof': packet(issued.envelope) } });
          assert.deepEqual(replay, { runId, replayed: true });
          return Response.json(replay);
        }
        if (input.kind === 'task') {
          const response = await source.call('task', input, 'running', readHeaders('workflow_crm_task'));
          return Response.json({ assignment: response.assignment, instruction: response.instruction });
        }
        if (input.kind === 'claim') {
          claims++;
          claim = await exact('task-assignments/' + assignment.assignmentId + '/claim', { assignment }, { headers: {
            'idempotency-key': input.operationId, 'x-bittrees-connection-id': pin.connectionId,
            'x-bittrees-roles-decision': packet(decide('workflow:claim', input.operationId, claimParams(input.operationId))),
          } });
          assert.equal(claim.runId, runId);
          return Response.json(claim);
        }
        assert.equal(input.runId, claim.runId);
        assert.equal(input.leaseId, claim.leaseId);
        const crmOperation = resultDigest => ({ assignment, connectionId: pin.connectionId, runId, leaseId: claim.leaseId,
          crmOperationId: input.crmOperationId, operation: input.kind, resultDigest,
          ...(input.operationId ? { operationId: input.operationId } : {}) });
        if (input.kind === 'write') {
          writes++;
          assert.deepEqual(input.result, result);
          const params = crmOperation(hash(result));
          const signing = decide('workflow:complete', input.crmOperationId, crmResultAuthorityParameters(params));
          const proof = await exact('task-runs/' + runId + '/crm-result-lease', params, { headers: {
            'x-bittrees-roles-decision': packet(signing),
          } });
          write = await source.call('result', input, 'running', {
            ...source.headers(input), 'x-bittrees-workflow-lease': packet(proof),
            // Both parties verify the same signed authority request.
            'x-bittrees-roles-decision': packet(signing),
          });
          return Response.json(write.receipt);
        }
        if (input.kind === 'receipt') return Response.json((await readCrmResult(input, input.kind)).receipt);
        assert.ok(['complete', 'completion'].includes(input.kind), 'No CRM task finalization is allowed');
        readback = await readCrmResult(input, input.kind);
        assert.deepEqual(readback.receipt, write.receipt);
        assert.equal(readback.noteId, write.noteId);
        const params = crmOperation(input.resultDigest);
        const complete = input.kind === 'complete';
        completion = await exact('task-runs/' + runId + '/completions/' + input.operationId, complete ? {
          assignment, claim, crmOperationId: input.crmOperationId, resultDigest: input.resultDigest,
        } : null, { method: complete ? 'PUT' : 'GET', headers: {
          'idempotency-key': input.operationId, 'x-bittrees-crm-proof': packet(readback.envelope),
          'x-bittrees-roles-decision': packet(decide('workflow:complete', input.operationId, crmResultAuthorityParameters(params))),
        } });
        if (complete && !forcedLoss) { forcedLoss = true; return Response.json({}, { status: 503 }); }
        terminalReads++;
        return Response.json(completion);
    }
    async function readCrmResult(input, operation) {
      // The existing source supports a protected non-mutating receipt lookup
      // before completion. It returns fresh signed evidence of the exact CRM note.
      const recovering = operation === 'completion';
      const op = recovering ? input : { kind: 'receipt', assignmentId: input.assignmentId,
        runId: input.runId, leaseId: input.leaseId, crmOperationId: input.crmOperationId };
      const params = { assignment, connectionId: pin.connectionId, runId, leaseId: claim.leaseId,
        crmOperationId: input.crmOperationId, operation: op.kind, resultDigest: hash(result),
        ...(recovering ? { operationId: input.operationId } : {}) };
      const signing = decide('workflow:complete', params.operationId ?? params.crmOperationId, crmResultAuthorityParameters(params));
      const proof = await exact('task-runs/' + runId + '/crm-result-lease', params, { headers: {
        'x-bittrees-roles-decision': packet(signing),
      } }).catch(async error => {
        const [row] = await sql`SELECT r.document->'crmCompletionReceipt' AS receipt, j.state, j.evidence_hash, j.lease_id
          FROM workflow_runs r JOIN workflow_device_jobs j ON j.run_id=r.id WHERE r.id=${runId}`;
        t.diagnostic(JSON.stringify({ operation, cms: input.crmOperationId, originalOperation: input.operationId, resultDigest: hash(result), row }));
        throw error;
      });
      const response = await source.call('result', op, recovering ? 'completed' : 'running', {
        'x-bittrees-workflow-lease': packet(proof), 'x-bittrees-roles-decision': packet(signing),
      });
      verifyCrmPredecessorReference(response.envelope, {
        assignmentDigest: hash(assignment), connectionId: pin.connectionId, runId, leaseId: claim.leaseId,
        crmOperationId: input.crmOperationId, resultDigest: hash(result),
      }, pem(pg.crm.publicKey));
      t.diagnostic('Verified signed CRM readback for ' + operation);
      return response;
    }

    return { forward, state: () => ({ claim, write, readback, completion, terminalReads, claims, writes, forcedLoss, intakes }) };
}
