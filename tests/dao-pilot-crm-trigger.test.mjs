import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { canonical } from '../lib/device-roles-proof.mjs';
import { crmAssignmentProofMessage, intakeCrmAssignment } from '../lib/crm-assignment-lifecycle.mjs';
import { grantDevice } from '../lib/device-worker.mjs';
import { prepareDaoPilotAssignment } from '../staging/dao-pilot/crm-trigger.mjs';
import { makeDaoSchedulerRead } from '../staging/dao-pilot/scheduler-health-fixture.mjs';
import { observeDaoSchedulerHealth, SCHEDULED_STALE_AFTER_MS } from '../staging/dao-pilot/scheduler-health.mjs';
import { makeDaoPilotTriggerFixture } from '../staging/dao-pilot/trigger-fixture.mjs';

const fixtureTime = '2026-12-07T08:04:00Z';
const fixture = () => makeDaoPilotTriggerFixture(fixtureTime);
const prepare = (input, asOf = fixtureTime) => prepareDaoPilotAssignment(input, asOf);

function useTemplate(input) {
  const { previousRevision, previouslyReady, ready, ...base } = input.event;
  input.event = {
    ...base, kind: 'template-started', eventId: randomUUID(), template: { ...input.approval.template },
  };
  return input;
}

test('approved ready crossing and template start yield the same typed intake for one tuple', () => {
  const input = fixture();
  const ready = prepare(input);
  const template = prepare(useTemplate(fixture()));
  assert.equal(ready.disposition, 'ready');
  assert.equal(template.disposition, 'ready');
  assert.notEqual(ready.eventId, template.eventId);
  assert.deepEqual(template.intake, ready.intake);
  assert.equal(ready.intake.body.assignment.taskRevision, input.currentTask.taskRevision);
  assert.equal(ready.intake.body.assignment.workflowRevision, input.scope.workflowRevision);
  assert.equal(ready.intake.validUntil, Date.parse(input.approval.expiresAt));
  assert.equal(ready.intake.body.assignment.assignmentId, ready.intake.assignmentId);
});

test('a different task revision or workflow revision requires its own approved assignment', () => {
  const original = prepare(fixture()).intake.assignmentId;
  const changedTask = fixture();
  changedTask.event.taskRevision = 3;
  changedTask.event.previousRevision = 2;
  changedTask.currentTask.taskRevision = 3;
  assert.equal(prepare(changedTask).reason, 'task-not-approved');
  changedTask.approval.taskRevision = 3;
  assert.notEqual(prepare(changedTask).intake.assignmentId, original);

  const changedWorkflow = fixture();
  changedWorkflow.scope.workflowRevision = 2;
  assert.equal(prepare(changedWorkflow).reason, 'task-not-approved');
  changedWorkflow.approval.workflowRevision = 2;
  assert.notEqual(prepare(changedWorkflow).intake.assignmentId, original);
});

test('ordinary edits, clearing Ready, old events, and unapproved template versions never prepare intake', () => {
  const readyEdit = fixture();
  readyEdit.event.previouslyReady = true;
  assert.deepEqual(prepare(readyEdit), { disposition: 'ignored', reason: 'no-ready-transition' });
  const cleared = fixture();
  cleared.event.ready = false;
  assert.deepEqual(prepare(cleared), { disposition: 'ignored', reason: 'no-ready-transition' });
  const changedTask = fixture();
  changedTask.currentTask.taskRevision++;
  assert.equal(prepare(changedTask).reason, 'task-revision-or-state-changed');
  const template = useTemplate(fixture());
  template.event.template.revision++;
  assert.equal(prepare(template).reason, 'start-not-approved');
});

test('rejects wrong tenant, unapproved task, expired or revoked scope, and foreign environments', () => {
  const cases = [
    [input => { input.event.tenant = 'other-tenant'; }, 'scope-mismatch'],
    [input => { input.currentTask.workspaceId = randomUUID(); }, 'scope-mismatch'],
    [input => { input.approval = null; }, 'task-not-approved'],
    [input => { input.approval.taskId = randomUUID(); }, 'task-not-approved'],
    [input => { input.approval.revoked = true; }, 'task-not-approved'],
    [input => { input.scope.expiresAt = fixtureTime; }, 'scope-inactive'],
    [input => { input.approval.expiresAt = fixtureTime; }, 'approval-inactive'],
  ];
  for (const [mutate, reason] of cases) {
    const input = fixture();
    mutate(input);
    assert.deepEqual(prepare(input), { disposition: 'held', reason });
  }
  const production = fixture();
  production.scope.source = 'production';
  assert.throws(() => prepare(production), /staging-fixture/);
  const foreign = fixture();
  foreign.event.namespace = 'another-pilot';
  assert.throws(() => prepare(foreign), /dao-unattended-pilot/);
});

