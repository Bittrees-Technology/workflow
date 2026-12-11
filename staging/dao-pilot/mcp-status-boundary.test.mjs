import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { StatusReadFixture, projectSource } from '../../../../dao-mcp-status-read-2026-12-07/adapter.mjs';
import { withDaoIntakeFixture } from '../../tests/fixtures/dao-pilot-intake.mjs';
import { observeDaoMcpStatus } from './mcp-status-observer.mjs';
import { DAO_PILOT_NAMESPACE, DAO_PILOT_SOURCE } from './namespace.mjs';

test('MCP staging status reaches the Workflows observer without promoting a heartbeat or an enqueue to success', async t => {
  const noNetwork = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected network request'); });
  const base = Date.parse('2026-12-07T08:00:00Z');
  let time = base;
  let transportMode = 'reachable';
  let reads = 0;
  let lastSuccessAt = base;
  let pause = null;
  let cursor = null;
  const binding = {
    enabled: true, purpose: 'synthetic-fixture-only',
    expiresAt: base + 7_200_000, opaqueHandle: 'stage_' + '1'.repeat(32),
    tenant: 'fixture-reader', subject: 'fixture-reader-subject', actorTokenHash: 'a'.repeat(64),
    projectId: 'workflow', sourceNamespace: DAO_PILOT_NAMESPACE, sourceSubject: 'fixture-scheduler',
    automationId: 'fixture-schedule',
  };
  const actor = {
    tenant: binding.tenant, subject: binding.subject, tokenHash: binding.actorTokenHash,
    projectIds: [binding.projectId], permissions: ['catalog:read', 'automation:read'],
    audience: 'https://mcp.bittrees.org', expiresAt: Math.max(Date.now(), binding.expiresAt) + 60_000,
  };
  const runScope = { tenant: binding.sourceNamespace, subject: binding.sourceSubject, automationId: binding.automationId };
  const snapshot = {
    manifest: { namespace: binding.sourceNamespace, stopAt: binding.expiresAt },
    heartbeat: {
      namespace: binding.sourceNamespace, at: base, scheduler: { state: 'running' },
      runner: { state: 'ready' }, sink: { state: 'ready' }, hold: null,
    },
    scheduler: {
      staging: { namespace: binding.sourceNamespace },
      automations: {
        [binding.automationId]: { ...runScope, projectId: binding.projectId, trigger: { type: 'schedule' }, nextAt: base + 300_000 },
      },
      runs: { initial: { ...runScope, scheduledFor: base } },
    },
    sink: { namespace: binding.sourceNamespace, receipts: {} },
  };
  const transport = {
    read() {
      reads++;
      if (transportMode === 'unavailable') throw new Error('Unreachable fixture');
      const projection = projectSource(snapshot, binding, time);
      return transportMode === 'invalid' ? { ...projection, unexpectedField: true } : projection;
    },
  };
  const options = { binding, transport, clock: () => time };
  const call = adapter => adapter.call(actor, [binding.projectId], 'staging_status_read', {});
  await assert.rejects(call(new StatusReadFixture(options)), /unavailable/);
  assert.equal(reads, 0);
  assert.equal(observeDaoMcpStatus().scheduler.state, 'disabled');
  const adapter = new StatusReadFixture({ ...options, enabled: true });

  async function frame(seconds, { corroborate = true, restart = false, changeProof = proof => proof } = {}) {
    time = base + seconds * 1000;
    const response = await call(adapter);
    const evidence = response.source && corroborate ? changeProof({
      source: DAO_PILOT_SOURCE, namespace: DAO_PILOT_NAMESPACE,
      opaqueHandle: response.source.opaqueHandle, sourceRevision: response.source.sourceRevision,
      lastNaturalTick: { outcome: 'scheduled-success', at: lastSuccessAt },
      queue: 'empty', pause,
    }) : null;
    const input = {
      enabled: true, expectedHandle: binding.opaqueHandle, now: time + 4000,
      response, sourceEvidence: evidence, cursor,
    };
    const observer = new URL('./mcp-status-observer.mjs', import.meta.url).href;
    const view = restart ? JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { readFileSync } from 'node:fs';
      import { observeDaoMcpStatus } from ${JSON.stringify(observer)};
      process.stdout.write(JSON.stringify(observeDaoMcpStatus(JSON.parse(readFileSync(0, 'utf8')))));
    `], { input: JSON.stringify(input), encoding: 'utf8' })) : observeDaoMcpStatus(input);
    cursor = view.scheduler.cursor;
    return { response, view };
  }

  await withDaoIntakeFixture(async ({ source, submit, sql }) => {
    const original = await submit(source);
    const occurrenceOnly = await frame(0, { corroborate: false });
    assert.equal(occurrenceOnly.response.source.lastScheduledOccurrenceAt, base);
    assert.equal(occurrenceOnly.view.scheduler.state, 'not-observed');
    assert.equal(occurrenceOnly.view.scheduler.alert, null);

    const fresh = await frame(0);
    assert.equal(fresh.view.scheduler.state, 'fresh-empty');
    assert.equal(fresh.view.scheduler.alert, null);
    assert.equal(fresh.view.piHeartbeat.freshness, 'fresh');
    pause = { eventId: '00000000-0000-4000-8000-000000000022', at: base + 60_000 };
    snapshot.heartbeat.at = pause.at;
    snapshot.heartbeat.scheduler.state = 'paused';
    const pauseSignalOnly = await frame(60, { corroborate: false });
    assert.equal(pauseSignalOnly.view.scheduler.state, 'source-read-invalid');
    const paused = await frame(60);
    assert.equal(paused.view.scheduler.state, 'paused');
    assert.deepEqual(paused.view.scheduler.pause, pause);
    assert.equal(paused.view.scheduler.alert, null);

    pause = null;
    snapshot.heartbeat.scheduler.state = 'running';
    snapshot.heartbeat.at = base + 120_000;
    assert.equal((await frame(270)).view.piHeartbeat.freshness, 'fresh');
    const lateHeartbeat = await frame(271);
    assert.equal(lateHeartbeat.view.piHeartbeat.ageMs, 151_000);
    assert.equal(lateHeartbeat.view.piHeartbeat.freshness, 'stale');
    assert.equal(lateHeartbeat.view.scheduler.state, 'fresh-empty');

    snapshot.scheduler.runs.unsuccessful = { ...runScope, scheduledFor: base + 840_000, status: 'failed' };
    snapshot.scheduler.runs.manual = { ...runScope, createdAt: base + 899_000 };
    const cutoff = await frame(900);
    assert.equal(cutoff.view.scheduler.state, 'fresh-empty');
    assert.equal(cutoff.view.scheduler.scheduledAgeMs, 900_000);
    assert.equal(cutoff.view.scheduler.lastManualSuccessAt, null);
    assert.equal(cutoff.response.source.holdPresent, false);

    const originalCursor = cursor;
    transportMode = 'unavailable';
    const offline = await frame(960);
    assert.equal(offline.view.transport, 'unavailable');
    assert.equal(offline.view.piHeartbeat, null);
    assert.equal(offline.view.scheduler.state, 'source-read-failed');
    assert.equal(offline.view.scheduler.alert, null);
    assert.equal(cursor, originalCursor);
    transportMode = 'invalid';
    const corrupt = await frame(960);
    assert.equal(corrupt.view.scheduler.state, 'source-read-invalid');
    assert.equal(cursor, originalCursor);

    transportMode = 'reachable';
    const stale = await frame(960);
    assert.equal(stale.view.transport, 'available');
    assert.equal(stale.view.scheduler.state, 'stale-scheduled-heartbeat');
    assert.equal(stale.view.scheduler.lastScheduledSuccessAt, base);
    assert.equal(stale.view.lastScheduledOccurrenceAt, base + 840_000);
    assert.equal(stale.view.lastManualEnqueuedAt, base + 899_000);
    assert.equal(stale.view.scheduler.scheduledAgeMs, 960_000);
    assert.equal(stale.view.scheduler.observerDelayMs, 4000);
    assert.ok(stale.view.scheduler.alert?.incidentId);

    const occurrenceWithoutProof = await frame(960, { corroborate: false });
    assert.equal(occurrenceWithoutProof.view.scheduler.state, 'source-read-invalid');
    assert.equal(occurrenceWithoutProof.view.scheduler.clearedIncidentId, null);
    const isolatedProof = await frame(960, {
      changeProof: proof => ({ ...proof, sourceRevision: '0'.repeat(64) }),
    });
    assert.equal(isolatedProof.view.scheduler.state, 'source-read-invalid');
    assert.equal((await frame(960)).view.scheduler.alert, null);
    const restarted = await frame(1020, { restart: true });
    assert.equal(restarted.view.scheduler.state, 'stale-scheduled-heartbeat');
    assert.equal(restarted.view.scheduler.alert, null);

    lastSuccessAt = base + 1080_000;
    snapshot.heartbeat.at = lastSuccessAt;
    snapshot.scheduler.runs.resumed = { ...runScope, scheduledFor: lastSuccessAt };
    assert.deepEqual(await submit(source), { runId: original.runId, replayed: true });
    const recovered = await frame(1080);
    assert.equal(recovered.view.scheduler.state, 'fresh-empty');
    assert.equal(recovered.view.scheduler.clearedIncidentId, stale.view.scheduler.alert.incidentId);
    assert.equal(recovered.view.scheduler.alert, null);
    assert.deepEqual(await sql`SELECT id FROM workflow_runs`, [{ id: original.runId }]);
    assert.deepEqual(await sql`SELECT run_id FROM workflow_device_jobs`, [{ run_id: original.runId }]);
  });
  assert.equal(noNetwork.mock.callCount(), 0);
});
