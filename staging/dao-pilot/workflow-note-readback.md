# Protected Workflows note approval readbacks

The staging flag `WORKFLOW_CRM_NOTE_READBACK_ENABLED=1` and the existing
CRM assignment lifecycle are both required. In their absence, both paths
return 404 before opening storage. The existing private Workflows gateway
bearer and the configured Roles decision key are required. The paths accept
only POST without an Origin header, cookie, or query string. Responses have
`Cache-Control: no-store`. The CRM dataset bearer stays at CRM.

Both accept this strict shape:

```text
{version:1,connectionId,assignment,originalRunId,originalRunRevision,destination:"crm-task-note-only"}
```

| Private path | Required exact Roles parameters | Source result |
| --- | --- | --- |
| `/api/task-runs/{runId}/note-review/paused` | `workflow_crm_paused_note_readback` | CRM owner UUID from trusted custody, exact original paused run, assignment, destination, pinned agent and bounded expiry |
| `/api/task-runs/{runId}/note-review/committed` | `workflow_crm_task` | MCP's exact approved run/assignment, queued time, current policy, pinned device and one matching queued/running job and audit event |

Both use the existing `workflow:claim` Roles action for the exact workflow
resource, audience and execution stage. Their signed parameters are
`{tool,arguments:{connectionId,workflowId,assignmentDigest}}` with the original
assignment ID as the signed operation ID. The paused lookup uses its own
parameter purpose and a fresh decision for each lookup. Claim decisions used
to request or apply CRM consent do not authorize either readback. The committed
lookup verifies the existing private MCP `workflow_crm_task` decision. The
readbacks carry no session state and do not consume or issue a grant.

The request selects an exact record. Every output field comes from validated
Workflows storage or a fixed protocol literal. The protected queries check the
current Roles head and owner grant through the existing local policy SQL. They
never refresh BGOV, call an upstream service, start a run, publish a ticket, or
modify a job. CRM custody provisions `crm_owner_id` on the trusted review.
The additive migration `005-crm-note-readback.sql` and the existing approval
transaction bind the committed approval to its Roles head. An older queued
row without that stamp is held. Returned expiry is bounded by the signed
decision, current owner grant, original review and device. An exact promoted
run is ineligible for paused lookup. A completed or revoked run or missing
or ambiguous job or audit evidence is ineligible for committed lookup.

## Verification

Focused checks from the Workflows checkout:

```sh
/opt/homebrew/opt/node@24/bin/node --test \
  tests/crm-result-lease.test.mjs tests/device-expiry.test.mjs tests/device-worker.test.mjs \
  tests/dao-pilot-agent-rest.test.mjs tests/dao-pilot-agent-chain.test.mjs tests/dao-pilot-crm-trigger.test.mjs \
  staging/dao-pilot/workflow-origin-acceptance.test.mjs staging/dao-pilot/workflow-note-approval.test.mjs \
  staging/dao-pilot/workflow-note-readback.test.mjs
```

Actual staged CRM issuer and MCP adapter with local in-process transport and
disposable PostgreSQL:

```sh
export DAO_CRM_SOURCE=../../crm-precommit-defensive-2026-12-07
export DAO_MCP_SOURCE=/Users/jhineline/.codex/worktrees/mcp-transport-review-20261207/mcp
DAO_COMPOSE_NOTE_READBACK=1 TSX_DISABLE_CACHE=1 /opt/homebrew/opt/node@22/bin/node \
  --import /Users/jhineline/.codex/worktrees/dao-observer-20261207/ai/node_modules/tsx/dist/loader.mjs \
  --test staging/dao-pilot/workflow-note-readback.test.mjs
```

Roles signing and runtime attestation in the composition are synthetic.
The CRM issuer performs its actual protected owner-consent and task checks.
The MCP adapter performs its actual signed read flow and checks actual
committed Workflows metadata. No native handoff ticket or run is launched.

The current CRM issuer issues a proof only while the original run is paused.
The MCP adapter can inspect a committed run while that same proof is still
fresh. Once it expires, the committed readback alone cannot release work and
the paused issuer cannot renew it. An independently approved CRM mechanism
for current post-approval consent is still needed for delayed discovery.
Production transport, native acceptance, and activation stay outside this
staging change.

## 9 December 2026 result

45 focused cases passed. The composed test on PostgreSQL 16.15 passed in
11.8 seconds. Original run `b417cf4b-1998-43f2-8d1e-37ab66999776`, assignment
`937c4f4e-bf3e-4c2c-bce7-b961e361cbc7`. Two authenticated paused reads fed the
CRM issuer. Two committed reads fed MCP before and after consent expiry.
MCP was initially eligible and then held after expiry. Renewal on the paused
readback was denied after promotion. CRM stored zero assignments, results or
notes. Disposable database and socket cleanup completed.
