# Reviewed successor planning (unmounted)
The pure planner remains effect-free. The default-off typed queueing mount and
its explicit operator/source/worker boundaries are now documented in
[workflow-triggers.md](workflow-triggers.md). It uses existing source intake and
reviewed owner admission; this does not enable a production scheduler or grant
an agent execution permission.

The staged DAO chain requires one exact `nextRouteId` and locks the predecessor
run before producing a handoff. This separate planner covers one bounded,
pre-reviewed fan-out: an independently verified completion may unlock a reviewed
Workflow revision, a task revision or both. It produces no effect on its own.

Graph nodes name only internal `workflow` or `task` UUIDs and exact revisions.
A graph is a fixed rooted tree: 24 nodes, at most four direct successors and at
most four edges from its root; any duplicate, join, unreachable node or cycle
invalidates the entire graph. A join needs individually verified prerequisites,
not this any-one-result mechanism. The root must be a Workflow. Each completion
prepares only its own immediate successors; a child needs a distinct verified
completion before its descendants can be considered. A Workflow node must not
select another unbound graph or regenerate its ancestry when started.

The future transaction owner must load the reviewed graph and its immutable
digest pinned on the original Workflow lineage, verify the currently active
review digest, read the exact committed predecessor Workflow record, and
independently obtain and verify its current source receipt. The normalized
receipt must match the parent node revision, original run, op ID and result
digest. For each immediate target obtain a fresh, signed, exact-purpose Roles
decision and target-source proof for that immutable graph, workspace, target,
revision and predecessor. The planner consumes normalized *already verified*
facts; it does not verify signatures and its return value is not authorization.
Never feed it request/model assertions or discover successor routes from task
content. Failure to verify any one target holds the entire fan-out.

When mounting this later, under the parent lock recheck lineage, bindings,
review, current grants, receipts and deadlines, then stage all planned
executions and their original identifiers in a single transaction. Enforce
unique durable dispatch keys scoped to workspace. Predecessor completion and
lineage must be immutable: repeat or race returns the same committed dispatch
receipts; conflicts hold rather than minting another key or starting a different
graph/child revision. Child executors still enforce their own purpose and
authority. Use typed approved internal entry points only; no new public route,
arbitrary model tools, or automatic credential/grant creation.

No production mounts, storage migration or schedulers are included. Before
claiming live behavior, verify transactional rollback/retry and no duplicates
across a real restart, verify separate downstream source receipts and demonstrate
both an approved task and a child workflow under the actual scheduler and
current grants. Existing one-note production pilot remains no-successor.

## Isolated transaction regression
Run `node --test tests/reviewed-successor-mount.test.mjs` after installing the
normal development dependencies. The test reuses the Workflow SQL contract,
native claim handler and signed CRM completion handler in an on-disk PGlite
fixture. Its test-only transaction wraps the verified completion, graph/target
checks and two reservation inserts. A forced constraint failure on the second
insert backs out both reservations and the first completion. A denied or
expired target authority holds the whole batch. A valid retry stores exactly
one task intent and one child Workflow intent; two concurrent callers and a
retry after closing/reopening the same temporary store produce the same keys and
rows. PGlite serializes these fixture calls; this is not multi-instance or
power-loss validation.

The fixture uses local synthetic signing keys, not live Roles/CRM evidence.
Its fixture-only table is not a migration or outbox deployment. It does not
dispatch either child, start a worker, or call a service. Production still lacks
a private typed successor entry point, bounded credentials, durable delivery
and source-confirmed completion for child Workflow and task targets. Do not
substitute the human-session `runs/start` route to claim that proof.
