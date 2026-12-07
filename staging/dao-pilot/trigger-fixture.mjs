import { DAO_PILOT_NAMESPACE, DAO_PILOT_SOURCE } from './namespace.mjs';

const fixtureId = suffix => '00000000-0000-4000-8000-' + String(suffix).padStart(12, '0');

export function makeDaoPilotTriggerFixture(asOf) {
  const at = delta => new Date(Date.parse(asOf) + delta).toISOString();
  const binding = {
    source: DAO_PILOT_SOURCE, namespace: DAO_PILOT_NAMESPACE,
    tenant: 'dao-pilot-fixture', workspaceId: fixtureId(10), projectId: fixtureId(11),
  };
  const task = { ...binding, taskId: fixtureId(12), taskRevision: 2 };
  const destination = {
    workflowId: 'staged-dao-pilot', workflowRevision: 1,
    principal: 'agent:' + fixtureId(13), connectionId: fixtureId(14),
  };
  return {
    scope: { ...binding, ...destination, validFrom: at(-5000), expiresAt: at(45000) },
    event: {
      ...task, eventId: fixtureId(15), kind: 'task-saved', at: at(-1000),
      previousRevision: 1, previouslyReady: false, ready: true,
    },
    currentTask: { ...task, open: true, ready: true },
    approval: {
      ...task, ...destination, id: fixtureId(16), approvedAt: at(-1000), expiresAt: at(40000),
      revoked: false, allowReady: true, template: { id: fixtureId(17), revision: 1 },
    },
  };
}
