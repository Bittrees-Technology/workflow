import { createHash } from 'node:crypto';
import { z } from 'zod';
import { crmAssignment } from '../../lib/crm-assignment-claim.mjs';
import { DAO_PILOT_NAMESPACE, DAO_PILOT_SOURCE } from './namespace.mjs';

const uuid = z.uuid().refine(id => id === id.toLowerCase());
const revision = z.int().positive();
const timestamp = z.iso.datetime();
const binding = {
  source: z.literal(DAO_PILOT_SOURCE),
  namespace: z.literal(DAO_PILOT_NAMESPACE),
  tenant: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  workspaceId: uuid,
  projectId: uuid,
};
const taskIdentity = { ...binding, taskId: uuid, taskRevision: revision };
const destination = {
  workflowId: crmAssignment.shape.workflowId,
  workflowRevision: crmAssignment.shape.workflowRevision,
  principal: crmAssignment.shape.principal,
  connectionId: uuid,
};
const template = z.strictObject({ id: uuid, revision });
const eventBase = { ...taskIdentity, eventId: uuid, at: timestamp };
const inputSchema = z.strictObject({
  scope: z.strictObject({ ...binding, ...destination, validFrom: timestamp, expiresAt: timestamp }),
  event: z.discriminatedUnion('kind', [
    z.strictObject({
      ...eventBase, kind: z.literal('task-saved'),
      previousRevision: revision, previouslyReady: z.boolean(), ready: z.boolean(),
    }),
    z.strictObject({ ...eventBase, kind: z.literal('template-started'), template }),
  ]),
  currentTask: z.strictObject({ ...taskIdentity, open: z.boolean(), ready: z.boolean() }),
  approval: z.strictObject({
    ...taskIdentity, ...destination,
    id: uuid, approvedAt: timestamp, expiresAt: timestamp, revoked: z.boolean(),
    allowReady: z.boolean(), template: template.nullable(),
  }).nullable(),
});

const same = (left, right, fields) => Object.keys(fields).every(field => left[field] === right[field]);
const held = reason => ({ disposition: 'held', reason });

function assignmentUuid(scope, event) {
  // RFC 9562 custom UUID. Review IDs, delivery IDs and worker rotation do not change the task tuple.
  const hash = createHash('sha256').update(JSON.stringify([
    'bittrees.dao-pilot.crm-assignment.v1', scope.namespace, scope.tenant, scope.workspaceId,
    event.taskId, event.taskRevision, scope.workflowId, scope.workflowRevision,
  ])).digest();
  hash[6] = (hash[6] & 0x0f) | 0x80;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

// The caller supplies separate, current CRM task and approval projections.
// This function only builds an input to the existing protected Workflows intake.
export function prepareDaoPilotAssignment(input, asOf) {
  const { event, currentTask, scope, approval } = inputSchema.parse(input);
  const now = Date.parse(timestamp.parse(asOf));
  const eventTime = Date.parse(event.at);
  if (!same(event, scope, binding) || !same(currentTask, scope, binding)) return held('scope-mismatch');
  if (eventTime > now || eventTime < Date.parse(scope.validFrom) || now >= Date.parse(scope.expiresAt)) {
    return held('scope-inactive');
  }

  if (event.kind === 'task-saved' && (event.previouslyReady || !event.ready)) {
    return { disposition: 'ignored', reason: 'no-ready-transition' };
  }
  if (event.kind === 'task-saved' && event.previousRevision + 1 !== event.taskRevision) {
    return held('nonconsecutive-task-revision');
  }
  if (!same(event, currentTask, taskIdentity) || !currentTask.open
      || (event.kind === 'task-saved' && !currentTask.ready)) {
    return held('task-revision-or-state-changed');
  }

  if (!approval || approval.revoked || !same(event, approval, taskIdentity) || !same(scope, approval, destination)) {
    return held('task-not-approved');
  }
  const validUntil = Math.min(Date.parse(scope.expiresAt), Date.parse(approval.expiresAt));
  if (Date.parse(approval.approvedAt) > eventTime || now >= validUntil) return held('approval-inactive');
  const approvedStart = event.kind === 'task-saved'
    ? approval.allowReady
    : approval.template && same(event.template, approval.template, template.shape);
  if (!approvedStart) return held('start-not-approved');

  const assignment = crmAssignment.parse({
    assignmentId: assignmentUuid(scope, event),
    taskId: event.taskId, taskRevision: event.taskRevision, projectId: event.projectId,
    workflowId: scope.workflowId, workflowRevision: scope.workflowRevision, principal: scope.principal,
  });
  return {
    disposition: 'ready',
    namespace: scope.namespace,
    eventId: event.eventId,
    approvalId: approval.id,
    intake: { assignmentId: assignment.assignmentId, connectionId: scope.connectionId, validUntil, body: { assignment } },
  };
}
