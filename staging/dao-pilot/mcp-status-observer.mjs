import { z } from 'zod';
import { DAO_PILOT_NAMESPACE, DAO_PILOT_SOURCE } from './namespace.mjs';
import { MAX_OBSERVATION_DELAY_MS, observeDaoSchedulerHealth } from './scheduler-health.mjs';

const time = z.int().nonnegative();
const freshness = z.enum(['fresh', 'stale']);
const handle = z.string().regex(/^stage_[a-f0-9]{32}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);

// Only parse the fields the observer consumes. The MCP adapter validates its own full envelope.
const replySchema = z.discriminatedUnion('transport', [
  z.object({
    transport: z.literal('available'),
    productionAuthority: z.literal(false),
    observedAt: time,
    heartbeatAgeMs: time,
    heartbeatFreshness: freshness,
    projectionFreshness: freshness,
    source: z.object({
      schema: z.literal('bittrees.staging.status.v1'),
      opaqueHandle: handle,
      sourceRevision: digest,
      sourceCapturedAt: time,
      sourceLeaseEndsAt: time,
      lastScheduledOccurrenceAt: time.nullable(),
      lastManualEnqueuedAt: time.nullable(),
      schedulerState: z.enum(['running', 'paused', 'stopped']),
    }),
  }),
  z.object({
    transport: z.literal('unavailable'),
    productionAuthority: z.literal(false),
    observedAt: time,
    source: z.null(),
    reason: z.enum(['source-unavailable', 'deadline-exceeded', 'invalid-source-projection']),
  }),
]);
const sourceEvidenceSchema = z.strictObject({
  source: z.literal(DAO_PILOT_SOURCE),
  namespace: z.literal(DAO_PILOT_NAMESPACE),
  opaqueHandle: handle,
  sourceRevision: digest,
  lastNaturalTick: z.strictObject({ outcome: z.literal('scheduled-success'), at: time }).nullable(),
  queue: z.enum(['empty', 'work-present', 'unknown']),
  pause: z.strictObject({ eventId: z.uuid(), at: time }).nullable(),
}).nullable();

// This adapter is pure and local. sourceEvidence represents separately checked fixture evidence.
// Neither the MCP response's occurrence time nor an enqueue time proves success.
export function observeDaoMcpStatus({ enabled = false, now, expectedHandle, response, sourceEvidence = null, cursor } = {}) {
  const project = (transport, read, diagnostics = {}) => ({
    transport,
    piHeartbeat: null,
    ...diagnostics,
    scheduler: observeDaoSchedulerHealth({ enabled, now, read, cursor }),
  });
  if (enabled !== true) return project('disabled');

  const parsed = replySchema.safeParse(response);
  if (!parsed.success) return project('invalid');
  const reply = parsed.data;
  if (reply.transport === 'unavailable') {
    const read = reply.reason === 'invalid-source-projection' ? undefined : { status: 'failed' };
    return project('unavailable', read, { reason: reply.reason });
  }

  const { source, observedAt } = reply;
  if (source.opaqueHandle !== expectedHandle) return project('invalid');
  if (reply.projectionFreshness !== 'fresh' || source.sourceCapturedAt > observedAt
      || now - source.sourceCapturedAt > MAX_OBSERVATION_DELAY_MS || source.sourceLeaseEndsAt <= now) {
    return project('available', undefined, { reason: 'source-projection-not-current' });
  }
  const diagnostics = {
    piHeartbeat: { freshness: reply.heartbeatFreshness, ageMs: reply.heartbeatAgeMs },
    lastScheduledOccurrenceAt: source.lastScheduledOccurrenceAt,
    lastManualEnqueuedAt: source.lastManualEnqueuedAt,
  };
  const independent = sourceEvidenceSchema.safeParse(sourceEvidence);
  if (!independent.success) return project('available', undefined, diagnostics);
  const proof = independent.data;
  if ((proof && (
    proof.opaqueHandle !== source.opaqueHandle || proof.sourceRevision !== source.sourceRevision
    || (proof.lastNaturalTick?.at ?? 0) > source.sourceCapturedAt || (proof.pause?.at ?? 0) > source.sourceCapturedAt
  )) || Boolean(proof?.pause) !== (source.schedulerState === 'paused')) {
    return project('available', undefined, diagnostics);
  }

  return project('available', {
    status: 'ok',
    observedAt,
    evidence: {
      version: 1, source: DAO_PILOT_SOURCE, namespace: DAO_PILOT_NAMESPACE,
      lastScheduledSuccessAt: proof?.lastNaturalTick?.at ?? null,
      lastManualSuccessAt: null, // MCP exposes an enqueue, not manual success.
      queue: proof?.queue ?? 'unknown',
      pause: proof?.pause ?? null,
    },
  }, diagnostics);
}
