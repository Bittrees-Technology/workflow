// Presentation of source state only. This module never grants execution authority.
export const workLanes = [
  ['backlog', 'Backlog'], ['ready', 'Ready'], ['running', 'In progress'],
  ['review', 'Review'], ['blocked', 'Blocked'], ['done', 'Done'],
];
export function runPosition(run, now = Date.now()) {
  if (run.status === 'cancelled') return {lane: 'archived', reason: 'Cancelled; evidence retained'};
  const steps = Array.isArray(run.steps) ? run.steps : [];
  if (run.status === 'completed') return steps.length && steps.every(s => s.status === 'completed')
    ? {lane: 'done', reason: 'All steps completed at the source'}
    : {lane: 'blocked', reason: 'Completion state needs source reconciliation'};
  if (run.status === 'paused') return {lane: 'backlog', reason: 'Paused at the source'};
  if (run.status !== 'running') return {lane: 'blocked', reason: 'Source run needs attention'};
  const index = steps.findIndex(s => s.status !== 'completed');
  if (index < 0 || steps[index].status === 'failed') return {lane: 'blocked', reason: 'Step state needs source reconciliation'};
  const step = steps[index];
  if (step.mode === 'human') return {lane: 'review', reason: 'Waiting for the assigned role', index};
  const job = (run.deviceReceipts || []).find(j => j.step_index === index);
  if (!job) return {lane: 'ready', reason: 'Waiting for source execution', index};
  if (job.state === 'queued') return {lane: 'ready', reason: 'Queued for an approved local device', index};
  const until = Date.parse(job.lease_until);
  if (job.state === 'running' && Number.isFinite(until) && until > now)
    return {lane: 'running', reason: 'Device holds a current execution lease', index};
  if (job.state === 'running' && Number.isFinite(until) && until <= now && job.attempts < 5)
    return {lane: 'ready', reason: 'Lease expired; waiting for an authorized retry', index};
  return {lane: 'blocked', reason: job.attempts >= 5 ? 'Retry limit reached; review required' : 'Device state needs reconciliation', index};
}
