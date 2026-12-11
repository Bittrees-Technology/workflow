import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { makeDaoSchedulerRead } from '../staging/dao-pilot/scheduler-health-fixture.mjs';
import {
  FIXTURE_OBSERVER_INTERVAL_MS, MAX_OBSERVATION_DELAY_MS, SCHEDULER_CADENCE_MS,
  SCHEDULED_STALE_AFTER_MS, observeDaoSchedulerHealth,
} from '../staging/dao-pilot/scheduler-health.mjs';

const start = Date.parse('2026-12-07T08:00:00Z');
const pauseEvent = { eventId: '00000000-0000-4000-8000-000000000022', at: start + 300_000 };
const poll = (observedAt, cursor = null, changes = {}, delay = 0) => observeDaoSchedulerHealth({
  enabled: true, now: observedAt + delay, cursor,
  read: makeDaoSchedulerRead({ observedAt, scheduledAt: start, ...changes }),
});

test('default-off observer is quiet and a current scheduled tick with no work is quiet', () => {
  assert.deepEqual(observeDaoSchedulerHealth(), {
    state: 'disabled', cursor: null, alert: null, clearedIncidentId: null,
  });
  const observedAt = start + SCHEDULER_CADENCE_MS;
  const healthy = poll(observedAt, null, { scheduledAt: observedAt }, 4_000);
  assert.equal(healthy.state, 'fresh-empty');
  assert.equal(healthy.alert, null);
  assert.equal(healthy.scheduledAgeMs, 0);
  assert.equal(healthy.observerDelayMs, 4_000);
  assert.equal(poll(observedAt, null, { scheduledAt: null, manualAt: observedAt }).state, 'not-observed');
});

test('manual successes cannot extend scheduled liveness, including the exact MCP age cutoff', () => {
  const cutoff = start + SCHEDULED_STALE_AFTER_MS;
  const fresh = poll(cutoff, null, { manualAt: cutoff }, 4_000);
  assert.equal(fresh.state, 'fresh-empty');
  assert.equal(fresh.scheduledAgeMs, 900_000);

  const nextRead = cutoff + FIXTURE_OBSERVER_INTERVAL_MS;
  const stale = poll(nextRead, fresh.cursor, { manualAt: nextRead }, 4_000);
  assert.equal(stale.state, 'stale-scheduled-heartbeat');
  assert.equal(stale.scheduledAgeMs, 960_000);
  assert.equal(stale.observerDelayMs, 4_000);
  assert.equal(stale.lastManualSuccessAt, nextRead);
  assert.equal(stale.alert.scheduledAt, start);
});

test('a stale outage emits once across repeated reads and a restarted consumer', () => {
  const firstStaleAt = start + SCHEDULED_STALE_AFTER_MS + FIXTURE_OBSERVER_INTERVAL_MS;
  const first = poll(firstStaleAt);
  assert.ok(first.alert?.incidentId);
  assert.equal(poll(firstStaleAt, first.cursor).alert, null);

  const observedAt = firstStaleAt + FIXTURE_OBSERVER_INTERVAL_MS;
  const input = {
    enabled: true, now: observedAt, cursor: first.cursor,
    read: makeDaoSchedulerRead({ observedAt, scheduledAt: start, manualAt: observedAt }),
  };
  const source = new URL('../staging/dao-pilot/scheduler-health.mjs', import.meta.url).href;
  const resumed = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync } from 'node:fs';
    import { observeDaoSchedulerHealth } from ${JSON.stringify(source)};
    process.stdout.write(JSON.stringify(observeDaoSchedulerHealth(JSON.parse(readFileSync(0, 'utf8')))));
  `], { input: JSON.stringify(input), encoding: 'utf8' }));
  assert.equal(resumed.state, 'stale-scheduled-heartbeat');
  assert.equal(resumed.alert, null);
  assert.equal(poll(observedAt).alert.incidentId, first.alert.incidentId, 'a retried delivery has the same incident ID');

  const recoveredAt = observedAt + FIXTURE_OBSERVER_INTERVAL_MS;
  const recovered = poll(recoveredAt, resumed.cursor, { scheduledAt: recoveredAt });
  assert.equal(recovered.state, 'fresh-empty');
  assert.equal(recovered.clearedIncidentId, first.alert.incidentId);
  assert.equal(recovered.cursor.outageAnchor, null);
  assert.equal(poll(recoveredAt, recovered.cursor, { scheduledAt: recoveredAt }).clearedIncidentId, null);
  const secondOutage = poll(recoveredAt + SCHEDULED_STALE_AFTER_MS + 1, recovered.cursor, { scheduledAt: recoveredAt });
  assert.notEqual(secondOutage.alert.incidentId, first.alert.incidentId);
});

test('deliberate pause is auditable and neither emits nor clears a stale outage', () => {
  const observedAt = start + SCHEDULED_STALE_AFTER_MS + 1;
  const paused = poll(observedAt, null, { pause: pauseEvent });
  assert.equal(paused.state, 'paused');
  assert.equal(paused.alert, null);
  assert.deepEqual(paused.pause, pauseEvent);

  const stale = poll(observedAt + 1, paused.cursor);
  const pausedAgain = poll(observedAt + 2, stale.cursor, { pause: { ...pauseEvent, at: observedAt + 2 } });
  assert.equal(pausedAgain.state, 'paused');
  assert.equal(pausedAgain.clearedIncidentId, null);
  assert.equal(pausedAgain.cursor.outageAnchor, start);
  const recoveredAt = observedAt + SCHEDULER_CADENCE_MS;
  const recovered = poll(recoveredAt, pausedAgain.cursor, { scheduledAt: recoveredAt });
  assert.equal(recovered.clearedIncidentId, stale.alert.incidentId);
});

test('failed and invalid reads are distinct from healthy or stale and retain the prior cursor', () => {
  const now = start + SCHEDULED_STALE_AFTER_MS + 1;
  const stale = poll(now);
  const input = { enabled: true, now, cursor: stale.cursor };
  const failed = observeDaoSchedulerHealth({ ...input, read: { status: 'failed' } });
  assert.equal(failed.state, 'source-read-failed');
  assert.equal(failed.alert, null);
  assert.equal(failed.cursor, stale.cursor);

  const sample = makeDaoSchedulerRead({ observedAt: now, scheduledAt: start });
  for (const read of [
    { ...sample, evidence: { ...sample.evidence, namespace: 'other-namespace' } },
    { ...sample, evidence: { ...sample.evidence, lastScheduledSuccessAt: now + 1 } },
    { ...sample, evidence: { ...sample.evidence, lastScheduledSuccessAt: start - 1 } },
    { ...sample, observedAt: now - MAX_OBSERVATION_DELAY_MS - 1 },
  ]) {
    const invalid = observeDaoSchedulerHealth({ ...input, read });
    assert.equal(invalid.state, 'source-read-invalid');
    assert.equal(invalid.alert, null);
    assert.equal(invalid.cursor, stale.cursor);
  }
  assert.equal(poll(now + 1, stale.cursor).alert, null);
});
