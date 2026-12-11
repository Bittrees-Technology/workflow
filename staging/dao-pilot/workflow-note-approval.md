# Workflows approval for one CRM note

A staged, trusted custody process records an original paused hub run marked
`crmNoteReview: true` and inserts its matching row using the additive
`migrations/004-crm-note-review.sql` schema. The original run operation ID is
the assignment ID. The review binds the workflow and CRM task revisions,
source project and workspace, approved connection, exact agent credential
and runtime lease, and an expiry. A unique constraint prevents another review
for the same task and workflow revisions within that tenant and workspace.

The run card displays the CRM task link, exact revision and agent. Its
confirmation submits `runs/update` with `action: "approve-crm-note"`, the
current workflow and run identifiers, the revision, and `confirmed: true`.
The server loads task, agent, destination and operation from trusted data.
Generic start, activation and device approval keep their existing paths.

The handler requires the CRM assignment lifecycle, the explicit
`WORKFLOW_CRM_NOTE_REVIEW_ENABLED=1` flag, and a server-injected
`readCrmNoteApproval` function. The default handler has no such function.
Staging injects only its local source adapters. The function provides:

- A short-lived CRM-signed `workflow-note-consent` envelope using the existing
  assignment-proof signature domain. In addition to the signed assignment hash
  and connection, it binds the original paused run, tenant, workspace and the
  literal destination `crm-task-note-only`. The current CRM consent must cover
  that exact task revision and allow a note with task finalization disabled.
- A fresh signed Roles decision for the exact current agent credential,
  runtime, lease, policy and typed claim parameters scoped to the original
  assignment ID. The deciding Roles policy must still be the local current
  head when the run is queued.

Both reads finish before the local queue statement acquires its write locks.
That statement rechecks owner authority, current workflow, original run,
review and device scope with absolute expiries, then promotes the original
run and inserts the existing device job plus one approval audit event.
Replays read the same job. Failed or uncertain source checks leave the run
held. The protected completion route still needs its independently obtained
CRM result receipt. This path does not request CRM task finalization.

## Local verification

From this staging worktree, Node 24 runs the handler and existing regression
suite:

```sh
/opt/homebrew/opt/node@24/bin/node --test \
  tests/crm-result-lease.test.mjs tests/device-expiry.test.mjs tests/device-worker.test.mjs \
  tests/dao-pilot-agent-rest.test.mjs tests/dao-pilot-agent-chain.test.mjs tests/dao-pilot-crm-trigger.test.mjs \
  staging/dao-pilot/workflow-origin-acceptance.test.mjs staging/dao-pilot/workflow-note-approval.test.mjs
```

The optional composition uses the reviewed native timer and assignment service,
the actual protected Workflows routes, and the CRM source handlers in disposable
PostgreSQL. Its broker transport, Roles signer, model and independent model
validator use synthetic fixture implementations. The approval consent envelope is
issued by the fixture only after the actual CRM consent read reports the exact
note-only record. A real CRM signed receipt is independently read and verified
before completing Workflows. No assignment is seeded in either queue by the test.

```sh
export DAO_AI_SOURCE=/Users/jhineline/.codex/worktrees/dao-observer-20261207/ai
export DAO_CRM_SOURCE=../../crm-precommit-defensive-2026-12-07
DAO_COMPOSE_NOTE_NATIVE=1 TSX_DISABLE_CACHE=1 /opt/homebrew/opt/node@22/bin/node \
  --import "$DAO_AI_SOURCE/node_modules/tsx/dist/loader.mjs" \
  --test staging/dao-pilot/workflow-note-approval.test.mjs
```

Production would require a separately reviewed source-owned consent issuer,
trusted review provisioning, and broker adoption of this queue readback.
There is no network adapter, production migration or feature activation here.

## 9 December 2026 readback

Base `4d123ca3e96771115646657f60aadf2745bbe3b7`. The focused regression
suite passed 44 checks. JSX parsed with the existing esbuild executable.
The composed test passed in 65.5 seconds and observed natural ticks at
30.134 and 30.035 seconds. The first cycle committed one CRM note and
one central completion before its reply was dropped. A fresh native
service using the same two SQLite journals recovered the same central receipt
on the second tick. The CRM task remained open at revision 2.

| Synthetic evidence | ID |
| --- | --- |
| Original Workflows run | `1e71f415-10d9-448f-bc8b-23fd0dd9028e` |
| Original operation and typed assignment | `79f9b7a3-02d3-44fd-b317-e34883e14e8b` |
| CRM task | `9b8a7431-249c-42ad-abae-b7b56f61ad6f` |
| CRM write operation | `4a260582-15cf-4efc-a481-50dc551a2af1` |
| CRM note | `9ada1eb2-77f0-4f49-a788-99f808745465` |
| Workflows completion operation | `70ef7695-f13e-4638-b813-6f2a9dc0901e` |
| Verified result SHA-256 | `8713becff7d1850972af18dd22ed823c64ee64e0485c19f0cc5b175d44f25716` |

PostgreSQL 16.15 used a private Unix socket. The composed fixture removed the
database, journals, and socket after stopping the server. No source requests
left the fixture process.
