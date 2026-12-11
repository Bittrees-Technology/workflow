import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { withDaoIntakeFixture } from './fixtures/dao-pilot-intake.mjs';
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
  await withDaoIntakeFixture(async ({ source, submit, sql, now }) => {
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
  });
});
