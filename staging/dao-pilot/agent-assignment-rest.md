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

## Staged A → B handoff

The [local chain adapter](agent-chain.mjs) accepts one synthetic template
with an approved revision and two exact, distinct routes. Each is a single
CRM assignment. `completeDaoAgentChain` locks A's run and calls the existing
CRM completion handler. That handler verifies the independent CRM result
signature, lease, Roles decision, and source binding before recording
completion. In the same transaction the adapter saves the original
completion tuple and approved B route under A's `daoChain` field. That field
contains the assignment, connection, agent, scope, and policy binding.
It contains no source result body, bearer, or signed proof.

`tickDaoAgentChain` takes the original A run ID and a staging scheduler
occurrence. It reads the saved handoff and checks that A's authoritative
receipt still matches. A scheduled call checks the approved template, B's
current CRM task and approval, fresh signed Roles decision, and the enrolled
device. It checks the source and Roles again during the existing intake
handler's protected refresh. B's assignment ID also serves as its stable
claim operation ID for this fixture. Intake and the dispatched readback are
committed together. Unavailable or changed authority leaves a visible,
reason-coded hold. A repeated hold leaves the run revision unchanged. A lost
reply is reconciled from the committed assignment and run IDs.

The staging caller supplies transaction-bound SQL and trusted readers for
the current template, CRM approval, and Roles binding. The fixture calls the
scheduled entry point with disposable data and separate synthetic keys. It
doesn't start a clock, change a live route, grant authority, or establish
native scheduler acceptance.

## Local verification

```sh
node --test tests/dao-pilot-agent-chain.test.mjs tests/dao-pilot-agent-rest.test.mjs tests/dao-pilot-crm-trigger.test.mjs tests/device-worker.test.mjs tests/crm-result-lease.test.mjs
```

The tests use disposable in-memory data and separate synthetic CRM and Roles
signers. They exercise the real Workflows assignment handlers and store.
They cover recipient and policy mismatch, pause and revocation isolation,
missing or mismatched CRM evidence, a binding change at the action boundary,
readback of a committed result after restoring the route, and duplicate or
conflicting replay. The chain test also forces persistence failures on each
transaction, replays the original operation after dropping replies, and
verifies one exact terminal B receipt.
