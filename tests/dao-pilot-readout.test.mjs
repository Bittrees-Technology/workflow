import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatPilotReadout, projectPilotReadout } from '../staging/dao-pilot/readout.mjs';

const fixtureUrl = new URL('../staging/dao-pilot/example.json', import.meta.url);
const fixture = JSON.parse(readFileSync(fixtureUrl, 'utf8'));
const fixtureTime = '2026-12-07T08:04:00Z';
const project = (snapshot = fixture, at = fixtureTime) => projectPilotReadout(snapshot, at);
const display = (snapshot, at) => formatPilotReadout(project(snapshot, at));

test('staging entry point displays scheduler, heartbeat, completion and pause evidence', () => {
  const command = fileURLToPath(new URL('../staging/dao-pilot/show.mjs', import.meta.url));
  const output = execFileSync(process.execPath, [command, fileURLToPath(fixtureUrl), fixtureTime], { encoding: 'utf8' });
  assert.match(output, /staging fixture/);
  assert.match(output, /Last scheduled tick: 2026-12-07T08:03:00Z \| no new work/);
  assert.match(output, /Runner: heartbeat current/);
  assert.match(output, /Last completion: 2026-12-07T07:58:00Z \| CRM and Workflows receipts match/);
  assert.ok(output.includes(`Assignment: ${fixture.lastCompletion.assignmentId}`));
  assert.ok(output.includes(fixture.lastCompletion.crm.operationId));
  assert.ok(output.includes(fixture.lastCompletion.workflow.operationId));
  assert.match(output, /Held: 2026-12-07T08:02:45Z \| source-unavailable/);
  assert.match(output, /Retry: 2026-12-07T08:06:00Z \| recorded; scheduler paused/);
  assert.ok(output.includes(`Actor: fixture:operator | Event: ${fixture.scheduler.pause.eventId} | Reason: operator-review`));
});

test('an idle tick does not mask a stale runner at the exact freshness cutoff', () => {
  assert.equal(project(fixture, '2026-12-07T08:05:09.999Z').runnerStatus, 'current');
  const stale = project(fixture, '2026-12-07T08:05:10Z');
  assert.equal(stale.runnerStatus, 'stale');
  assert.match(formatPilotReadout(stale), /Last scheduled tick: .*no new work\nRunner: heartbeat stale; runner unavailable/);
  assert.equal(stale.lastCompletion.matched, true);
});

test('a reported stop and an absent heartbeat differ, and a newer heartbeat supersedes a stop', () => {
  const snapshot = structuredClone(fixture);
  snapshot.runner.lastHeartbeatAt = null;
  assert.match(display(snapshot), /Runner: no heartbeat observed/);
  snapshot.runner.reportedStoppedAt = '2026-12-07T08:03:30Z';
  assert.match(display(snapshot), /Runner: reported stopped/);
  snapshot.runner.lastHeartbeatAt = '2026-12-07T08:03:40Z';
  assert.match(display(snapshot), /Runner: heartbeat current/);
});

test('a due retry stays held and a pause remains visible after the runner becomes stale', () => {
  const snapshot = structuredClone(fixture);
  const dueAt = snapshot.pending.retryAt;
  const paused = display(snapshot, dueAt);
  assert.match(paused, /heartbeat stale/);
  assert.match(paused, /recorded; scheduler paused/);
  assert.ok(paused.includes(snapshot.pending.operationId));
  snapshot.scheduler.pause = { state: 'unpaused' };
  assert.match(display(snapshot), /Retry: .*scheduled/);
  assert.match(display(snapshot, dueAt), /due; awaiting scheduler evidence/);
  snapshot.pending.retryAt = null;
  assert.match(display(snapshot), /Retry: none scheduled/);
});

test('a different CRM operation or result digest leaves the completion unverified', () => {
  const snapshot = structuredClone(fixture);
  snapshot.lastCompletion.workflow.crmOperationId = fixture.pending.operationId;
  assert.match(display(snapshot), /Last completion: unverified \| Receipt mismatch/);
  snapshot.lastCompletion.workflow.crmOperationId = snapshot.lastCompletion.crm.operationId;
  snapshot.lastCompletion.workflow.resultDigest = 'b'.repeat(64);
  assert.equal(project(snapshot).lastCompletion.matched, false);
  snapshot.lastCompletion = null;
  assert.match(display(snapshot), /Last completion: none observed/);
});

test('rejects live input, missing pause evidence, future events, and invalid dispatch or retry records', () => {
  assert.throws(() => project({ ...fixture, source: 'production' }), /source/);
  assert.throws(() => project({ ...fixture, namespace: 'another-pilot' }), /namespace/);
  assert.throws(() => project({ ...fixture, version: 1 }), /version/);
  const snapshot = structuredClone(fixture);
  delete snapshot.scheduler.pause.eventId;
  assert.throws(() => project(snapshot), /scheduler\.pause\.eventId/);
  snapshot.scheduler.pause = { state: 'unknown' };
  assert.match(display(snapshot), /Pause: unknown/);
  snapshot.scheduler.lastTick.outcome = 'dispatched';
  assert.throws(() => project(snapshot), /scheduler\.lastTick/);
  snapshot.scheduler.lastTick.operationId = fixture.pending.operationId;
  snapshot.pending.retryAt = '2026-12-07T08:00:00Z';
  assert.throws(() => project(snapshot), /pending/);
  assert.throws(() => project(fixture, '2026-12-07T08:03:19Z'), /after the readout time/);
});