test('protected intake has one synthetic run and job across redelivery and a natural scheduler recovery', async t => {
  const noNetwork = t.mock.method(globalThis, 'fetch', () => { throw new Error('Fixture must stay offline'); });
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE roles_identity_links(identity text PRIMARY KEY,profile_id uuid NOT NULL);
      CREATE TABLE roles_authority_head(singleton boolean PRIMARY KEY,revision integer,digest text);
      CREATE TABLE roles_authority_policies(digest text PRIMARY KEY,document jsonb);
    `);
    for (const path of ['schema.sql', 'sql/partnership-contract.sql']) {
      await db.exec(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
    }
    const sql = (parts, ...args) => sql.query(parts.reduce((q, part, index) => q + (index ? '$' + index : '') + part, ''), args);
    sql.query = async (statement, args) => (await db.query(statement, args)).rows;
    const now = new Date().toISOString();
    const source = makeDaoPilotTriggerFixture(now);
    const scope = source.scope;
    const owner = '0x' + 'a'.repeat(40);
    const policy = {
      expiresAt: scope.expiresAt,
      scopes: [{ id: 'workflow', mode: 'roles-authoritative' }],
      roles: [{ id: 'fixture-executor', scope: 'workflow', authentication: 'wallet', actions: ['workflow.execute'] }],
      grants: [{ role: 'fixture-executor', principal: owner, resources: [scope.workflowId], expiresAt: scope.expiresAt }],
      suspensions: [],
    };
    await sql`INSERT INTO roles_authority_policies VALUES ('fixture-policy', ${policy}::jsonb)`;
    await sql`INSERT INTO roles_authority_head VALUES (true, 1, 'fixture-policy')`;
    const workflow = { name: 'DAO pilot test', adapter: 'local-ai', steps: [{ title: 'Review' }] };
    await sql`INSERT INTO workflow_definitions (id, document) VALUES (${scope.workflowId}, ${workflow}::jsonb)`;
    await grantDevice(sql, owner, {
      id: scope.connectionId, workflowId: scope.workflowId, principal: scope.principal,
      tenant: scope.tenant, workspace: scope.workspaceId, label: 'Fixture Mac',
      expiresAt: scope.expiresAt, confirmed: true,
    });

    const keys = generateKeyPairSync('ed25519');
    const token = randomBytes(32).toString('hex');
    const crmKey = keys.publicKey.export({ format: 'pem', type: 'spki' });
    const submit = input => {
      const prepared = prepare(input, new Date().toISOString());
      if (prepared.disposition !== 'ready') return prepared;
      const { assignmentId, connectionId, validUntil, body } = prepared.intake;
      const issuedAt = Date.now();
      const proof = {
        version: 1, kind: 'assignment', issuer: 'https://crm.bittrees.org',
        audience: 'https://workflow.bittrees.org', connectionId,
        assignmentDigest: createHash('sha256').update(canonical(body.assignment)).digest('hex'),
        issuedAt, expiresAt: Math.min(issuedAt + 5000, validUntil),
      };
      const signature = sign(null, Buffer.from(crmAssignmentProofMessage(proof)), keys.privateKey).toString('base64');
      const headers = {
        authorization: 'Bearer ' + token,
        'x-bittrees-crm-proof': Buffer.from(JSON.stringify({ proof, signature })).toString('base64url'),
      };
      return intakeCrmAssignment(sql, assignmentId, headers, body, { token, crmKey, refreshAuthority: async () => {} });
    };
    const unapproved = { ...source, approval: null };
    assert.equal(submit(unapproved).disposition, 'held');
    assert.equal((await sql`SELECT count(*)::int AS count FROM workflow_runs`)[0].count, 0);

    const template = useTemplate(structuredClone(source));
    const outcomes = await Promise.all([submit(source), submit(source), submit(template)]);
    assert.equal(new Set(outcomes.map(result => result.runId)).size, 1);
    assert.equal(outcomes.filter(result => !result.replayed).length, 1);

    // Simulate health time separately from the real, short-lived fixture signing window.
    const firstScheduledAt = Date.parse(fixtureTime);
    const missedAt = firstScheduledAt + SCHEDULED_STALE_AFTER_MS + 60_000;
    const stale = observeDaoSchedulerHealth({
      enabled: true, now: missedAt,
      read: makeDaoSchedulerRead({ observedAt: missedAt, scheduledAt: firstScheduledAt }),
    });
    assert.ok(stale.alert?.incidentId);
    const recoveredAt = missedAt + 60_000;
    assert.deepEqual(await submit(source), { runId: outcomes[0].runId, replayed: true });
    const recovered = observeDaoSchedulerHealth({
      enabled: true, now: recoveredAt, cursor: stale.cursor,
      read: makeDaoSchedulerRead({ observedAt: recoveredAt, scheduledAt: recoveredAt }),
    });
    assert.equal(recovered.state, 'fresh-empty');
    assert.equal(recovered.clearedIncidentId, stale.alert.incidentId);

    assert.equal((await sql`SELECT count(*)::int AS count FROM workflow_runs`)[0].count, 1);
    const [run] = await sql`SELECT id, operation_id, document->>'crmAssignmentId' AS assignment FROM workflow_runs`;
    assert.equal(run.id, outcomes[0].runId);
    assert.equal(run.operation_id, prepare(source, now).intake.assignmentId);
    assert.equal(run.assignment, run.operation_id);
    assert.deepEqual(await sql`SELECT run_id FROM workflow_device_jobs`, [{ run_id: run.id }]);
    assert.equal(noNetwork.mock.callCount(), 0);
  } finally {
    await db.close();
  }
});
