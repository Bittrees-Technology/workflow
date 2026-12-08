# DAO unattended pilot readout

From the Workflows checkout, display the synthetic snapshot at a fixed time:

```sh
node staging/dao-pilot/show.mjs staging/dao-pilot/example.json 2026-12-07T08:04:00Z
```

Omit the final argument to evaluate freshness against the current clock. At
`08:05:10Z`, this fixture's heartbeat becomes stale even though its last tick
reported no new work. A separately recorded stop is displayed as a reported
stop. An absent heartbeat is unknown.

The command reads a single local fixture. Snapshot version 2 requires the
`dao-unattended-pilot` namespace and the original assignment ID on completion.
Snapshot fields represent projections
from the scheduler, runner, and receipt owners. The readout has no polling,
journal, API or action controls. A readout can show a paused scheduler and a
held operation at the same time. The pause entry identifies the original event,
actor, time and reason. A due retry indicates only that its recorded time has
passed.

Use the original operation IDs from each source. A CRM result and Workflows
completion are correlated only when the completion refers to the same CRM result
operation ID and result digest. The Workflows completion operation ID remains
distinct. A mismatched pair is shown as unverified. Fixture correlation tests
the view's behavior without establishing live execution or receipt authenticity.

## CRM trigger fixture

`makeDaoPilotTriggerFixture(asOf)` in `trigger-fixture.mjs` produces one
synthetic input for `prepareDaoPilotAssignment(input, asOf)`. Both use UTC
timestamps. The scope, event, current CRM task, and separate approval must all
belong to `dao-unattended-pilot`. These inputs represent source projections,
so the fixture itself cannot establish consent or prove source freshness.

- `task-saved` requires a consecutive CRM task revision and a false-to-true
  transition into Ready for Local AI. An ordinary edit is ignored. The task
  must still be open and ready at the event revision when read from CRM.
- `template-started` requires the exact template ID and revision on the
  task's approval. The task must still be open at the event revision.
- The independent, unrevoked approval must cover that task revision, start
  type, workflow revision and worker connection. It must exist by the time of
  the event. Scope and approval must both be current when preparing intake.

A `ready` result includes the assignment ID, connection ID, expiry in
milliseconds, and `{ assignment }` body for the existing protected Workflows
assignment intake. The fixture consumer signs the existing CRM intake proof,
caps its expiry at `validUntil`, and calls `intakeCrmAssignment` against its
isolated store. The trigger itself has no transport or persistent state.

Both start types and repeated deliveries use the same assignment ID for
the same tenant, workspace, task ID/revision, and workflow ID/revision.
Workflows enforces uniqueness at intake and returns the original run on replay.
Use that assignment ID for the scheduler tick, held retry and completion
projection. Keep the CRM result and Workflows completion operation IDs
separate as shown in the readout fixture.

The [scoped agent assignment fixture](agent-assignment-rest.md) checks two
independently reviewed agents and recovers exact completion receipts.

The [scheduler health fixture](scheduler-health.md) independently checks the
scheduled heartbeat. Manual success, an empty queue, and a deliberate pause
remain separate signals.

The [News review fixture](news-review-consumer.md) checks exact public
eligibility before preparing a paused human proposal.
