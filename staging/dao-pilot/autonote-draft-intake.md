# AutoNote draft handoff in staging

The fixture handler accepts `POST /api/staging/autonote-drafts/{operationId}`
only when explicitly enabled in its test assembly. The browser and deployed
Workflows API have no such route. The test drives the handler with an HTTP
request object, an in-memory receipt table and separate source readers.

| Existing boundary | Contract |
| --- | --- |
| AutoNote `POST /api/integrations/crm/preview`, then `POST /api/integrations/crm/publish` | Owner reviews accepted actions at an exact meeting version. The export currently omits citation IDs and the source revision. |
| CRM `POST /api/integrations/autonote/publish` | Checks the current connection and CRM record access. Returns export item and record IDs for an unassigned Open task. |
| Workflows `POST /api/task-assignments/{assignmentId}/intake` and `/claim` | Separate reviewed assignment and device authority. |
| Workflows `POST /api/task-runs/{runId}/crm-result-lease` and `PUT/GET /api/task-runs/{runId}/completions/{operationId}` | Separate exact run, lease, result and current CRM/Role proof. |
| MCP `workflow_claim`, `workflow_renew`, `workflow_complete` | Existing generic worker tools call Workflows `/api/device/call`. The native CRM broker's typed ingress is `POST /v1/crm-assignments`. |

## Fixture contract difference

- AutoNote's reviewed handoff supplies one original operation ID, approval ID,
  tenant, workspace, principal and exact source tuple. The source tuple has the
  meeting ID, revision, action ID, citation IDs, and digest of the reviewed
  projection. There is no transcript text in the handoff.
- The CRM producer must return a short-lived signed
  `autonote-draft-receipt` bound to that operation ID and the digest of the
  handoff. It names the exact draft ID and revision, with `status: "draft"`
  and `assigneeId: null`. It uses the separate signing domain
  `Bittrees CRM AutoNote draft receipt v1`.
- Current scoped Role, AutoNote approval and CRM draft readbacks are
  separate dependencies owned by the server. They recheck the same scope
  and evidence before acceptance and on every replay. The source owner's
  release approval and destination CRM consent remain with their apps.
- Workflows acknowledges the draft once under the original operation ID.
  A fresh signature can recover the same acknowledgement. A different
  draft or revision under that operation holds. The receipt cannot create
  a run, claim a lease, complete a task or release a successor.

The missing producer is the reviewed AutoNote export plus a CRM-owned draft
writer and receipt issuer. The existing MCP scheduling and worker interfaces
have no approved AutoNote draft producer or wake mapping. This handler adds
neither. Any later wake must start with a separately approved assignment and
its own source and Roles checks.

## Disposable verification

```sh
node --test tests/dao-pilot-autonote-draft.test.mjs tests/dao-pilot-agent-rest.test.mjs tests/dao-pilot-agent-chain.test.mjs tests/crm-result-lease.test.mjs
```

The test uses one fictional action and one exact citation. It simulates a
lost acknowledgement and fresh handler assembly, tests damaged signatures,
expiry, wrong scope, viewer access, assignment of the draft, transcript
revision changes and revocation, then sends the same signed draft proof to
the actual worker intake and completion handlers. It verifies one stored
draft acknowledgement, zero runs and zero device jobs. No live source
reader, authority adapter, CRM draft writer or mounted route is configured.
