# Reviewed schedule triggers and successor sequences

This is a default-off, finite operator-reviewed queueing mechanism. It creates
no timer, watcher, service, agent binding, credential or grant. Apply migration
`008-reviewed-workflow-triggers.sql` only through a separately approved database
release. Nothing migrates automatically. Existing device execution, signed work intake and work
admission flags remain separate and unchanged. Successor dispatch requires both
existing work intake and admission flags; this feature never enables them.

## Schedule review

`reviewWorkflowSchedule(transaction, authenticatedOwner, binding)` accepts this
strict configuration. Values below are illustrative and deliberately expired:

```json
{
  "id": "00000000-0000-4000-a000-000000000001",
  "workflowId": "exact-existing-hub-workflow",
  "workflowRevision": 1,
  "connectionId": "00000000-0000-4000-a000-000000000002",
  "principal": "agent:00000000-0000-4000-a000-000000000003",
  "tenant": "exact-tenant",
  "workspace": "exact-workspace",
  "spec": {
    "type": "interval",
    "everyMs": 300000,
    "anchor": "2026-12-11T00:00:00.000Z",
    "timezone": "Europe/Lisbon"
  },
  "approvedAt": "2026-12-11T00:00:00.000Z",
  "expiresAt": "2026-12-11T00:15:00.000Z",
  "slaMs": 600000,
  "confirmed": true,
  "additionalSpendingUSD": 0
}
```

The operator needs current existing Roles manage and execution authority, an
active exact workflow revision and an already-granted device matching owner,
principal, tenant and workspace. Only one automated local-AI hub step is eligible;
source-owned workflows retain their source controls. Review is finite, at most
24 hours, and immutable by review ID. Exact review replay succeeds; changing the
scope/spec conflicts. There is one schedule owner/cursor per owner/workflow.
Changing a definition revision holds the old review rather than silently
renewing or rerouting it. Editing/renewing held reviews needs a subsequent
explicitly reviewed reconciliation path; this pilot never resets their budgets.

Supported definitions:

- Interval: 1 minute to 7 days, elapsed from the exact absolute anchor. Timezone
  is explicit and retained even for elapsed schedules.
- Cron: five fields, minute/hour and weekday sets/ranges/steps; day-of-month and
  month must be `*`. Daily/weekly schedules use the named IANA timezone. Monthly
  or unknown calendar expressions fail closed. Search is bounded to eight days.
  A repeated fall-back civil minute has one identity; a missing spring minute
  is skipped. No implicit machine timezone is used.

`tickWorkflowSchedule` reserves the latest missed slot once, persists its stable
occurrence/operation ID, then reuses `startDeviceRun` on that exact connection.
The run, existing device job, occurrence receipt, attempt evidence and next cursor
commit in one database transaction. A successful enqueue advances to the next
future slot, coalescing any elapsed intervals. A transient failure retains the
original due time and reserved operation, with at most three failed attempts.
Denial or exhaustion stops automatic retry. A lost commit reply reconciles the
committed receipt instead of overwriting it or minting a new operation.

Schedule runs are ordinary reviewed hub runs; scheduling does **not** invent a
CRM work item or source receipt. They do not gain CRM write or completion
authority. Signed CRM event intake continues to create governed work runs through
the existing endpoint. Device execution still needs its separate enabled flag
and fresh exact signed Roles decision on claim/renew/complete.

## Reviewed successor graphs

`reviewWorkflowGraph` reuses `reviewedSuccessorGraphDigest` and
`planReviewedSuccessors`. Limits remain 24 nodes, depth 4 and four children; joins,
cycles, duplicate and unreachable nodes reject. Source-level dependencies must
be empty or name only the exact immediate predecessor; additional prerequisites
hold until a reviewed all-prerequisites gate exists. The root is an existing governed
Workflow UUID/revision with its exact reviewed owner/device admission. Its
original run and operation are pinned. Graph review never comes from model output.

The strict review body is:

```js
{
  rootRunId,
  graph: {id, revision, root, nodes, edges},
  targets: [{node, packet, connectionId, principal, tenant, workspace}],
  approvedAt, expiresAt, slaMs, confirmed: true, additionalSpendingUSD: 0
}
```

Each target packet is an existing **CRM-signed canonical `work.assigned`** event,
created by its source before operator review. Workflow does not create CRM tasks.
The event pins the exact work, criteria, role resource, destination workflow and
revision. A workflow node names its internal Workflow UUID/revision. A task node
names the exact task source-reference UUID/revision in that CRM packet and still
uses its separately pinned destination workflow. Source metadata never grants
execution. No target Workflow run/job is seeded at graph review.

