# Private, default-off Workflows note approval composition

`createPrivateNoteHost(ports, handlerOptions)` assembles the existing Workflows
implementation for one exact, host-bound task. The ordinary default HTTP handler
does not call it. It returns no handler without the lifecycle, note review,
private approval and readback switches, the three trusted host ports and the
two separately held readback bearers.
No new route, network client, credential, service identity or grant is created
or loaded by this assembly.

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

The private host mounts the existing paused and committed readback hooks only
with that same exact binding. The inbound request still needs a current
purpose-bound signed decision and protected bearer. The private host takes
`readbackCredentials.crmSourceBearer` from the CRM-owned source reader custody
and `readbackCredentials.mcpCommittedBearer` from the MCP committed reader
custody. The server accepts the CRM bearer for paused or committed evidence,
and the MCP bearer only on committed; the route still requires its exact
independently signed purpose. These bearers must
be distinct from one another and from the generic device gateway token; there
is no environment or generic-token fallback. A mismatching task, scope
or lease is rejected before storage; the pinned owner must also match the
locally recorded owner. The response never outlives the host binding. The
handler rechecks the binding after its storage read, so revocation or pin
replacement during the read prevents disclosure. Paused and committed evidence
remain non-interchangeable. No browser cookie or origin authorizes readback.

`createPrivateNotePilotDeployment` supplies the fixed Workflows → CRM transport
for a deliberate private host installation. It takes a dedicated CRM dataset
bearer in server custody, distinct from both reverse readback bearers and the
generic Workflows device token, and an explicit authenticated `crmTransport`
port. There is no default global fetch: a bare HTTPS request with the dataset
bearer is not the private host transport identity that CRM verifies. The port
must prove that identity and must not send browser fetch metadata. It does not read a bearer from the request or
choose a URL from the request, environment or pin. It only posts the exact
body and independently checked claim decision to
`https://crm.bittrees.org/api/private/workflow-note-consent/paused`. It does not
call the separate committed issuer or any generic task route. No redirects,
cookies, query parameters or alternate origins. The source read uses a timeout
bounded by the signed decision and original pin (at most five seconds), and
accepts only the exact endpoint's HTTP 200 JSON response with a hard decoded
body bound of 12 KB. The pin and claim decision are rechecked after the
response, and the original intake verifies the actual CRM signature and scope.

A lost approval response is recovered locally. The currently authorized owner
must still match the exact reviewed task and pin, current policy and queue
stamp, live device and lease, run, and a single durable job and approval event.
This returns the original receipt only; it cannot reopen the paused CRM
issuer, append content or enqueue work. It is not authority for pickup or a
replacement for separately verified CRM postapproval consent. Missing,
changed, expired, revoked or ambiguous evidence holds instead of manufacturing
a receipt.

This is unmounted composition, not evidence that the live host can authenticate
either port. Deployment needs separately reviewed private wiring at both ends:
a current native/service-signed decision delivery channel that does not export
the device key, a CRM paused issuer mount with its authenticated source-owned
adapter and bounded response, and trusted exact one-task custody. Do not mount
with public discovery identity, shared credentials or fixture-only signers.

Acceptance invokes the actual `runs/update` Request handler with authenticated
fictional owner, signed synthetic proofs and disposable PGlite. Negative cases
must leave no job. Verify both actual readback paths, the wrong task/purpose and
owner, deadline capping, and a revocation between database result and response.
Exercise the fixed peer URL through a synthetic HTTP Request/Response, with
redirect, extra bytes, bad origin/status/type, invalid proof, deadline and
revocation failures holding approval. Confirm one job and event despite replay, with no external request. The existing native composition mode uses its separately pinned
readers; this change does not run or authorize an installed worker.

The default production factory leaves protected paused/committed readbacks
unmounted (`readPrivateNoteBinding=null`) even if all environment flags are
present. The preparation migrations are not invoked by this release.
This slice is one note only; note approval queues one job and does not create
another run. Deliberate successor and workflow fan-out are separate rollout
gates and are not activated by this change.
