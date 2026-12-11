import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createHandler } from '../../api/index.mjs';
import { crmAssignmentProofMessage } from '../../lib/crm-assignment-lifecycle.mjs';
import { canonical, DECISION_ENDPOINT, decisionMessage } from '../../lib/device-roles-proof.mjs';
import { withDaoIntakeFixture } from '../../tests/fixtures/dao-pilot-intake.mjs';
import { runApprovedNote } from './workflow-note-native.fixture.mjs';

const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const packet = value => Buffer.from(JSON.stringify(value)).toString('base64url');

test('explicit Workflows run approval queues one note job under current independent consent', { timeout: 125_000 }, async t => {
  let keys = generateKeyPairSync('ed25519');
  const origin = 'https://workflows-fixture.invalid';
  const noNetwork = () => assert.fail('Unexpected outbound request');
  t.mock.method(globalThis, 'fetch', noNetwork);
  await withDaoIntakeFixture(async ({ sql, owner, source, token, crmKey, issueCrmProof, submit }) => {
    const env = {
      APP_ORIGIN: origin, DATABASE_URL: 'synthetic-only', WORKFLOW_DEVICE_WORKER_ENABLED: '1',
      WORKFLOW_CRM_ASSIGNMENT_CLAIM_ENABLED: '1', WORKFLOW_CRM_ASSIGNMENT_LIFECYCLE_ENABLED: '1',
      WORKFLOW_CRM_NOTE_REVIEW_ENABLED: '0', WORKFLOW_MCP_DEVICE_TOKEN: token,
      WORKFLOW_CRM_ASSIGNMENT_PUBLIC_KEY: crmKey, ROLES_MCP_DECISION_PUBLIC_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }),
    };
    const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const { workflowId, connectionId, tenant, workspaceId: workspace, principal, projectId } = source.scope;
    const runId = randomUUID();
    const assignmentId = randomUUID();
    const taskId = randomUUID();
    const credentialId = 'c'.repeat(64);
    const runtimeBindingDigest = 'd'.repeat(64);
    const leaseId = randomUUID();
    const assignment = { assignmentId, taskId, taskRevision: 2, projectId, workflowId, workflowRevision: 1, principal };
    const runDocument = {
      name: 'Fictional note review', kind: 'automated', status: 'paused', definitionRevision: 1,
      crmNoteReview: true, steps: [{ mode: 'automated', status: 'pending', title: 'Review', description: 'Read one fixture task' }],
    };
    await sql`UPDATE workflow_definitions SET document=document||'{"site":"crm","control":"hub","kind":"automated"}'::jsonb WHERE id=${workflowId}`;
    await sql`INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document)
      VALUES (${runId},${workflowId},${owner},${assignmentId},${runDocument}::jsonb)`;
    await sql.query(readFileSync(new URL('../../migrations/004-crm-note-review.sql', import.meta.url), 'utf8'), []);
    await sql.query(readFileSync(new URL('../../migrations/005-crm-note-readback.sql', import.meta.url), 'utf8'), []);
    const addReview = () => sql`INSERT INTO workflow_crm_note_reviews
      (run_id,run_revision,workflow_id,workflow_revision,task_id,task_revision,project_id,connection_id,
       principal,tenant,workspace,credential_id,runtime_digest,runtime_lease_id,expires_at)
      VALUES (${runId},1,${workflowId},1,${taskId},2,${projectId},${connectionId},
       ${principal},${tenant},${workspace},${credentialId},${runtimeBindingDigest},${leaseId},now()+interval '10 minutes')`;
    const [policyRecord] = await sql`SELECT document FROM roles_authority_policies WHERE digest='fixture-policy'`;
    const policy = policyRecord.document;
    policy.roles[0].actions.push('workflow.history.read');
    const policyDigest = hash(policy);
    await sql`INSERT INTO roles_authority_policies VALUES (${policyDigest},${policy}::jsonb)`;
    await sql`UPDATE roles_authority_head SET digest=${policyDigest}`;
    const session = randomUUID();
    const sessionHash = createHash('sha256').update(session).digest('hex');
    await sql`INSERT INTO workflow_sessions(hash,identity,expires_at,authenticated_at) VALUES
      (${sessionHash},${owner},now()+interval '10 minutes',now())`;
    const decide = (action, operationId, parameters, change = {}) => {
      const now = Date.now();
      const request = {
        version: 1, source: 'mcp.bittrees.org', audience: DECISION_ENDPOINT, requestId: randomUUID(),
        operationId, principal, credentialId, leaseId, runtimeBindingDigest, delegationId: null,
        tenant, workspace, project: 'workflow', resource: 'workflow:' + workflowId, action,
        stage: 'execute', parametersDigest: hash(parameters), issuedAt: now,
      };
      const decision = {
        version: 1, issuer: 'https://roles.bittrees.org', audience: 'https://mcp.bittrees.org', request,
        allowed: true, requiresSourceAuthorization: true, checkedAt: now, expiresAt: now + 5000,
        policyVersion: 1, policyDigest, leaseId, ...change,
      };
      return { decision, signature: sign(null, Buffer.from(decisionMessage(decision)), keys.privateKey).toString('base64') };
    };
    const claimParams = operationId => ({
      tool: 'workflow_claim', arguments: { connectionId, workflowId, assignmentDigest: hash(assignment), operationId },
    });
    const noJob = async () => assert.deepEqual(await sql`SELECT id FROM workflow_device_jobs`, []);
    let mode;
    let reads = 0;
    let crmProofSigner = issueCrmProof;
    let crmConsentRead = async () => true;
    const readCrmNoteApproval = async binding => {
      reads++;
      assert.deepEqual(binding.assignment, assignment);
      assert.equal(binding.originalRunId, runId);
      assert.equal(binding.destination, 'crm-task-note-only');
      if (mode === 'unknown') throw Error('Fixture source read timed out');
      if (mode === 'revoked-crm' || !await crmConsentRead()) return null;
      const decision = decide('workflow:claim', assignmentId, claimParams(assignmentId),
        mode === 'revoked-agent' ? { allowed: false } : {});
      const crmProof = crmProofSigner({
        kind: 'workflow-note-consent', originalRunId: runId, tenant, workspace, connectionId,
        assignmentDigest: hash(mode === 'changed-task' ? { ...assignment, taskRevision: 3 } : assignment),
        destination: mode === 'other-destination' ? 'crm-task-status' : 'crm-task-note-only',
      }, Date.now() + (mode === 'expired' ? -10 : 8000));
      if (mode === 'race-device') await sql`UPDATE workflow_devices SET revoked_at=now() WHERE id=${connectionId}`;
      return { crmProof, decision };
    };
    // Trusted immutable host state, independent of browser input and stable after restart.
    const replayPin = { review: {
      owner, originalRunId: runId, originalRunRevision: 1, connectionId, tenant, workspace,
      credentialId, runtimeBindingDigest, leaseId, policyDigest, assignment, destination: 'crm-task-note-only',
    }, expiresAt: Date.now() + 110_000 };
    const readPrivateNoteReplayBinding = input => {
      assert.deepEqual(input, replayPin.review);
      return { deadline: replayPin.expiresAt, digest: hash(replayPin) };
    };
    const simulateApproval = (withReplayBinding = true) => createHandler({
      connect: () => sql, connectAuthority: () => sql, fetcher: noNetwork,
      readAdministration: noNetwork, readCrmNoteApproval,
      ...(withReplayBinding ? { readPrivateNoteReplayBinding } : {}), reportFailure: reason => t.diagnostic(JSON.stringify(reason)),
    });
    let handler = simulateApproval();
    let loseApprovalReply = false;
    const call = async (path, body, { method = 'POST', headers = null } = {}) => {
      let status, data;
      await handler({ url: '/api/' + path, method, headers: headers || { origin, cookie: '__Host-workflow=' + session }, body }, {
        setHeader() {}, status(value) { status = value; return this; }, json(value) { data = value; },
      });
      if (loseApprovalReply && status === 200 && data?.queued && !data.replayed) {
        loseApprovalReply = false;
        throw Error('Fixture lost committed approval reply');
      }
      return { status, data };
    };
    const review = { action: 'approve-crm-note', confirmed: true, workflowId, runId, revision: 1 };
    const approve = (change = {}) => call('runs/update', { ...review, ...change });
    assert.equal((await approve()).status, 503);
    process.env.WORKFLOW_CRM_NOTE_REVIEW_ENABLED = '1';
    assert.equal((await approve()).status, 409);
    await addReview();
    const competingRun = randomUUID();
    await sql`INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document)
      VALUES (${competingRun},${workflowId},${owner},${randomUUID()},${runDocument}::jsonb)`;
    await assert.rejects(sql`INSERT INTO workflow_crm_note_reviews
      (run_id,run_revision,workflow_id,workflow_revision,task_id,task_revision,project_id,connection_id,
       principal,tenant,workspace,credential_id,runtime_digest,runtime_lease_id,expires_at)
      SELECT ${competingRun}::uuid,run_revision,workflow_id,workflow_revision,task_id,task_revision,project_id,connection_id,
       principal,tenant,workspace,credential_id,runtime_digest,runtime_lease_id,expires_at
      FROM workflow_crm_note_reviews WHERE run_id=${runId}`, { code: '23505' });
    assert.equal((await approve({ runId: competingRun })).status, 409);
    await sql`DELETE FROM workflow_runs WHERE id=${competingRun}`;
    const projected = await call('runs', null, { method: 'GET' });
    assert.equal(projected.data.runs[0].noteReview.task_id, taskId);
    for (const body of [{ revision: 2 }, { runId: randomUUID() }, { confirmed: false }, { taskId }, { connectionId }]) {
      assert.ok([400, 409].includes((await approve(body)).status), JSON.stringify(body));
    }
    assert.equal(reads, 0);
    for (mode of ['expired', 'changed-task', 'other-destination', 'revoked-agent', 'revoked-crm', 'unknown', 'race-device']) {
      const held = await approve();
      assert.equal(held.status, { expired: 403, 'changed-task': 409, 'other-destination': 403,
        'revoked-agent': 403, 'revoked-crm': 403, unknown: 503, 'race-device': 409 }[mode], JSON.stringify({ mode, held }));
      await noJob();
    }
    await sql`UPDATE workflow_devices SET revoked_at=NULL WHERE id=${connectionId}`;
    await sql`UPDATE workflow_crm_note_reviews SET revoked_at=now() WHERE run_id=${runId}`;
    assert.equal((await approve()).status, 409);
    await sql`UPDATE workflow_crm_note_reviews SET revoked_at=NULL WHERE run_id=${runId}`;
    // A CRM assignment proof by itself may not bypass this reserved review run.
    const headers = { authorization: 'Bearer ' + token, 'x-bittrees-crm-proof': issueCrmProof({
      kind: 'assignment', connectionId, assignmentDigest: hash(assignment),
    }, Date.now() + 5000) };
    const intakePath = 'task-assignments/' + assignmentId + '/intake';
    assert.equal((await call(intakePath, { assignment }, { headers })).status, 409);
    await noJob();
    let native;
    if (process.env.DAO_COMPOSE_NOTE_NATIVE === '1') {
      native = await runApprovedNote({
        t, call, sql, assignment, runId,
        pin: { connectionId, tenant, workspace, principal, credentialId, runtimeBindingDigest, leaseId },
        configure: ({ reader, crmPrivateKey, crmPublicKey, workflowPrivateKey, rolesKeys }) => {
          crmConsentRead = reader;
          keys = rolesKeys;
          process.env.ROLES_MCP_DECISION_PUBLIC_KEY = keys.publicKey.export({ type: 'spki', format: 'pem' });
          process.env.WORKFLOW_CRM_ASSIGNMENT_PUBLIC_KEY = crmPublicKey;
          t.after(() => { delete process.env.WORKFLOW_CRM_RESULT_LEASE_ENABLED; delete process.env.ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY; });
          process.env.WORKFLOW_CRM_RESULT_LEASE_ENABLED = '1';
          process.env.ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY = workflowPrivateKey;
          crmProofSigner = (fields, validUntil) => {
            const issuedAt = Date.now();
            const proof = { version: 1, issuer: 'https://crm.bittrees.org', audience: 'https://workflow.bittrees.org',
              ...fields, issuedAt, expiresAt: Math.min(issuedAt + 5000, validUntil) };
            return packet({ proof, signature: sign(null, Buffer.from(crmAssignmentProofMessage(proof)), crmPrivateKey).toString('base64') });
          };
        }, decide, claimParams, token, intakePath,
      });
    }
    try {
      mode = undefined;
      loseApprovalReply = true;
      await assert.rejects(approve(), /Fixture lost committed approval reply/);
      assert.equal((await sql`SELECT count(*)::int AS n FROM workflow_device_jobs`)[0].n, 1);
      const readsBeforeReplay = reads;
      mode = 'unknown'; // Recovery must use the committed SQL receipt, not request fresh paused consent.
      handler = simulateApproval(false);
      assert.equal((await approve()).status, 409, 'A missing trusted replay binding stays held.');
      handler = simulateApproval();
      const replay = await Promise.all([approve(), approve()]);
      assert.deepEqual(replay, Array(2).fill({ status: 200, data: { id: runId, queued: true, replayed: true } }));
      assert.equal(reads, readsBeforeReplay, 'Lost-reply recovery does not reissue paused consent.');
      assert.deepEqual(await sql`SELECT run_id,connection_id,state FROM workflow_device_jobs`, [
        { run_id: runId, connection_id: connectionId, state: 'queued' },
      ]);
      assert.deepEqual(await sql`SELECT action FROM workflow_events WHERE run_id=${runId}`, [{ action: 'run.crm-note-approved' }]);
      assert.equal((await call('runs/update', { ...review, revision: 2, action: 'complete' })).status, 409);
      const badCompletion = await call('task-runs/' + runId + '/completions/' + randomUUID(), {},
        { method: 'PUT', headers: { authorization: 'Bearer ' + token } });
      assert.equal(badCompletion.status, 403);
      assert.equal((await sql`SELECT document FROM workflow_runs WHERE id=${runId}`)[0].document.status, 'running');
      const terminal = await native?.complete();
      t.diagnostic(JSON.stringify({ runId, assignmentId, taskId, queued: 1, reviewEvents: 1, terminal }));
    } finally { await native?.close(); }
  }, { validForMs: 150_000 });
});
