# Reviewed general-work device admission

Migration `007-work-device-admission.sql` is an explicit, additive deployment
prerequisite. It changes no existing run or grant and enables nothing. No runtime
auto-migration is added. Both new admission and existing worker execution remain
off by default and have separate flags.

`POST /api/work-runs/admit` requires the existing authenticated owner session,
same-origin POST, authentication within ten minutes, current Roles execution
authority and `WORKFLOW_WORK_ADMISSION_ENABLED=1`. Its strict body is:

```json
{
  "runId": "existing-run-uuid",
  "workflowId": "exact-workflow-id",
  "workflowRevision": 1,
  "workId": "existing-work-uuid",
  "workRevision": 1,
  "connectionId": "existing-device-connection-uuid",
  "principal": "agent:enrolled-agent-uuid",
  "tenant": "exact-device-tenant",
  "workspace": "exact-device-workspace",
  "approvedAt": "2026-12-11T13:00:00.000Z",
  "expiresAt": "2026-12-11T13:15:00.000Z",
  "confirmed": true
}
```

The authenticated owner is supplied by the host, never by the body. The tested
module port is `admitWorkRun(sql, owner, body)`. Approval must be finite, current
and at most 24 hours. Wildcard scope is rejected. The exact connection must
already belong to that owner, principal, tenant, workspace and workflow, and be
active and unexpired. This route never grants, chooses or discovers a device.

The existing canonical CRM intake run and work binding must exist and agree.
Only a paused, unassigned, single automated step at the exact current definition
revision can be admitted. Multi-step work is deliberately held until its
successor approval contract is reviewed; it cannot implicitly queue a second
job. This review permits this workflow's local draft step, not publication,
source status changes, arbitrary commands or new authority.

Admission locks and changes the original run atomically with its sole step-0 job
and audit event. The original actor and operation ID remain intact. Exact replay
returns the original job, even after response loss; changed scope conflicts.
Current owner, device, definition and deadlines are rechecked on replay and on
worker claim/renew/complete. Absolute approval/work deadlines are carried through
row locks. Queuing works with `WORKFLOW_DEVICE_WORKER_ENABLED=0`; `/api/device/call`
continues to reject execution in that state.

## Completion

The general-work trigger requires the completed step-0 job on the exact reviewed
connection and device principal. It records an immutable per-run pending outbox
entry with the job's evidence hash and opaque job/operation/lease references.
No raw model output is copied into the outbox or signed envelope. Existing device
evidence storage is unchanged. The CRM assignment branch still requires its
existing independently verified CRM receipt and is unchanged.

`emitWorkCompletion` signs only committed pending evidence. Signing failure leaves
the intent recoverable; retry returns the original envelope. No scheduler or
automatic delivery is introduced. CRM still owns status and independent
validation: a completion signature alone cannot mark work done.

## Local checks

```sh
npm test -- --test-concurrency=1
node --test --test-concurrency=1 tests/work-admission.test.mjs tests/work-intake-lifecycle.test.mjs
```

`composed.test.mjs` reuses the actual Index source route/signer, CRM source
intake/outbox and Workflow route/worker from the Phase 1 v2 fixture. Set
`DAO_E2E_{WORKFLOW,CRM,INDEX,MCP,AI}_REPO` to authorized checkouts. Workflow must
descend from `ab83220`; external source trees must match the pinned revisions in
the test. Use the existing CRM `tsx` loader:

```sh
TSX_DISABLE_CACHE=1 node --import "$DAO_E2E_CRM_REPO/node_modules/tsx/dist/loader.mjs" \
  --test --test-concurrency=1 staging/work-admission/composed.test.mjs
```

If the CRM source has no dependencies, `DAO_E2E_CRM_DEPS_REPO` may name an existing
installation with an identical lockfile; use its `tsx` loader instead. A bounded
read-only resolver preserves ESM package export conditions and changes no source
or installed files. `DAO_E2E_EVIDENCE_FILE` optionally saves synthetic receipts
with mode 0600 and refuses overwrite. No provider credentials are needed.

The composition uses two schemas in one disposable PGlite engine, actual
additive migrations through 007, fixture Ed25519 keys and a deterministic result.
It proves one reviewed original job, one attempt, completion and signing recovery,
and acceptance by the actual CRM cryptographic verifier. It does **not** launch
Local AI, invoke a model, write a CRM note or change CRM status. This is the
Phase 1.7 boundary proof, not a claim that the full Phase 1 status/validator gate
or production activation has passed. All application network access fails closed.
