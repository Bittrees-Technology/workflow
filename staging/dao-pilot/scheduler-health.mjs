import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DAO_PILOT_NAMESPACE, DAO_PILOT_SOURCE } from './namespace.mjs';

// Match MCP Operations' scheduled cadence and strict greater-than stale threshold.
export const SCHEDULER_CADENCE_MS = 300_000;
export const SCHEDULED_STALE_AFTER_MS = 900_000;
export const FIXTURE_OBSERVER_INTERVAL_MS = 60_000;
export const MAX_OBSERVATION_DELAY_MS = 10_000;

const time = z.int().nonnegative();
const scope = {
  version: z.literal(1),
  source: z.literal(DAO_PILOT_SOURCE),
  namespace: z.literal(DAO_PILOT_NAMESPACE),
};
const readSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('failed') }),
  z.strictObject({
    status: z.literal('ok'),
    // Recorded by the independent reader when it reads the current source.
    observedAt: time,
    evidence: z.strictObject({
      ...scope,
      lastScheduledSuccessAt: time.nullable(),
      lastManualSuccessAt: time.nullable(),
      queue: z.enum(['empty', 'work-present', 'unknown']),
      pause: z.strictObject({ eventId: z.uuid(), at: time }).nullable(),
    }),
  }),
]);
const cursorSchema = z.strictObject({
  ...scope,
  observedAt: time,
  lastScheduledSuccessAt: time.nullable(),
  outageAnchor: time.nullable(),
}).refine(cursor =>
  (cursor.lastScheduledSuccessAt === null || cursor.lastScheduledSuccessAt <= cursor.observedAt)
  && (cursor.outageAnchor === null || (cursor.lastScheduledSuccessAt !== null
    && cursor.outageAnchor <= cursor.lastScheduledSuccessAt)));

const incidentId = anchor => createHash('sha256')
  .update(`bittrees.dao-scheduler-outage.v1:${DAO_PILOT_NAMESPACE}:${anchor}`)
  .digest('hex').slice(0, 32);

// One observation in, one readout out. The caller retains the returned cursor.
export function observeDaoSchedulerHealth({ enabled = false, now, read, cursor = null } = {}) {
  const result = (state, details = {}) => ({ state, cursor, alert: null, clearedIncidentId: null, ...details });
  if (enabled !== true) return result('disabled');

  const clock = time.safeParse(now);
  const input = readSchema.safeParse(read);
  const previous = cursorSchema.nullable().safeParse(cursor);
  if (!clock.success || !input.success || !previous.success) return result('source-read-invalid');
  if (input.data.status === 'failed') return result('source-read-failed');

  const { observedAt, evidence } = input.data;
  const scheduledAt = evidence.lastScheduledSuccessAt;
  const observerDelayMs = now - observedAt;
  if (observerDelayMs < 0 || observerDelayMs > MAX_OBSERVATION_DELAY_MS
      || (previous.data && observedAt < previous.data.observedAt)
      || [scheduledAt, evidence.lastManualSuccessAt, evidence.pause?.at].some(
        at => at != null && at > observedAt,
      )
      || (previous.data?.lastScheduledSuccessAt != null
        && (scheduledAt === null || scheduledAt < previous.data.lastScheduledSuccessAt))) {
    return result('source-read-invalid');
  }

  const next = {
    version: evidence.version, source: evidence.source, namespace: evidence.namespace,
    observedAt, lastScheduledSuccessAt: scheduledAt,
    outageAnchor: previous.data?.outageAnchor ?? null,
  };
  const scheduledAgeMs = scheduledAt === null ? null : observedAt - scheduledAt;
  const details = {
    cursor: next,
    scheduledAgeMs,
    observerDelayMs,
    lastScheduledSuccessAt: scheduledAt,
    lastManualSuccessAt: evidence.lastManualSuccessAt,
    queue: evidence.queue,
  };
  if (evidence.pause) return result('paused', { ...details, pause: evidence.pause });
  if (scheduledAgeMs === null) return result('not-observed', details);

  // Only advancement of the scheduled timestamp can clear an open outage.
  let clearedIncidentId = null;
  if (next.outageAnchor !== null && scheduledAt > next.outageAnchor) {
    clearedIncidentId = incidentId(next.outageAnchor);
    next.outageAnchor = null;
  }
  if (scheduledAgeMs <= SCHEDULED_STALE_AFTER_MS) {
    return result(evidence.queue === 'empty' ? 'fresh-empty' : 'fresh', { ...details, clearedIncidentId });
  }
  const alert = next.outageAnchor === null ? { incidentId: incidentId(scheduledAt), scheduledAt } : null;
  next.outageAnchor = scheduledAt;
  return result('stale-scheduled-heartbeat', { ...details, alert, clearedIncidentId });
}
