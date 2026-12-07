import { DAO_PILOT_NAMESPACE, DAO_PILOT_SOURCE } from './namespace.mjs';

export function makeDaoSchedulerRead({
  observedAt, scheduledAt = null, manualAt = null, queue = 'empty', pause = null,
}) {
  return {
    status: 'ok',
    observedAt,
    evidence: {
      version: 1,
      source: DAO_PILOT_SOURCE,
      namespace: DAO_PILOT_NAMESPACE,
      lastScheduledSuccessAt: scheduledAt,
      lastManualSuccessAt: manualAt,
      queue,
      pause,
    },
  };
}