Dispatch requires the actual committed predecessor completion/job evidence and
an accepted independent validation persisted by the existing signed validation
handler. Work/run/revision/result/evidence/generator bindings must match. Any
matching rejection blocks dispatch. A later signed rejection pauses the reviewed
lineage and its pending descendants; it cannot grant or create work. Validation must be current, independent of
the generator and signed by a still-pinned validator key. Current parent and
target workflow/device/owner authority is rechecked. The approved graph, lineage,
target packet and finite deadlines are rechecked under the parent lock.

The dispatcher then calls actual `receiveWorkEvent` and `admitWorkRun` for each
immediate child, recording exact lineage/dispatch keys in the same interactive
transaction. The existing job table remains the execution queue. Failure of any
child rolls back the entire fan-out. Duplicate/racing/restarted callers retain
the original child run/operation and parent operation. Existing work bound to
another intake/lineage conflicts; it cannot be adopted. No joins, recursion,
model-defined successor or automatic CRM status update is added.

Canonical source-event freshness remains 15 minutes. A long-running graph may
hold on an expired source event, validation, device or review; there is no silent
proof refresh. Replay retains current authority and evidence checks. A held
replay never mints another child. This is existing finite source/owner admission
for queueing; actual worker execution still requires the separate current Roles
gateway decision and app/device binding. No agent privilege is inferred from an
operator review or a graph node.

## Host and operator entry points

`scripts/workflow-triggers.mjs` is executable once per existing reviewed host tick:

```sh
node scripts/workflow-triggers.mjs
```

With `WORKFLOW_PHASE4_TRIGGERS_ENABLED=0` (the default), it prints `disabled`
without opening storage, reading source data or scheduling anything. Activation
is **not** part of this source release. It would require explicit review of the
existing host owner, finite records, existing database connections, source/cost
controls and installation wiring. Do not install a second cron/LaunchAgent or
replace a healthy recurring owner.

The private host uses the existing `DATABASE_URL`/optional `ROLES_DATABASE_URL`
and `WORKFLOW_TRIGGER_OWNER`. It refreshes source authority **before** transactions.
There is no remote mutation or RPC inside a row lock. Production source/RPC
allowances and credentials must remain with their current owner; do not activate
using a new service, paid model fallback or unreviewed account.

Operator commands use an existing recent Workflow owner session supplied
transiently as `WORKFLOW_TRIGGER_SESSION`, never a local username or worker
credential. Session identity comes from the live existing session table and
original authentication timestamp (ten-minute review freshness):

```sh
node scripts/workflow-triggers.mjs review-schedule /private/review.json
node scripts/workflow-triggers.mjs review-graph /private/graph-review.json
node scripts/workflow-triggers.mjs control /private/control.json
node scripts/workflow-triggers.mjs board
```

Control body: `{kind: "schedule" | "graph", id, action: "pause" | "resume" |
"revoke"}`. Pause/revoke holds active lineage runs. Explicit resume rechecks
every original binding and parent validation; it never resets a job, lease,
operation or budget. Revoked, denied, expired or SLA-held work cannot be silently
resumed. The bounded owner board contains IDs/status/cursors/error codes, not
private work criteria, contact data or model output. Holds, attempts, receipts
and escalation evidence are retained.

For the existing MCP Operations scheduler, `withWorkflowTriggerTick(engine, host)`
composes the bounded owner tick into its current engine; `Operations` keeps its
tick lease/status ownership. It creates no timer or parallel journal and never
fabricates natural scheduled liveness. `createWorkflowTriggerHost` is the typed
adapter. No MCP source, scheduler configuration or installed app is changed here.
Tick work is bounded to eight schedules, 24 pending parents and 24 newly expired
runs; terminal/already-dispatched nodes do not monopolize scans.

## SLA, tests and acceptance limits

Each reviewed workflow instance has a finite SLA deadline. Worker operations
carry it through row locks. An overdue run holds and produces one deduplicated
local escalation record; no email, notification, spend or automatic retry is
introduced. These guards do not query new tables for legacy workers before
migration 008 exists. Generic human run controls cannot bypass typed completion.

```sh
npm test -- --test-concurrency=1
PHASE4_MCP_REPO=/existing/approved/mcp node --test --test-concurrency=1 \
  tests/trigger-schedule.test.mjs tests/workflow-triggers.test.mjs \
  staging/phase4-triggers/host.test.mjs
```

Fixtures use actual migrations, signed Workflows intake/validation, device
claim/completion, graph planner and existing MCP Operations code with local
synthetic keys/results. Its base MCP gateway engine and authority refresh are
synthetic; no real actor/tool, model, customer record or network is invoked.
PGlite serializes fixture transactions; this is not multi-instance Postgres,
power-loss or installed natural-runtime acceptance. The prior full CRM
note/status gate and production activation remain separate.
