import { z } from 'zod';

const timestamp = z.iso.datetime();
const operationId = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const auditLabel = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:_.-]{0,95}$/);

const snapshotSchema = z.strictObject({
  version: z.literal(1),
  source: z.literal('staging-fixture'),
  pilotId: auditLabel,
  scheduler: z.strictObject({
    lastTick: z.strictObject({
      at: timestamp,
      outcome: z.enum(['idle', 'dispatched', 'held', 'paused']),
      operationId: operationId.nullable(),
    }).refine(tick => tick.outcome !== 'dispatched' || tick.operationId !== null).nullable(),
    pause: z.discriminatedUnion('state', [
      z.strictObject({ state: z.literal('unknown') }),
      z.strictObject({ state: z.literal('unpaused') }),
      z.strictObject({
        state: z.literal('paused'),
        eventId: operationId,
        at: timestamp,
        actor: auditLabel,
        reason: auditLabel,
      }),
    ]),
  }),
  runner: z.strictObject({
    lastHeartbeatAt: timestamp.nullable(),
    staleAfterSeconds: z.number().int().positive(),
    reportedStoppedAt: timestamp.nullable(),
  }),
  pending: z.strictObject({
    operationId,
    at: timestamp,
    reason: auditLabel,
    retryAt: timestamp.nullable(),
  }).refine(pending => pending.retryAt === null || Date.parse(pending.retryAt) >= Date.parse(pending.at)).nullable(),
  lastCompletion: z.strictObject({
    at: timestamp,
    crm: z.strictObject({ operationId, resultDigest: digest }),
    workflow: z.strictObject({
      operationId,
      crmOperationId: operationId,
      resultDigest: digest,
    }),
  }).nullable(),
});

export function projectPilotReadout(input, asOf) {
  const parsed = snapshotSchema.safeParse(input);
  if (!parsed.success) {
    const fields = parsed.error.issues.map(issue => issue.path.join('.') || 'snapshot');
    throw new Error('Invalid staging fixture fields: ' + [...new Set(fields)].join(', '));
  }
  const snapshot = parsed.data;
  const observedAt = Date.parse(timestamp.parse(asOf));
  const { scheduler, runner, pending, lastCompletion } = snapshot;
  const { lastTick, pause } = scheduler;
  const events = [
    lastTick?.at, pause.at, runner.lastHeartbeatAt,
    runner.reportedStoppedAt, pending?.at, lastCompletion?.at,
  ];
  if (events.some(at => at && Date.parse(at) > observedAt)) {
    throw new Error('A recorded event is after the readout time.');
  }

  const heartbeat = runner.lastHeartbeatAt && Date.parse(runner.lastHeartbeatAt);
  const stopped = runner.reportedStoppedAt && Date.parse(runner.reportedStoppedAt);
  let runnerStatus = 'unknown';
  if (stopped !== null && (heartbeat === null || stopped >= heartbeat)) {
    runnerStatus = 'stopped';
  } else if (heartbeat !== null) {
    runnerStatus = observedAt - heartbeat >= runner.staleAfterSeconds * 1000 ? 'stale' : 'current';
  }

  return {
    ...snapshot,
    asOf,
    runnerStatus,
    lastCompletion: lastCompletion && {
      ...lastCompletion,
      matched: lastCompletion.crm.operationId === lastCompletion.workflow.crmOperationId
        && lastCompletion.crm.resultDigest === lastCompletion.workflow.resultDigest,
    },
    retryDue: Boolean(pending?.retryAt && Date.parse(pending.retryAt) <= observedAt),
  };
}

export function formatPilotReadout(view) {
  const { lastTick, pause } = view.scheduler;
  const { runner, pending, lastCompletion } = view;
  const tickLabel = {
    idle: 'no new work',
    dispatched: 'work dispatched',
    held: 'held',
    paused: 'paused',
  };
  const runnerLabel = {
    unknown: 'no heartbeat observed',
    stopped: 'reported stopped',
    stale: 'heartbeat stale; runner unavailable',
    current: 'heartbeat current',
  };
  const lines = [
    'DAO unattended pilot | staging fixture',
    `Pilot: ${view.pilotId} | As of: ${view.asOf}`,
    lastTick
      ? `Last scheduled tick: ${lastTick.at} | ${tickLabel[lastTick.outcome]}`
        + (lastTick.operationId ? ` | Operation: ${lastTick.operationId}` : '')
      : 'Last scheduled tick: none observed',
    `Runner: ${runnerLabel[view.runnerStatus]}`,
    `Last heartbeat: ${runner.lastHeartbeatAt ?? 'none observed'} | Stale at ${runner.staleAfterSeconds}s`,
  ];
  if (view.runnerStatus === 'stopped') lines.push(`Stop reported: ${runner.reportedStoppedAt}`);
  if (lastCompletion) {
    lines.push(
      lastCompletion.matched
        ? `Last completion: ${lastCompletion.at} | CRM and Workflows receipts match`
        : `Last completion: unverified | Receipt mismatch at ${lastCompletion.at}`,
      `  CRM result operation: ${lastCompletion.crm.operationId}`,
      `  Workflows completion operation: ${lastCompletion.workflow.operationId}`,
    );
    if (!lastCompletion.matched) {
      lines.push(`  CRM result operation in Workflows receipt: ${lastCompletion.workflow.crmOperationId}`);
    }
  } else {
    lines.push('Last completion: none observed');
  }
  if (pending) {
    lines.push(`Held: ${pending.at} | ${pending.reason} | Operation: ${pending.operationId}`);
    if (pending.retryAt) {
      const retryLabel = pause.state === 'paused'
        ? 'recorded; scheduler paused'
        : view.retryDue ? 'due; awaiting scheduler evidence' : 'scheduled';
      lines.push(`Retry: ${pending.retryAt} | ${retryLabel}`);
    } else {
      lines.push('Retry: none scheduled');
    }
  } else {
    lines.push('Held/retry: none recorded');
  }
  lines.push(pause.state === 'paused'
    ? `Pause: paused at ${pause.at} | Actor: ${pause.actor} | Event: ${pause.eventId} | Reason: ${pause.reason}`
    : `Pause: ${pause.state === 'unpaused' ? 'unpaused' : 'unknown'}`);
  return lines.join('\n');
}
