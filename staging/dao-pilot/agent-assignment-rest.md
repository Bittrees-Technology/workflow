# Scoped agent assignment in staging

`prepareDaoAgentRoute` combines the existing exact Ready or template approval
with a separately reviewed application binding. The binding captures the
principal, enrolled connection, tenant, workspace, approval, credential,
runtime binding, lease, and signed Roles policy version and digest. The
assignment retains the original task and workflow revisions. The reviewed
role ID is an audit label. The signed, action-specific lease supplies agent
authority, and the application verifies the owner and device separately.

`applyDaoAgentUpdate` is a default-off local adapter. The caller supplies the
server-owned route, its current binding reader, and a fresh signed Roles
decision for each update. It verifies both the decision and the reviewed
binding on receipt and again at the protected action. It uses the existing
Workflows storage and does not create an inbox or an HTTP endpoint.

| Update | Existing action or source | Correlation |
| --- | --- | --- |
| Intake | `POST /api/task-assignments/{assignmentId}/intake` with signed CRM assignment proof | Original assignment ID and exact digest |
| Claim | `POST /api/task-assignments/{assignmentId}/claim`, `workflow:claim` | Original claim operation ID and returned lease |
| Progress | Assigned Workflows run and device job state, with exact `workflow_crm_task` read scope | Run revision, job state, and original claim operation ID |
| Complete | `PUT /api/task-runs/{runId}/completions/{operationId}`, `workflow:complete` plus signed CRM result receipt | Original completion operation ID, CRM result operation ID and digest |
| Recover | `GET /api/task-runs/{runId}/completions/{operationId}` after a lost reply | Same completion operation, exact source receipt, fresh read authority |

CRM retains the task and result. The progress projection reads Workflows
status and can show a paused run. It cannot change a task, post arbitrary
progress, or act on another worker's assignment. Claim and completion retries
retain their original operation IDs. A staged update ID derives from the route,
action, and operation, or from the exact progress snapshot for a read. The
adapter provides the reviewed binding alongside the existing authoritative
receipt. The stored completion receipt itself remains
`{ operationId, resultDigest, crmOperationId }`. The staging caller retains
the route so it can recover the same update and binding after a restart.

## Chain acceptance

The existing generic `workflow_complete` path commits the finished step
and queues one successor in a single transaction, using the completing
worker's connection. The CRM-specific path requires an independent signed
CRM receipt, accepts a one-step workflow, and creates no successor.

An approved cross-agent A → B chain still needs a source-approved chain
revision that binds the committed A receipt to the exact B task revision,
workflow revision, connection, principal, and action. The existing
completion and queue transaction would need to consume that binding, and
the scheduler would need to verify B's fresh source approval and Roles
authority before dispatch. The fixture proves the present boundary by
checking that typed CRM intake produces zero jobs for a two-step definition
and that generic completion queues its successor on the original connection.
It does not establish natural dispatch or a terminal receipt for a cross-agent
chain.

## Local verification

```sh
node --test tests/dao-pilot-agent-rest.test.mjs tests/dao-pilot-crm-trigger.test.mjs tests/device-worker.test.mjs tests/crm-result-lease.test.mjs
```

The tests use disposable in-memory data and separate synthetic CRM and Roles
signers. They exercise the real Workflows assignment handlers and store.
They cover recipient and policy mismatch, pause and revocation isolation,
missing or mismatched CRM evidence, a binding change at the action boundary,
readback of a committed result after restoring the route, and duplicate or
conflicting replay. These checks are local and do not activate any endpoint,
worker, approval, or schedule.
