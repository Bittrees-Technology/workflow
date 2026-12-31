// Explicit local test only. Run from the reviewed CRM checkout, never an app entry point.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

export async function receiver(t, { pin, ownerId, bearer, readBearer, decide, call, crmKeys, rolesKey }) {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], { encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', 'HEAD'), '8c71f18bdaf4e76926e7639ed501ebe6e3deb868');
  assert.equal(git('status', '--porcelain', '--', 'lib', 'staging', 'app/api/private'), '');
  assert.equal(process.env.DATABASE_URL, 'synthetic-only');
  assert.equal(globalThis.crmPool, undefined);
  const from = resolve('package.json');
  const require = createRequire(from);
  const load = path => require('tsx/cjs/api').require(path, from);
  const db = new PGlite();
  const oldLeads = process.env.CRM_LEADS_ENABLED;
  t.after(async () => {
    delete globalThis.crmPool;
    if (oldLeads === undefined) delete process.env.CRM_LEADS_ENABLED;
    else process.env.CRM_LEADS_ENABLED = oldLeads;
    await db.close();
  });
  process.env.CRM_LEADS_ENABLED = 'true';
  const client = {
    async query(q, args = []) {
      const result = await db.query(q, args);
      return { ...result, rowCount: result.affectedRows || result.rows.length };
    },
    release() {},
  };
  globalThis.crmPool = { connect: async () => client, query: client.query };
  const { schema, transaction } = load('./lib/db.ts');
  const { workflowAssignmentSchema } = load('./lib/workflow-assignment-schema.mjs');
  const { reviewTaskConsents, changeTaskConsent, selectedTaskAuthority } = load('./lib/workflow-task-consent.ts');
  const { createPrivateWorkflowNoteIssuerIngress, CRM_NOTE_INGRESS } = load('./staging/workflow-note-issuer-private-ingress.ts');
  const { crmPrivateWorkflowNoteIngress } = load('./lib/workflow-note-ingress-registration.ts');
  const { currentNoteConsentParameters, verifyWorkflowPostapprovalConsent } = load('./staging/workflow-postapproval-consent-issuer.ts');
  const { workflowAssignmentSource } = load('./lib/workflow-assignment-source.ts');
  const { workflowAssignmentAuthority } = load('./lib/workflow-assignment-transport.mjs');
  const { createWorkflowAssignmentIssuer } = load('./lib/workflow-assignment-issuer.mjs');
  const { assignment, connectionId, credentialId, runtimeBindingDigest, leaseId, tenant, workspace,
    originalRunId, originalRunRevision, destination } = pin.review;
  const { taskId, taskRevision, projectId, assignmentId, principal } = assignment;
  const datasetId = randomUUID();
  const binding = { version: 1, connectionId, ownerId, datasetId, sourceWorkspace: workspace,
    principal, credentialId, runtimeLeaseId: leaseId, runtimeBindingDigest, tenant, workspace,
    approvedAt: Date.now() - 100, expiresAt: pin.expiresAt, completeTask: false,
    sourceConsent: 'selected-tasks', assignments: [assignment] };
  const env = {
    CRM_LEADS_ENABLED: 'true', CRM_WORKFLOW_ASSIGNMENTS_ENABLED: '1',
    CRM_WORKFLOW_PRIVATE_NOTE_HOST_ENABLED: '1', CRM_WORKFLOW_NOTE_CONSENT_ENABLED: '1',
    CRM_WORKFLOW_POSTAPPROVAL_CONSENT_ENABLED: '1', CRM_WORKFLOW_ROLES_DECISION_PUBLIC_KEY: rolesKey,
    CRM_WORKFLOW_ASSIGNMENT_BINDINGS_JSON: JSON.stringify([binding]),
    ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY: crmKeys.privateKey.export({ format: 'pem', type: 'pkcs8' }),
  };
  await db.exec(schema + '\n' + workflowAssignmentSchema);
  await db.query("INSERT INTO users(id,name) VALUES($1,'Fixture')", [ownerId]);
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Fixture')", [workspace]);
  await db.query("INSERT INTO members(workspace_id,user_id,role) VALUES($1,$2,'owner')", [workspace, ownerId]);
  await db.query("INSERT INTO records(id,workspace_id,kind,data) VALUES($1,$2,'projects',$3)", [projectId, workspace, {name:'Fixture'}]);
  await db.query("INSERT INTO records(id,workspace_id,kind,data,version) VALUES($1,$2,'tasks',$3,$4)",
    [taskId, workspace, { name:'Fixture', ownerId, projectId, status:'Open', category:'AI review', description:'Fixture' }, taskRevision]);
  await db.query("INSERT INTO lead_drafts(id,user_id,name) VALUES($1,$2,'Fixture')", [datasetId, ownerId]);
  await db.query("INSERT INTO dataset_connections(draft_id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '10 minutes')",
    [datasetId, ownerId, createHash('sha256').update(bearer).digest('hex')]);
  const { requests } = await reviewTaskConsents(ownerId, datasetId, env);
  assert.equal(requests.length, 1);
  const consent = action => changeTaskConsent(ownerId, { action, datasetId, reviewId: requests[0].reviewId }, env);
  const claim = params => encode(decide('workflow:claim', assignmentId, params));
  const readbacks = [];
  let readResult;
  let peer;
  const ingress = createPrivateWorkflowNoteIssuerIngress({
    env, pin: { binding, originalRunId, originalRunRevision },
    authenticatePrivatePeer: async () => peer,
    ports: {
      workflowsReadBearer: readBearer,
      readDecision: async ({ parameters }) => claim(parameters),
      async requestFromPrivateWorkflows(url, init) {
        const path = new URL(url).pathname.slice('/api/'.length);
        assert.ok(['paused','committed'].some(phase =>
          url === 'https://workflow.bittrees.org/api/task-runs/' + originalRunId + '/note-review/' + phase));
        const { status, data } = await call(path, JSON.parse(init.body), init);
        readbacks.push([path.split('/').at(-1), status]);
        return Object.defineProperty(Response.json(data, { status }), 'url', { value: url });
      },
    },
  });
  const base = 'https://crm.bittrees.org';
  for (const phase of ['paused','committed']) {
    const req = new Request(base + CRM_NOTE_INGRESS[phase], {method:'POST'});
    assert.equal((await crmPrivateWorkflowNoteIngress[phase](req)).status, 404);
  }
  const body = { version:1, connectionId, assignment, originalRunId, originalRunRevision, destination, purpose:'crm-note-delayed-pickup' };
  const pickup = async () => ingress.committed(new Request(base + CRM_NOTE_INGRESS.committed, {
    method:'POST', body:JSON.stringify(body), headers: { authorization:'Bearer '+bearer,
      'content-type':'application/json', 'x-bittrees-roles-decision':claim(currentNoteConsentParameters(body)) },
  }));
  return {
    consent, readbacks,
    setPeer(value) { peer = value; },
    async transport(url, init) {
      assert.equal(url, base + CRM_NOTE_INGRESS.paused);
      return Object.defineProperty(await ingress.paused(new Request(url, init)), 'url', { value:url });
    },
    async verifyPickup(readApproval) {
      assert.equal((await pickup()).status, 403, 'paused peer cannot request committed consent');
      peer = 'mcp-note-delayed-pickup';
      readbacks.length = 0;
      const response = await pickup();
      assert.deepEqual(readbacks, [['committed',200],['committed',200]]);
      assert.equal(response.status, 200);
      const packet = await response.json();
      const approval = await readApproval();
      const verify = snapshot => verifyWorkflowPostapprovalConsent(packet,
        { body, approval:snapshot, sourceWindowExpiresAt:binding.expiresAt },
        crmKeys.publicKey.export({type:'spki',format:'pem'}));
      verify(approval);
      assert.throws(() => verify({...approval,originalOperationId:randomUUID()}));
      assert.throws(() => verify({...approval,runAssignmentDigest:'0'.repeat(64)}));
      return encode(packet);
    },
    // Exercise the real committed-result issuer. The lease/authority port is
    // synthetic and confined to the claim returned by Workflow, never a device.
    async result(claim, crmOperationId, result) {
      const input = { assignmentId, connectionId, runId:originalRunId, leaseId:claim.leaseId, crmOperationId };
      const operation = {kind:'intake', assignmentId};
      const { parameters } = workflowAssignmentAuthority(assignment, connectionId, operation);
      const source = await workflowAssignmentSource(bearer, {version:1,connectionId,kind:'assignment',operation},
        {'x-bittrees-roles-decision':encode(decide('workflow:claim', assignmentId, parameters))}, env);
      assert.deepEqual(source.assignment, assignment);
      const issuer = createWorkflowAssignmentIssuer({
        transaction, privateKey:env.ROLES_ECOSYSTEM_REQUEST_PRIVATE_KEY,
        async authorize(client, {action, ...scope}) {
          assert.ok(['write','read-receipt'].includes(action));
          assert.deepEqual(scope, {assignment, connectionId, runId:claim.runId, leaseId:claim.leaseId, crmOperationId});
          const { deadline } = await selectedTaskAuthority(client, bearer, binding, projectId);
          return Math.min(deadline, claim.expiresAt);
        },
      });
      await assert.rejects(issuer.result(input), {status:403});
      await issuer.result({...input,result}, {write:true}); // lose reply
      readResult = () => issuer.result(input);
      const { envelope } = await readResult();
      await assert.rejects(issuer.result({...input,result:{summary:'Changed'}}, {write:true}), {status:403});
      assert.equal((await db.query('SELECT operation_id FROM crm_workflow_result_receipts')).rows.length, 1);
      return encode(envelope);
    },
    async revoke() {
      // A completed run also closes pickup. Isolate revocation with the same
      // source-only read immediately before and after the consent change.
      await readResult();
      await consent('revoke');
      await assert.rejects(readResult(), {status:403});
      assert.equal((await pickup()).status, 403);
      assert.equal((await db.query("SELECT data->>'status' AS status FROM records WHERE kind='tasks'")).rows[0].status, 'Open');
    },
  };
}
