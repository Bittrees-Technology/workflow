import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createHandler, createPrivateNoteHost } from '../../api/index.mjs';
import { approveCrmNote, crmNoteReviewEnabled } from '../../lib/crm-note-review.mjs';
import { accessSnapshot } from '../../lib/workflow-authority.mjs';
import { canonical, DECISION_ENDPOINT, decisionMessage } from '../../lib/device-roles-proof.mjs';
import { withDaoIntakeFixture } from '../../tests/fixtures/dao-pilot-intake.mjs';
import { connectReadbackAdapters } from './workflow-note-readback-adapters.fixture.mjs';

const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const packet = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const publicPem = key => key.export({ type: 'spki', format: 'pem' });

const crmOrigin = process.env.DAO_NOTE_APPROVAL_SOURCE === 'crm';
test(crmOrigin ? 'CRM owner approval survives a native restart without duplicate effects'
  : 'protected note readbacks expose only exact live paused or committed metadata', { timeout: 112_000 }, async t => {
  if (crmOrigin) {
    assert.equal(process.env.DAO_COMPOSE_NOTE_READBACK, '1');
    assert.equal(process.env.DAO_NOTE_ACCEPTANCE_CASE, 'resume-before-forward');
  }
  const keys = generateKeyPairSync('ed25519');
  const origin = 'https://workflows-fixture.invalid';
  const noNetwork = () => assert.fail('Unexpected outbound request');
  t.mock.method(globalThis, 'fetch', noNetwork);
  await withDaoIntakeFixture(async ({ sql, owner, token, crmKey, issueCrmProof, source }) => {
    const env = {
      APP_ORIGIN: origin, DATABASE_URL: 'synthetic-only', WORKFLOW_DEVICE_WORKER_ENABLED: '1',
      WORKFLOW_CRM_ASSIGNMENT_CLAIM_ENABLED: '1', WORKFLOW_CRM_ASSIGNMENT_LIFECYCLE_ENABLED: '1',
      WORKFLOW_CRM_NOTE_REVIEW_ENABLED: '1', WORKFLOW_CRM_NOTE_READBACK_ENABLED: '0',
      WORKFLOW_PRIVATE_NOTE_APPROVAL_ENABLED: '0',
      WORKFLOW_MCP_DEVICE_TOKEN: token, WORKFLOW_CRM_ASSIGNMENT_PUBLIC_KEY: crmKey,
      ROLES_MCP_DECISION_PUBLIC_KEY: publicPem(keys.publicKey),
    };
    const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    t.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    Object.assign(process.env, env);
    const { workflowId, workspaceId: workspace, connectionId, tenant, principal, projectId } = source.scope;
    const runId = randomUUID();
    const crmOwner = randomUUID();
    const agent = generateKeyPairSync('ed25519');
    const credentialId = createHash('sha256').update(publicPem(agent.publicKey)).digest('hex');
    const pin = { tenant, workspace, connectionId, principal, credentialId, runtimeBindingDigest: 'a'.repeat(64), leaseId: randomUUID() };
    const assignment = { assignmentId: randomUUID(), taskId: randomUUID(), taskRevision: 2, workflowId, workflowRevision: 1, projectId, principal };
    const assignmentDigest = hash(assignment);
    const policyDigest = 'b'.repeat(64);
    const [policy] = await sql`SELECT document FROM roles_authority_policies WHERE digest='fixture-policy'`;
    await sql`INSERT INTO roles_authority_policies VALUES (${policyDigest},${policy.document}::jsonb)`;
    await sql`UPDATE roles_authority_head SET digest=${policyDigest}`;
    const runDoc = {
      name: 'Fictional note review', kind: 'automated', status: 'paused', definitionRevision: 1, crmNoteReview: true,
      steps: [{ mode: 'automated', status: 'pending', title: 'Review', description: 'Never disclose this content in a readback' }],
    };
    await sql`UPDATE workflow_definitions SET document=document||'{"site":"crm","control":"hub","kind":"automated"}'::jsonb WHERE id=${workflowId}`;
    await sql`INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document)
      VALUES (${runId},${workflowId},${owner},${assignment.assignmentId},${runDoc}::jsonb)`;
    await sql.query(readFileSync(new URL('../../migrations/004-crm-note-review.sql', import.meta.url), 'utf8'), []);
    await sql.query(readFileSync(new URL('../../migrations/005-crm-note-readback.sql', import.meta.url), 'utf8'), []);
    await sql`INSERT INTO workflow_crm_note_reviews
      (run_id,run_revision,workflow_id,workflow_revision,task_id,task_revision,project_id,connection_id,
       principal,tenant,workspace,credential_id,runtime_digest,runtime_lease_id,expires_at,crm_owner_id)
      VALUES (${runId},1,${workflowId},1,${assignment.taskId},2,${projectId},${connectionId},
       ${principal},${tenant},${workspace},${credentialId},${pin.runtimeBindingDigest},${pin.leaseId},
       now()+interval '10 minutes',${crmOwner})`;
    const session = randomUUID();
    const sessionHash = createHash('sha256').update(session).digest('hex');
    if (!crmOrigin) await sql`INSERT INTO workflow_sessions(hash,identity,expires_at,authenticated_at) VALUES
      (${sessionHash},${owner},now()+interval '10 minutes',now())`;
    const body = { version: 1, assignment, connectionId, originalRunId: runId, originalRunRevision: 1, destination: 'crm-task-note-only' };
    const parameters = tool => ({ tool, arguments: { connectionId, workflowId, assignmentDigest,
      ...(tool === 'workflow_claim' ? { operationId: assignment.assignmentId } : {}) } });
    const signDecision = (request, changes = {}) => {
      const now = Date.now();
      const decision = { version: 1, issuer: 'https://roles.bittrees.org', audience: 'https://mcp.bittrees.org', request,
        allowed: true, requiresSourceAuthorization: true, checkedAt: now, expiresAt: now + 4900,
        policyVersion: 1, policyDigest, leaseId: pin.leaseId, ...changes };
      return { decision, signature: sign(null, Buffer.from(decisionMessage(decision)), keys.privateKey).toString('base64') };
    };
    const proof = (tool, change = {}, decisionChange) => signDecision({
      version: 1, source: 'mcp.bittrees.org', audience: DECISION_ENDPOINT, requestId: randomUUID(),
      operationId: assignment.assignmentId, parametersDigest: hash(parameters(tool)), issuedAt: Date.now(),
      principal, tenant, workspace, credentialId, leaseId: pin.leaseId, runtimeBindingDigest: pin.runtimeBindingDigest,
      delegationId: null, stage: 'execute', project: 'workflow', resource: 'workflow:' + workflowId, action: 'workflow:claim',
      ...change,
    }, decisionChange);
    let resolveConsent = async () => ({ decision: proof('workflow_claim'), crmProof: issueCrmProof({
      kind: 'workflow-note-consent', originalRunId: runId, tenant, workspace, connectionId,
      assignmentDigest, destination: 'crm-task-note-only',
    }, Date.now() + 5000) });
    let opens = 0;
    const handlerOptions = {
      connect: () => { opens++; return sql; }, connectAuthority: () => sql, fetcher: noNetwork,
      readAdministration: noNetwork, readCrmNoteApproval: binding => resolveConsent(binding),
      reportFailure: reason => t.diagnostic(JSON.stringify(reason)),
    };
    let handler = createHandler(handlerOptions);
    const readbackCredentials = { crmSourceBearer: 'fixture-crm-' + randomUUID(), mcpCommittedBearer: 'fixture-mcp-' + randomUUID() };
    const trustedPin = { review: {
      owner, originalRunId: runId, originalRunRevision: 1, connectionId, tenant, workspace, credentialId,
      runtimeBindingDigest: pin.runtimeBindingDigest, leaseId: pin.leaseId, policyDigest, assignment,
      destination: 'crm-task-note-only',
    }, expiresAt: Date.now() + 110_000 };
    const call = async (path, body, headers, method = 'POST') => {
      let status, data;
      const responseHeaders = {};
      await handler({ url: '/api/' + path, method, headers, body }, {
        setHeader(key, value) { responseHeaders[key.toLowerCase()] = value; },
        status(value) { status = value; return this; }, json(value) { data = value; },
      });
      return { status, data, headers: responseHeaders };
    };
    const read = (phase, envelope, data = body, headers = {}, pathId = runId) =>
      call('task-runs/' + pathId + '/note-review/' + phase, data, {
        authorization: 'Bearer ' + (phase === 'paused' ? readbackCredentials.crmSourceBearer : readbackCredentials.mcpCommittedBearer),
        'x-bittrees-roles-decision': packet(envelope), ...headers,
      });
    const paused = () => read('paused', proof('workflow_crm_paused_note_readback'));
    const committed = () => read('committed', proof('workflow_crm_task'));
    assert.equal((await paused()).status, 404);
    assert.equal(opens, 0);
    process.env.WORKFLOW_CRM_NOTE_READBACK_ENABLED = '1';
    assert.equal((await read('paused', proof('workflow_claim'))).status, 404,
      'The ordinary handler conceals an unmounted private route even for a wrong-purpose proof.');
    assert.equal((await paused()).status, 404, 'A valid proof cannot mount a missing private binding.');
    assert.equal(opens, 0);
    process.env.WORKFLOW_PRIVATE_NOTE_APPROVAL_ENABLED = '1';
    handler = createPrivateNoteHost({
      current: () => trustedPin, readbackCredentials,
      decideClaim: async input => {
        assert.deepEqual(input.review, trustedPin.review);
        return proof('workflow_claim');
      },
      readPausedConsent: async () => {
        const consent = await resolveConsent(trustedPin.review);
        assert.ok(consent, 'The fixture source must supply current independent consent.');
        return JSON.parse(Buffer.from(consent.crmProof, 'base64url').toString());
      },
    }, handlerOptions);
    assert.equal(typeof handler, 'function');
    for (const [phase, envelope, data, headers, id] of [
      ['paused', proof('workflow_claim')],
      ['paused', proof('workflow_crm_task')],
      ['committed', proof('workflow_crm_paused_note_readback')],
      ['paused', proof('workflow_crm_paused_note_readback'), body, { cookie: '__Host-workflow=' + session }],
      ['paused', proof('workflow_crm_paused_note_readback'), body, { origin }],
      ['paused', proof('workflow_crm_paused_note_readback'), body, { authorization: 'Bearer ' + randomUUID() }],
      ['paused', proof('workflow_crm_paused_note_readback'), body, {}, randomUUID()],
      ['paused', proof('workflow_crm_paused_note_readback'), { ...body, ownerId: crmOwner }],
      ['paused', proof('workflow_crm_paused_note_readback', { audience: 'https://fixture.invalid' })],
      ['paused', proof('workflow_crm_paused_note_readback', {}, { expiresAt: Date.now() - 1 })],
      ['paused', proof('workflow_crm_paused_note_readback', {}, { allowed: false })],
    ]) assert.equal((await read(phase, envelope, data, headers, id)).status, 403,
      JSON.stringify({ phase, tool: envelope.decision.request.parametersDigest, data, headers, id }));
    assert.equal(opens, 0, 'Invalid transport and wrong-purpose proofs are rejected before storage.');
    for (const result of [
      await read('paused', proof('workflow_crm_paused_note_readback'), { ...body, originalRunRevision: 2 }),
      await read('paused', proof('workflow_crm_paused_note_readback', { workspace: randomUUID() })),
      await read('paused', proof('workflow_crm_paused_note_readback', {}, { policyDigest: 'f'.repeat(64) })),
      await committed(),
    ]) assert.equal(result.status, 403);
    const first = await paused();
    assert.equal(first.status, 200, JSON.stringify(first));
    assert.equal(first.headers['cache-control'], 'no-store');
    assert.deepEqual(first.data, { ...body, ownerId: crmOwner, tenant, workspace, credentialId,
      runtimeBindingDigest: pin.runtimeBindingDigest, runtimeLeaseId: pin.leaseId, operationId: assignment.assignmentId,
      status: 'paused', revoked: false, completeTask: false, expiresAt: first.data.expiresAt });
    await sql`UPDATE workflow_crm_note_reviews SET crm_owner_id=NULL`;
    assert.equal((await paused()).status, 403);
    await sql`UPDATE workflow_crm_note_reviews SET crm_owner_id=${crmOwner}`;
    let adapter;
    if (process.env.DAO_COMPOSE_NOTE_READBACK === '1') adapter = await connectReadbackAdapters({
      t, sql, owner, body, assignmentDigest, pin, agent, runId, policyDigest, keys, read, proof, signDecision, call, token, crmOrigin,
    });
    try {
      if (adapter) resolveConsent = adapter.issue;
      const approval = { action: 'approve-crm-note', confirmed: true, workflowId, runId, revision: 1 };
      if (crmOrigin) {
        assert.ok(crmNoteReviewEnabled(resolveConsent));
        const queued = await adapter.approveThroughCrm(() => approveCrmNote(sql, owner, workflowId, approval, {
          readApproval: resolveConsent, token,
          crmKey: process.env.WORKFLOW_CRM_ASSIGNMENT_PUBLIC_KEY, decisionKey: publicPem(keys.publicKey),
          refreshAuthority: identity => accessSnapshot(sql, identity, { authoritySql: sql, readProjectAdministration: noNetwork }),
        }));
        assert.deepEqual(queued, { id: runId, queued: true, replayed: false });
      } else {
        const queued = await call('runs/update', approval, { origin, cookie: '__Host-workflow=' + session });
        assert.equal(queued.status, 200, JSON.stringify(queued));
      }
      assert.equal((await paused()).status, 403);
      const after = await committed();
      assert.equal(after.status, 200, JSON.stringify(after));
      const { destination, ...record } = body;
      assert.deepEqual(after.data, { ...record, originalOperationId: assignment.assignmentId, owner, tenant, workspace,
        credentialId, runtimeBindingDigest: pin.runtimeBindingDigest, runtimeLeaseId: pin.leaseId, policyVersion: 1,
        policyDigest, reviewExpiresAt: after.data.reviewExpiresAt, queuedAt: after.data.queuedAt, readAt: after.data.readAt,
        revoked: false, runState: 'running', runRevision: 2, runAssignmentId: assignment.assignmentId,
        runAssignmentDigest: assignmentDigest, jobCount: 1, jobConnectionId: connectionId, jobIndex: 0, jobState: 'queued', approvalEventCount: 1 });
      await adapter?.inspect();
      if (adapter?.drivesNative) return;
      await sql`UPDATE workflow_crm_note_reviews SET revoked_at=now() WHERE run_id=${runId}`;
      assert.equal((await committed()).status, 403);
      await sql`UPDATE workflow_crm_note_reviews SET revoked_at=NULL,queued_policy_revision=NULL WHERE run_id=${runId}`;
      assert.equal((await committed()).status, 403);
      await sql`UPDATE workflow_crm_note_reviews SET queued_policy_revision=1 WHERE run_id=${runId}`;
      await sql`UPDATE workflow_device_jobs SET state='completed' WHERE run_id=${runId}`;
      assert.equal((await committed()).status, 403);
      await sql`UPDATE workflow_device_jobs SET state='queued' WHERE run_id=${runId}`;
      await sql`INSERT INTO workflow_events (id,actor,action,workflow_id,run_id)
        VALUES (${randomUUID()},${owner},'run.crm-note-approved',${workflowId},${runId})`;
      assert.equal((await committed()).status, 403);
      await sql`DELETE FROM workflow_events WHERE run_id=${runId}`;
      assert.equal((await committed()).status, 403);
      assert.equal((await sql`SELECT count(*)::int AS n FROM workflow_device_jobs`)[0].n, 1);
    } finally { await adapter?.close(); }
  }, { validForMs: 120_000 });
});
