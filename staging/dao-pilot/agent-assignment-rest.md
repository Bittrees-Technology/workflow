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
CRM assignment. The fixture reserves B's workflow definition before A starts.
Its `daoPredecessor` marker pins A's original assignment ID and B's reviewed
route ID under the same workflow owner. Typed intake checks that reservation
even before an A run exists. After release it can only return the B run stored
on the committed handoff. A caller cannot submit a predecessor field in
the intake payload.

`completeDaoAgentChain` locks A's run and calls the existing
CRM completion handler. That handler verifies the independent CRM result
signature, lease, Roles decision, and source binding before recording
completion. In the same transaction the adapter saves the original
completion tuple and approved B route under A's `daoChain` field. That field
contains the assignment, connection, agent, scope, and policy binding.
It contains no source result body, bearer, or signed proof.

`tickDaoAgentChain` takes the original A run ID and a staging scheduler
occurrence. It reads the saved handoff and checks that A's authoritative
receipt still matches. The protected lookup reads A's original CRM operation.
It verifies the source-signed envelope with the canonical CRM verifier and
returns a compact reference. Workflows independently derives the expected
reference from A's committed run, lease, connection, assignment and CRM receipt.
The reference confers no standalone authority.

The scheduled action checks the approved template, B's current CRM task and
approval, fresh signed Roles decision, and enrolled device. It rechecks template,
source and Roles after the predecessor lookup inside the existing intake handler.
The original B assignment ID scopes admission. The native runner keeps its own
original claim and completion IDs. The staged scheduler passes A's run ID to
intake internally while holding its lock, then commits the B queue entry and
dispatched receipt together. It stores only the compact predecessor reference.
Unavailable or changed authority leaves a visible hold. Repeated polls of the
same hold leave the run revision unchanged. A lost reply is reconciled from the
committed assignment and run IDs.

The staging caller supplies transaction-bound SQL and trusted readers for the
template, CRM approval, and Roles binding. The native rehearsal runs the
companion source's existing 30-second assignment timer and actual assignment
service with in-memory storage, synthetic model output and a separate validator.
It drops a reply after release and starts a fresh assignment service against the
same committed Workflows state.

The optional composed rehearsal uses the protected MCP predecessor broker
and reuses the pinned CRM PostgreSQL fixture setup. A test-only bridge binds
the synthetic A assignment and forwards the broker's existing signed Roles
decision to the actual CRM source handler. The handler writes A's result to a
private Unix-socket cluster, then issues fresh signed receipts after the cluster
restarts. The successful lookup happens while B still has zero jobs. During
successor admission, the verifier releases only the compact reference. B's CRM
and model operations use in-memory fixtures. The rehearsal has no installed app,
persistent schedule, external network requests or live authority.

## Local verification

```sh
node --test tests/dao-pilot-agent-chain.test.mjs tests/dao-pilot-agent-rest.test.mjs tests/dao-pilot-crm-trigger.test.mjs tests/device-worker.test.mjs tests/crm-result-lease.test.mjs
```

Run the two real 30-second cycles from this Workflows checkout with the
existing Node 22 and `tsx` installation:

```sh
export DAO_AI_SOURCE=/Users/jhineline/.codex/worktrees/dao-observer-20261207/ai
export DAO_CRM_SOURCE=../../crm-precommit-defensive-2026-12-07
TSX_DISABLE_CACHE=1 /opt/homebrew/opt/node@22/bin/node \
  --import "$DAO_AI_SOURCE/node_modules/tsx/dist/loader.mjs" \
  --test staging/dao-pilot/agent-chain-native.test.mjs
```

Set `DAO_COMPOSE_CRM_POSTGRES=1` on the same command to use the protected broker
and disposable PostgreSQL source. This option uses the installed PostgreSQL 16
tools, checks for a 256 MiB allowance above the 20 GiB reserve and registers its
unique data directory before initializing it. The fixture stops PostgreSQL and
removes the generated data and socket directories at teardown. The retained CRM
test database and source files are read-only to this rehearsal.

### Roles readiness in the same fixture

The optional Roles check reads the same synthetic B agent, credential,
runtime, lease, policy digest, assignment and source revision used by the
staged handoff. The source verifier runs one SELECT in an in-memory read-only
transaction. The test compares the stored Roles data before and after the
inspection. A mismatched task revision, expired binding or revoked credential
holds B before the predecessor lookup.

The inspector covers only `workflow_crm_task`. Its metadata does not satisfy
B's signed `workflow_claim` decision or A's protected
`workflow_crm_result_read` decision. The test substitutes a successful
readiness result for B's decision and verifies that the handoff stays held,
without reaching the predecessor lookup. Positive runs still require both
the existing signed authorization and the separate CRM evidence.

```sh
export DAO_ROLES_SOURCE=/Users/jhineline/.codex/worktrees/roles-pilot-readiness-20261208
export ROLES_STAGING_DEPENDENCIES="$PWD/../../unified-login/repos/roles"
TSX_DISABLE_CACHE=1 /opt/homebrew/opt/node@22/bin/node \
  --import "$DAO_AI_SOURCE/node_modules/tsx/dist/loader.mjs" \
  --import "$DAO_ROLES_SOURCE/scripts/staging-existing-deps.mjs" \
  --test staging/dao-pilot/agent-chain-native.test.mjs
```

The Roles check requires commit `624e5394b594f3f0d28ff315f41ecfbaaf620078`.
Use an absolute path for `ROLES_STAGING_DEPENDENCIES` pointing to the existing
installation with the same lockfile. Add `DAO_COMPOSE_CRM_POSTGRES=1` for the
protected broker and PostgreSQL variant when its disk check passes. The
in-memory variant uses an injected signed CRM receipt.

The tests use disposable in-memory data and separate synthetic CRM and Roles
signers. They exercise the real Workflows assignment handlers and store.
They cover recipient and policy mismatch, pause and revocation isolation,
missing or mismatched CRM evidence, a binding change at the action boundary,
readback of a committed result after restoring the route, and duplicate or
conflicting replay. The chain test also forces persistence failures on each
transaction, replays the original operation after dropping replies, and
verifies one exact terminal B receipt.
