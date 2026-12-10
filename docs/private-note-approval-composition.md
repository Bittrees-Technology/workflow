# Private, default-off Workflows note approval composition

`createPrivateNoteApproval` is a private dependency for the existing
`createHandler({readCrmNoteApproval})` browser approval entry. Nothing imports it
in normal startup. In addition to existing lifecycle and note review switches,
it requires `WORKFLOW_PRIVATE_NOTE_APPROVAL_ENABLED=1` and all three trusted host
ports. No route, generic network delegate, credential, service identity or grant
is created or loaded by this module.

The host must supply a revocation-aware exact one-task binding and service ports
already authenticated by the existing enrolled device/MCP Roles decision path
and the CRM-owned private dataset connection. The signed decision is verified
against the original operation, exact task/scope, policy, runtime lease and
`workflow_claim` parameters before the CRM port; the same verifier remains in
final Workflows intake. The CRM port receives only the private paused-consent
request, and its own protected source read must use the distinct paused readback
decision. The browser never supplies credentials, identity, scope, proof, URL or
expiry. No workspace-wide admission is accepted. Scope and deadline are checked
again after each host await. CRM's signed expiry may not extend the binding
deadline. The existing final intake independently verifies the CRM signature and
scope and checks policy/device/approval under its local queue lock. As elsewhere,
a remote signed read is a bounded snapshot, not instantaneous cross-service
revocation.

This is unmounted composition, not evidence that the live host can authenticate
either port. Deployment needs separately reviewed private wiring at both ends:
a current native/service-signed decision delivery channel that does not export
the device key, a CRM paused issuer mount with its authenticated source-owned
adapter and bounded response, and trusted exact one-task custody. Do not mount
with public discovery identity, shared credentials or fixture-only signers.

Acceptance invokes the actual `runs/update` Request handler with authenticated
fictional owner, signed synthetic proofs and disposable PGlite. Negative cases
must leave no job. Confirm one job and event despite replay, with no external
request. The existing native composition mode uses its separately pinned
readers; this change does not run or authorize an installed worker.

The production factory also leaves protected paused/committed readbacks
unmounted (`allowPrivateNoteReadback=false`) even if the environment readback
flag is present. The preparation migrations are not invoked by this release.
This slice is one note only; note approval queues one job and does not create
another run. Deliberate successor and workflow fan-out are separate rollout
gates and are not activated by this change.
