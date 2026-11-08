# Protected CRM assignment claim

`POST /api/task-assignments/{assignmentId}/claim` is disabled by default. It
requires the existing device worker configuration and
`WORKFLOW_CRM_ASSIGNMENT_CLAIM_ENABLED=1`.

The request contains the exact CRM assignment, including the task and workflow
revisions and assigned device principal. The protected gateway supplies its
existing bearer, the device connection ID, a stable idempotency key, and a fresh
base64url-encoded Roles decision. The signed workflow claim parameters include
the canonical assignment digest. The claim path checks the device connection,
owner authority, workflow revision and proof expiry through the existing queue
transaction.

The route only claims a pre-existing run with the exact server-owned
`crmAssignmentDigest` in its document. It never creates a run. A replay with a
fresh decision and the original operation ID returns the existing live lease.
A linked assignment cannot be claimed, renewed or completed through ordinary
device operations. Expired linked claims cannot be replaced automatically.

## Intake and completion

The lifecycle routes require the claim flag plus
`WORKFLOW_CRM_ASSIGNMENT_LIFECYCLE_ENABLED=1` and a pinned, purpose-specific
Ed25519 public key in `WORKFLOW_CRM_ASSIGNMENT_PUBLIC_KEY`. Apply the additive
`003-crm-assignment.sql` migration before enabling. It adds a unique index for
assignment IDs without changing legacy runs.

- `POST /api/task-assignments/{assignmentId}/intake` receives the exact
  assignment and a fresh CRM-signed assignment proof. One SQL statement checks
  the current owner, workflow revision and device grant, then creates the run
  and its first job atomically. An exact retry returns the same run. A different
  revision under the same assignment ID is held.
- `PUT /api/task-runs/{runId}/completions/{operationId}` requires both a fresh
  CRM-signed durable result receipt and a fresh Roles decision. The signed
  decision binds the method, run, operation, device connection, assignment,
  lease, CRM operation and result digest. The transaction checks authority,
  lease, workflow revision and one-use proof before recording completion.
- `GET` on the same completion resource verifies both proofs and reads the
  original receipt. A retry cannot change the result, repeat completion or
  enqueue a successor. The first slice accepts single-step local workflows.

The protected gateway supplies base64url JSON in `x-bittrees-crm-proof`, with
`proof` and `signature` fields. The signature covers the canonical proof with
the domain prefix defined by `crmAssignmentProofMessage`. CRM must issue the
assignment proof from its current authorized record and the result proof only
after committing or reading back the exact durable CRM receipt. The client
cannot mint either proof. The CRM issuer and protected gateway forwarding are
still pending. Local tests use independent synthetic CRM and Roles signers.

## Source result lease proof (default off)

The read-only `POST /api/task-runs/:runId/crm-result-lease` route requires
`WORKFLOW_CRM_RESULT_LEASE_ENABLED=1`, the existing device/lifecycle gates,
protected gateway bearer and existing ecosystem signer. Missing configuration
rejects before storage. It creates no run, claim, lease renewal, completion or key.

The exact assignment, native connection/credential/runtime lease/digest, Roles
request and original CRM/central operation IDs bind each signed proof. A fresh
workflow:complete decision and current owner/device authorization are required.
The route checks the actual SQL run, workflow revision, single worker step and
lease before signing a proof valid for at most five seconds. CRM pins the signer
and compares every scope field; a caller's assertion of a lease is insufficient.

Result writes require state running and an unexpired lease. Receipt recovery and
separately approved source finalization can use state completed only when the
saved completion already matches the exact CRM operation/result digest (and
central completion operation where supplied). They do not renew authority or
permit another source result write. A read-only recovery operation is distinct
from a mutating finalization even though both retain the original completion ID.

The frozen verifier in lib/crm-result-lease-contract.mjs is shared byte-for-byte
with CRM. Local SQL fixtures cover forgery, expiry, each scope boundary, device
and owner revocation, running/completed separation and original receipt recovery.
These tests do not enroll a worker, activate source consent or establish live use.
