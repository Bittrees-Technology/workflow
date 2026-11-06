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

Trusted CRM intake and receipt-backed completion must be added before enabling
this route. Intake must enforce a single run per assignment and verify current
CRM assignment and revision. Completion must independently verify the CRM result
receipt and current authority before advancing the workflow. Local tests attach
the assignment marker through fixture SQL only.
