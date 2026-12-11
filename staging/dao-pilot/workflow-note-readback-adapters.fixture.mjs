import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonical, requestMessage, verifyDecision } from '../../lib/device-roles-proof.mjs';
import { createCrmNoteApprovalHost } from './crm-note-approval-outbox.mjs';
import { openDisposableCrm } from './crm-postgres-source.fixture.mjs';
import { fixtureNote, fullNativeNote } from './workflow-note-full-native.fixture.mjs';
import { setupDelayedNativeReadback } from './workflow-note-delayed-native.fixture.mjs';

const local = (root, path) => pathToFileURL(resolve(root, path));
const publicPem = key => key.export({ type: 'spki', format: 'pem' });
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const packet = value => Buffer.from(JSON.stringify(value)).toString('base64url');

export async function connectReadbackAdapters({ t, sql, owner, body, assignmentDigest, pin, agent, runId,
  policyDigest, keys, read, proof, signDecision, call, token, crmOrigin = false }) {
  const { DAO_CRM_SOURCE: crm, DAO_MCP_SOURCE: mcp } = process.env;
  const delayed = process.env.DAO_COMPOSE_NOTE_DELAYED === '1';
  const full = process.env.DAO_NOTE_ACCEPTANCE_CASE;
  if (full) assert.ok(['success', 'reservation-loss', 'expired', 'revoked', 'resume-before-forward', 'hold-uncertain-forward'].includes(full));
  assert.ok(crm && mcp, 'Point both source variables at the reviewed local fixture sources');
  const [{ createWorkflowNoteConsentHandler }, { createWorkflowNoteReadback, workflowNoteCommittedReadRequest }, { RolesConsumer }] = await Promise.all([
    import(local(crm, 'staging/workflow-note-consent-issuer.ts')),
    import(local(mcp, 'src/service/workflow-note-readback.mjs')),
    import(local(mcp, 'src/service/roles-consumer.mjs')),
  ]);
  const { assignment } = body;
  const pg = await openDisposableCrm(crm);
  try {
    const source = await pg.fixture({ assignment, pin });
    Object.assign(source.env, {
      CRM_LEADS_ENABLED: 'true', CRM_WORKFLOW_NOTE_CONSENT_ENABLED: '1',
      ...(full ? { CRM_WORKFLOW_POSTAPPROVAL_CONSENT_ENABLED: '1' } : {}),
      CRM_WORKFLOW_ROLES_DECISION_PUBLIC_KEY: publicPem(keys.publicKey),
    });
    await pg.pool().query("UPDATE records SET version=$1 WHERE id=$2 AND kind='tasks'", [assignment.taskRevision, assignment.taskId]);
    const staged = await pg.reviewTaskConsents(source.owner, source.dataset, source.env);
    const [review] = staged.requests;
    assert.equal(staged.requests.length, 1);
    assert.equal(review.completeTask, false);
    const approveInCrm = actor => pg.changeTaskConsent(actor,
      { datasetId: source.dataset, reviewId: review.reviewId, action: 'approve' }, source.env);
    if (!crmOrigin) await approveInCrm(source.owner);
    await sql`UPDATE workflow_crm_note_reviews SET crm_owner_id=${source.owner} WHERE run_id=${runId}`;
    process.env.WORKFLOW_CRM_ASSIGNMENT_PUBLIC_KEY = publicPem(pg.crm.publicKey);
    if (full) {
      const fixtureEnvironment = { WORKFLOW_CRM_RESULT_LEASE_ENABLED: '1',
        ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY: pg.workflow.privateKey.export({ type: 'pkcs8', format: 'pem' }) };
      const prior = Object.fromEntries(Object.keys(fixtureEnvironment).map(key => [key, process.env[key]]));
      Object.assign(process.env, fixtureEnvironment);
      t.after(() => {
        for (const [key, value] of Object.entries(prior)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      });
      const binding = source.binding;
      assert.equal(binding.completeTask, false);
    }

    let pausedReads = 0, committedReads = 0, missingPostapprovalRead = 0;
    let consent;
    const issuer = createWorkflowNoteConsentHandler({
      env: source.env,
      readPausedReview: async candidate => {
        const response = await read('paused', proof('workflow_crm_paused_note_readback'), candidate);
        if (response.status !== 200) throw Error('Paused review held');
        pausedReads++;
        return response.data;
      },
    });
    const issueCrmRequest = decision => issuer(new Request('https://crm-fixture.invalid/workflow-note-consent', {
      method: 'POST', headers: { authorization: 'Bearer ' + source.bearer, 'x-bittrees-roles-decision': packet(decision) },
      body: JSON.stringify(body),
    }));
    const issue = async () => {
      const decision = proof('workflow_claim');
      const response = await issueCrmRequest(decision);
      if (crmOrigin && response.status === 403) return null;
      assert.equal(response.status, 200);
      consent = await response.json();
      return { crmProof: packet(consent), decision };
    };

    const actor = { tenant: pin.tenant, subject: 'fixture-native', tokenHash: 'a'.repeat(64),
      audience: 'https://mcp.bittrees.org', expiresAt: Date.now() + 120_000, permissions: ['workflow:execute'],
      projectIds: ['crm', 'workflow'], rolesAuthorityBinding: 'fixture-native' };
    const approvedAt = Date.now() - 50;
    const validator = { id: 'fixture-validator', revision: 'd'.repeat(64) };
    const criteria = [{ assignmentDigest, inputDigest: full ? hash(source.taskData.description) : 'e'.repeat(64),
      resultDigest: full ? hash(fixtureNote) : 'f'.repeat(64),
      evidenceReference: 'synthetic-evidence', reviewedAt: approvedAt }];
    const reviewed = {
      version: 1, assignment, originalRunId: runId, originalRunRevision: 1, originalOperationId: assignment.assignmentId,
      owner, actorTokenHash: actor.tokenHash, tenant: pin.tenant, subject: actor.subject, workspace: pin.workspace,
      bindingId: actor.rolesAuthorityBinding, connectionId: pin.connectionId, credentialId: pin.credentialId,
      runtimeBindingDigest: pin.runtimeBindingDigest, runtimeLeaseId: pin.leaseId, policyVersion: 1, policyDigest,
      approvedAt, expiresAt: approvedAt + (delayed || full ? 105_000 : 60_000), completeTask: false, nativeEpoch: randomUUID(),
      profileId: 'staged-local', modelDigest: full ? '8f68893c685c3ddff2aa3fffce2aa60a30bb2da65ca488b61fff134a4d1730e7' : 'c'.repeat(64),
      validator, criteria, ...(full ? { sourceWindowExpiresAt: source.binding.expiresAt } : {}),
    };
    const native = { ready: true, criteria, review: { version: 1, epoch: reviewed.nativeEpoch, approvedAt,
      expiresAt: reviewed.expiresAt, profileId: reviewed.profileId, modelDigest: reviewed.modelDigest, validator,
      completeTask: false, assignments: [assignment] } };
    const gateway = generateKeyPairSync('ed25519');
    const rolesConsumer = new RolesConsumer({
      gatewayKey: gateway.privateKey.export({ type: 'pkcs8', format: 'pem' }),
      decisionKey: publicPem(keys.publicKey),
      bindings: [{ id: actor.rolesAuthorityBinding, tenant: pin.tenant, subject: actor.subject, actorTokenHash: actor.tokenHash,
        workspace: pin.workspace, principal: pin.principal, credentialId: pin.credentialId, leaseId: pin.leaseId,
        runtimeBindingDigest: pin.runtimeBindingDigest, publicKey: publicPem(agent.publicKey),
        permissions: [{ project: 'workflow', resource: 'workflow:' + assignment.workflowId, action: 'workflow:claim' }] }],
      request: async (_url, init) => {
        const request = JSON.parse(init.body);
        const bytes = Buffer.from(requestMessage(request.request));
        assert.ok(verify(null, bytes, gateway.publicKey, Buffer.from(request.signature, 'base64')));
        assert.ok(verify(null, bytes, agent.publicKey, Buffer.from(request.principalSignature, 'base64')));
        return Response.json(signDecision(request.request));
      },
    });
    const readFreshConsent = async () => {
      const report = await pg.reviewTaskConsents(source.owner, source.dataset, source.env);
      return report.active.some(entry => entry.reviewId === review.reviewId && entry.request?.completeTask === false &&
        entry.request.tasks.some(task => task.id === assignment.taskId && task.version === assignment.taskRevision));
    };
    const recheck = context => {
      const decision = verifyDecision(context.decisionEnvelope, context.request, publicPem(keys.publicKey));
      assert.ok(decision.allowed);
      assert.equal(decision.policyDigest, policyDigest);
      assert.equal(context.request.operationId, assignment.assignmentId);
      assert.equal(context.request.credentialId, pin.credentialId);
    };
    const execution = full ? await fullNativeNote({ pg, mcp, crm, source, t, sql, assignment, runId,
      call: (path, payload, options) => call(path, payload, options.headers, options.method),
      pin, reviewed, native, token, consentCurrent: readFreshConsent, recheck, mode: full,
      claimParams: operationId => ({ tool: 'workflow_claim', arguments: {
        connectionId: pin.connectionId, workflowId: assignment.workflowId, assignmentDigest, operationId,
      } }),
      decide: (action, operationId, parameters) => proof(parameters.tool, {
        action, operationId, parametersDigest: hash(parameters),
      }),
    }) : null;
    let postIssuer;
    let postReads = 0;
    if (full) {
      const { createWorkflowPostapprovalConsentHandler } =
        await import(local(crm, 'staging/workflow-postapproval-consent-issuer.ts'));
      postIssuer = createWorkflowPostapprovalConsentHandler({
        env: source.env,
        readCommittedReview: async candidate => {
          const snapshot = await read('committed', proof('workflow_crm_task'), candidate);
          if (snapshot.status !== 200) throw Error('Committed review no longer current');
          return snapshot.data;
        },
      });
    }
    const nativeBoundary = delayed ? await setupDelayedNativeReadback({ pg, mcp, native, assignment }) : null;
    const adapterOptions = {
      enabled: true, rolesConsumer, crmPublicKey: publicPem(pg.crm.publicKey), readPins: () => [reviewed],
      readApprovalHint: async () => {
        const [row] = await sql`SELECT r.operation_id,n.queued_at FROM workflow_crm_note_reviews n
          JOIN workflow_runs r ON r.id=n.run_id WHERE n.run_id=${runId} AND n.queued_at IS NOT NULL`;
        return row ? { version: 1, originalRunId: runId, originalOperationId: row.operation_id, queuedAt: new Date(row.queued_at).getTime() } : null;
      },
      readApproval: async (target, context) => {
        assert.equal(target.originalRunId, body.originalRunId);
        assert.equal(context.request.operationId, assignment.assignmentId);
        const response = delayed || full
          ? await readUsingCanonicalRequest(workflowNoteCommittedReadRequest(target, context))
          : await read('committed', context.decisionEnvelope);
        assert.equal(response.status, 200);
        committedReads++;
        return response.data;
      },
      readConsent: async (_pin, context) => {
        if (full) {
          assert.ok(consent?.proof.expiresAt < Date.now(), 'Delayed pickup must outlast the first consent');
          postReads++;
          const response = await postIssuer(new Request('https://crm-fixture.invalid/workflow-postapproval-note-consent', {
            method: 'POST', headers: { authorization: 'Bearer ' + source.bearer, 'x-bittrees-roles-decision': packet(context.decisionEnvelope) },
            body: JSON.stringify({ ...body, purpose: 'crm-note-delayed-pickup' }),
          }));
          return response.ok ? response.json() : null;
        }
        if (!delayed) return consent;
        assert.ok(consent?.proof.expiresAt < Date.now(), 'The real timer must cross the original consent deadline');
        missingPostapprovalRead++;
        // The postapproval CRM issuer and its purpose-specific consumer verifier
        // are not wired here. Leave the offer held; never return consent above.
        return null;
      },
      readNativeCriteria: async () => native,
      readNativeAcceptance: execution?.readAcceptance ?? (async () => {
        if (delayed) throw Error('Exact durable native acceptance read is unavailable');
        return { state: 'absent' };
      }),
      handoffs: execution?.journal ?? nativeBoundary?.journal ?? { read: async () => null, compareAndSet: async () => assert.fail('Readback may not publish') },
    };
    async function readUsingCanonicalRequest(prepared) {
      return call(prepared.path.slice('/api/'.length), prepared.body, {
        ...prepared.headers, authorization: 'Bearer ' + token,
      }, prepared.method);
    }
    const invoke = async (adapter, method, ...args) => {
      const proofs = [];
      while (true) {
        try {
          return await adapter[method](proofs.length ? { ...actor, rolesProof: { proofs } } : actor,
            assignment.assignmentId, ...args);
        } catch (error) {
          const request = error.deviceChallenge?.request;
          if (!request || proofs.length >= 2) throw error;
          proofs.push({ request, signature: sign(null, Buffer.from(requestMessage(request)), agent.privateKey).toString('base64'),
            attestation: { request: { synthetic: true }, signature: 'fixture-runtime-only' } });
        }
      }
    };
    const inspect = () => invoke(createWorkflowNoteReadback(adapterOptions), 'inspect');
    assert.deepEqual(await inspect(), { state: 'held' });
    assert.equal(committedReads, 0);
    const runNatural = () => nativeBoundary.cycle((method, ...args) =>
      invoke(createWorkflowNoteReadback(adapterOptions), method, ...args));
    const before = delayed ? await runNatural() : null;
    const runFull = options => execution.cycle((method, ...args) =>
      invoke(createWorkflowNoteReadback(adapterOptions), method, ...args), options);
    if (full) {
      const pending = await runFull({ natural: false });
      assert.equal(pending.status.phase, 'held');
      assert.equal(pending.counts.assignment_service, 0);
      assert.equal(committedReads, 0);
    }
    return {
      issue, close: pg.close, drivesNative: Boolean(full),
      async approveThroughCrm(queue) {
        assert.ok(crmOrigin);
        const crmRows = async () => (await pg.pool().query(
          'SELECT count(*)::int AS n FROM crm_workflow_assignments')).rows[0].n;
        const jobs = () => sql`SELECT state,attempts FROM workflow_device_jobs WHERE run_id=${runId}`;
        assert.equal(await crmRows(), 0);
        assert.deepEqual(await jobs(), []);
        const unrelatedUser = randomUUID();
        await pg.pool().query('INSERT INTO users(id,name) VALUES($1,$2)', [unrelatedUser, 'Unrelated fixture user']);
        if (process.env.DAO_CRM_AUTO_QUEUE === '1') {
          const pool = pg.pool();
          await pool.query(readFileSync(new URL('./crm-note-approval-outbox.sql', import.meta.url), 'utf8'));
          await pool.query(`
            INSERT INTO crm_note_staging.approval_outbox
              (review_id,owner_id,dataset_id,operation_id,run_id,task_id,task_revision,workflow_id,workflow_revision,principal,expires_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,to_timestamp($11/1000.0))`,
          [review.reviewId, source.owner, source.dataset, assignment.assignmentId, runId,
            assignment.taskId, assignment.taskRevision, assignment.workflowId, assignment.workflowRevision,
            assignment.principal, Math.min(review.expiresAt, reviewed.expiresAt)]);
          const input = { datasetId: source.dataset, reviewId: review.reviewId, action: 'approve' };
          const currentOutbox = async () => (await pool.query(
            'SELECT state,operation_id FROM crm_note_staging.approval_outbox WHERE review_id=$1', [review.reviewId])).rows[0];
          let sends = 0, committedReadsForDelivery = 0;
          let firstAckLost = true;
          const hostOptions = {
            enabled: true, pool,
            pin: { ownerId: source.owner, datasetId: source.dataset, reviewId: review.reviewId,
              originalOperationId: assignment.assignmentId, originalRunId: runId },
            changeConsent: (owner, request) => pg.changeTaskConsent(owner, request, source.env),
            queue: async () => {
              sends++;
              assert.equal(sends, 1, 'No second protected queue request');
              assert.equal((await currentOutbox()).state, 'forwarding');
              const queued = await queue();
              assert.deepEqual(queued, { id: runId, queued: true, replayed: false });
              if (firstAckLost) throw Error('Fixture lost the committed Workflows reply');
              return { originalRunId: runId, originalOperationId: assignment.assignmentId };
            },
            readCommitted: async () => {
              committedReadsForDelivery++;
              const verified = await read('committed', proof('workflow_crm_task'));
              if (verified.status !== 200 || verified.data.jobCount !== 1 || verified.data.approvalEventCount !== 1) return null;
              return verified.data;
            },
          };
          const host = createCrmNoteApprovalHost(hostOptions);
          assert.deepEqual(await createCrmNoteApprovalHost().approve(source.owner, input), { state: 'held' });
          assert.deepEqual(await host.recover(), { state: 'held' });
          await assert.rejects(host.approve(unrelatedUser, input), { status: 403 });
          assert.deepEqual(await jobs(), []);
          assert.equal((await currentOutbox()).state, 'prepared');
          // This is the sole approval call. It automatically dispatches after
          // commit without a Workflows browser action or a manual queue call.
          assert.deepEqual(await host.approve(source.owner, input), { status: 'approved', delivery: 'held' });
          assert.deepEqual(await jobs(), [{ state: 'queued', attempts: 0 }]);
          assert.equal(await crmRows(), 0);
          assert.deepEqual(await currentOutbox(), { state: 'forwarding', operation_id: assignment.assignmentId });
          firstAckLost = false;
          const restarted = createCrmNoteApprovalHost(hostOptions);
          assert.deepEqual(await restarted.recover(), { state: 'queued' });
          assert.deepEqual(await restarted.recover(), { state: 'queued' });
          await assert.rejects(restarted.approve(source.owner, input), { status: 409 });
          assert.deepEqual(await currentOutbox(), { state: 'delivered', operation_id: assignment.assignmentId });
          assert.deepEqual(await jobs(), [{ state: 'queued', attempts: 0 }]);
          assert.equal(sends, 1);
          assert.equal(committedReadsForDelivery, 1);
          t.diagnostic('CRM approval automatically queued once. Outbox restart read the committed job after a lost reply.');
          return { id: runId, queued: true, replayed: false };
        }
        await assert.rejects(approveInCrm(unrelatedUser), error => error.status === 403 || error.status === 404);
        await assert.rejects(queue(), { status: 403 });
        assert.deepEqual(await jobs(), []);
        assert.deepEqual(await approveInCrm(source.owner), { status: 'approved' });
        assert.equal(await crmRows(), 0);
        assert.deepEqual(await jobs(), [], 'CRM approval does not itself queue a Workflows job');
        // Explicit local-only delivery of the committed approval. The existing
        // protected service independently verifies the CRM signer and Roles.
        const queued = await queue();
        assert.equal(queued.replayed, false);
        assert.deepEqual(await jobs(), [{ state: 'queued', attempts: 0 }]);
        await assert.rejects(approveInCrm(source.owner), { status: 409 });
        assert.deepEqual(await jobs(), [{ state: 'queued', attempts: 0 }]);
        t.diagnostic('CRM owner approval committed, one local staging handoff, zero Workflows browser approvals');
        return queued;
      },
      async inspect() {
        if (full) {
          if (full === 'revoked') await pg.changeTaskConsent(source.owner,
            { datasetId: source.dataset, reviewId: review.reviewId, action: 'revoke' }, source.env);
          const first = await runFull({ fault: full });
          const once = execution.state();
          let second, third;
          const restart = ['resume-before-forward', 'hold-uncertain-forward'].includes(full);
          if (restart || full === 'success' || full === 'reservation-loss') {
            assert.equal(first.status.assignments[0].attempts, 1, JSON.stringify(first));
            assert.equal(first.counts.native_note_acceptance, 1);
            if (restart) {
              assert.equal(once.transportAttempts, 0);
              assert.equal(once.modelRuns, 0);
            }
            second = await runFull();
            assert.equal(second.status.assignments[0].attempts, 1);
            if (full === 'resume-before-forward') {
              assert.equal(second.status.assignments[0].phase, 'completion-reconciliation', JSON.stringify(second));
              third = await runFull();
              assert.equal(third.status.assignments[0].attempts, 1);
            }
          }
          const end = execution.state();
          const job = await sql`SELECT run_id,state,attempts FROM workflow_device_jobs WHERE run_id=${runId}`;
          const [saved] = await sql`SELECT operation_id,document FROM workflow_runs WHERE id=${runId}`;
          const [task] = (await pg.pool().query("SELECT version,data->>'status' AS status FROM records WHERE id=$1", [assignment.taskId])).rows;
          assert.equal(saved.operation_id, assignment.assignmentId);
          assert.deepEqual(task, { version: assignment.taskRevision, status: 'Open' });
          const { rows: [counts] } = await pg.pool().query(`
            SELECT (SELECT count(*)::int FROM crm_workflow_assignments) AS assignments,
            (SELECT count(*)::int FROM crm_workflow_result_receipts) AS receipts,
            (SELECT count(*)::int FROM records WHERE kind='notes') AS notes`);
          if (full === 'success' || full === 'resume-before-forward') {
            if (full === 'success') {
              assert.equal(first.status.assignments[0].phase, 'completion-reconciliation', JSON.stringify(first));
              assert.equal(once.completion.operationId, end.completion.operationId);
              assert.equal(once.actualReceipt.receiptDigest, end.actualReceipt.receiptDigest);
            } else {
              assert.equal(end.continuations, 1);
              const row = await execution.journal.read(assignment.assignmentId);
              assert.equal(row.state, 'published');
              assert.ok(row.expiresAt < Date.now());
            }
            assert.equal((third ?? second).status.assignments[0].phase, 'completed', JSON.stringify(third ?? second));
            assert.ok(end.committedLossObserved);
            assert.deepEqual(counts, { assignments: 1, receipts: 1, notes: 1 });
            assert.deepEqual(job, [{ run_id: runId, state: 'completed', attempts: 1 }]);
            assert.deepEqual(saved.document.crmCompletionReceipt, { ...end.completion, crmOperationId: end.write.receipt.operationId });
            const { rows } = await pg.pool().query(
              "SELECT r.assignment_id,r.operation_id,r.run_id,r.result_digest,r.result,r.note_id FROM crm_workflow_result_receipts r JOIN records n ON n.id=r.note_id AND n.kind='notes' WHERE r.assignment_id=$1",
              [saved.operation_id]);
            assert.equal(rows.length, 1);
            const [linked] = rows;
            assert.equal(linked.assignment_id, end.actualReceipt.originalOperationId);
            assert.equal(linked.run_id, runId);
            assert.equal(linked.operation_id, saved.document.crmCompletionReceipt.crmOperationId);
            assert.equal(linked.note_id, end.write.noteId);
            assert.equal(linked.result_digest, end.completion.resultDigest);
            assert.deepEqual(linked.result, fixtureNote);
            assert.equal(second.counts.native_note_acceptance, 1);
            t.diagnostic(JSON.stringify({ originalOperationId: linked.assignment_id, crmWriteOperationId: linked.operation_id,
              completionOperationId: end.completion.operationId, nativeReceiptDigest: end.actualReceipt.receiptDigest,
              taskId: assignment.taskId, result: linked.result, nativeReceipts: second.counts.native_note_acceptance }));
            assert.deepEqual([end.modelRuns, end.claims, end.writes, end.intakes, end.terminalReads], [1, 1, 1, 1, 1]);
          } else {
            assert.equal(end.transportAttempts, 0);
            assert.equal(end.modelRuns, 0);
            assert.deepEqual(counts, { assignments: 0, receipts: 0, notes: 0 });
            assert.deepEqual(job, [{ run_id: runId, state: 'queued', attempts: 0 }]);
            assert.equal(saved.document.crmCompletionReceipt, undefined);
            if (full === 'reservation-loss' || full === 'hold-uncertain-forward') {
              assert.equal(second.status.phase, 'held');
              assert.equal(second.counts.native_note_acceptance, 1);
              if (full === 'hold-uncertain-forward') {
                assert.equal(end.possiblyForwarded, 1);
                assert.equal(end.continuations, 0);
              }
            } else assert.equal(first.counts.assignment_service, 0);
          }
          assert.ok(postReads > 0);
          t.diagnostic(JSON.stringify({ case: full, task, runId, operationId: assignment.assignmentId, postReads,
            cyclesMs: [first.ms, second?.ms, third?.ms], originalConsentExpiredByMs: Date.now() - consent.proof.expiresAt,
            job, crm: counts, receipt: end.actualReceipt, ack: end.ack, completion: end.completion, noteId: end.write?.noteId,
            modelRuns: end.modelRuns, nativeAttempts: second?.counts.assignment_service ?? first.counts.assignment_service,
            forwarded: end.transportAttempts, continued: end.continuations, uncertainForwards: end.possiblyForwarded }));
          return;
        }
        if (delayed) {
          const after = await runNatural();
          assert.equal(pausedReads, 2);
          assert.equal(committedReads, 1);
          assert.equal(missingPostapprovalRead, 1);
          assert.equal((await issueCrmRequest(proof('workflow_claim'))).status, 403);
          const crmCounts = await pg.pool().query(`
            SELECT (SELECT count(*)::int FROM crm_workflow_assignments) AS assignments,
            (SELECT count(*)::int FROM crm_workflow_result_receipts) AS receipts,
            (SELECT count(*)::int FROM records WHERE kind='notes') AS notes`);
          assert.deepEqual(crmCounts.rows[0], { assignments: 0, receipts: 0, notes: 0 });
          const [sourceTask] = (await pg.pool().query(
            "SELECT version,data->>'status' AS status FROM records WHERE id=$1", [assignment.taskId])).rows;
          assert.deepEqual(sourceTask, { version: assignment.taskRevision, status: 'Open' });
          const [run] = await sql`SELECT operation_id,document FROM workflow_runs WHERE id=${runId}`;
          assert.equal(run.operation_id, assignment.assignmentId);
          assert.equal(run.document.crmCompletionReceipt, undefined);
          assert.deepEqual(await sql`SELECT run_id,state,attempts FROM workflow_device_jobs WHERE run_id=${runId}`, [
            { run_id: runId, state: 'queued', attempts: 0 },
          ]);
          t.diagnostic(JSON.stringify({ runId, taskId: assignment.taskId, operationId: assignment.assignmentId,
            preApproval: before, postApprovalAfterRestart: after,
            originalConsentExpiredByMs: Date.now() - consent.proof.expiresAt,
            pausedReads, committedReads, missingPostapprovalRead, crmCounts: crmCounts.rows[0], sourceTask, workflowCompletions: 0 }));
          return;
        }
        const result = await inspect();
        assert.equal(result.state, 'eligible');
        assert.ok(result.validUntil <= consent.proof.expiresAt);
        assert.equal(pausedReads, 2);
        assert.equal(committedReads, 1);
        // The issuer must not renew an old pre-approval proof after promotion.
        assert.equal((await issueCrmRequest(proof('workflow_claim'))).status, 403);
        await delay(Math.max(0, consent.proof.expiresAt - Date.now()) + 15);
        assert.deepEqual(await inspect(), { state: 'held' });
        assert.equal(committedReads, 2, 'The expired CRM proof may not use a valid later Workflows receipt');
        if (process.env.DAO_PROBE_POSTAPPROVAL_ISSUER === '1') {
          const { createWorkflowPostapprovalConsentHandler, currentNoteConsentParameters } =
            await import(local(crm, 'staging/workflow-postapproval-consent-issuer.ts'));
          const postBody = { ...body, purpose: 'crm-note-delayed-pickup' };
          const authorization = proof('workflow_crm_postapproval_note_consent', {
            parametersDigest: hash(currentNoteConsentParameters(postBody)),
          });
          let proofReads = 0;
          const postIssuer = createWorkflowPostapprovalConsentHandler({
            env: { ...source.env, CRM_WORKFLOW_POSTAPPROVAL_CONSENT_ENABLED: '1' },
            readCommittedReview: async candidate => {
              const snapshot = await read('committed', proof('workflow_crm_task'), candidate);
              assert.equal(snapshot.status, 200);
              proofReads++;
              return snapshot.data;
            },
          });
          const response = await postIssuer(new Request('https://crm-fixture.invalid/workflow-postapproval-note-consent', {
            method: 'POST', headers: { authorization: 'Bearer ' + source.bearer, 'x-bittrees-roles-decision': packet(authorization) },
            body: JSON.stringify(postBody),
          }));
          assert.equal(response.status, 200);
          const fresh = await response.json();
          assert.equal(fresh.proof.kind, 'workflow-note-postapproval-consent');
          assert.equal(fresh.proof.audience, 'https://mcp.bittrees.org');
          assert.equal(fresh.proof.originalOperationId, assignment.assignmentId);
          assert.equal(proofReads, 2);
          let supplied = 0;
          const oldSchema = createWorkflowNoteReadback({
            ...adapterOptions,
            readConsent: async () => { supplied++; return fresh; },
            readNativeAcceptance: async () => { throw Error('Native receipt reader is intentionally absent'); },
          });
          assert.deepEqual(await invoke(oldSchema, 'inspect'), { state: 'held' });
          assert.equal(supplied, 1, 'MCP must reach and reject the genuine new source envelope');
          assert.ok(fresh.proof.expiresAt > Date.now(), 'A fresh proof must fail on schema, not expiry');
          t.diagnostic(JSON.stringify({ exactPostapprovalReads: proofReads, issuer: 'fresh', pinnedMcpVerdict: 'held',
            consentKind: fresh.proof.kind, consentAudience: fresh.proof.audience }));
        }
        const writes = await pg.pool().query(`
          SELECT (SELECT count(*)::int FROM crm_workflow_assignments) AS assignments,
          (SELECT count(*)::int FROM crm_workflow_result_receipts) AS results,
          (SELECT count(*)::int FROM records WHERE kind='notes') AS notes`);
        assert.deepEqual(writes.rows[0], { assignments: 0, results: 0, notes: 0 });
        t.diagnostic(JSON.stringify({ runId, assignmentId: assignment.assignmentId, pausedReads, committedReads,
          crmAssignments: 0, crmResults: 0, crmNotes: 0, eligible: true, expiredConsent: 'held', postApprovalRenewal: 'denied', postgres: pg.version }));
      },
    };
  } catch (error) {
    await pg.close();
    throw error;
  }
}
