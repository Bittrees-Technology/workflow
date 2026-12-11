# Signed work intake v1

Phase 1.2 implements a dormant source intake and evidence outbox. It does not
activate a device, enroll an agent, create a grant, start a model, deliver a
remote write, or install a schedule.

## Routes and custody

- `POST /api/triggers/work` accepts only `{event, signature, keyId}` from the
  pinned `CRM_WORK_EVENT_PUBLIC_KEY`. Ed25519 SPKI public PEM and SHA-256 DER-SPKI
  key ID are required. No request can supply or select a public key.
- `POST /api/triggers/work-validation` verifies the separately signed validation
  envelope against `WORK_VALIDATOR_PUBLIC_KEYS_JSON`, an existing approved
  validator ID to Ed25519 public-PEM map. Missing/removed keys deny even replays.
- Both routes return 404 before opening storage unless
  `WORKFLOW_WORK_INTAKE_ENABLED=1`. Query parameters, methods other than POST,
  oversized bodies, unknown fields, wrong domains and unsigned payloads deny.
- Ordinary session, device and MCP authentication cannot replace either source
  signature. Neither route is an execution endpoint.

The event message is `Bittrees Work Item Event v1\n` plus the existing sorted
canonical JSON of `event`. The outer event has the contract's `issuedAt` and
`expiresAt` numeric milliseconds in addition to `occurredAt`. Receipt age is at
most 15 minutes, future issuance denies, expiry must be current and at most 24
hours after issuance. Payload digest is SHA-256 canonical `event.payload`.
Freshness and the currently pinned key are checked before receipt recovery too.

## Producer contract alignment

This version matches the CRM Phase 1 staged producer's explicit payload shape
`{workItem, autoStart}`. Its source is `crm/lib/work-item-model.ts` and
`crm/lib/work-item-crypto.ts` in the CRM work-item staging implementation reviewed
on 2026-12-11. No CRM files are edited or imported at runtime. The strict work
item includes its `evidence` array and `reviewState` alongside the fields in the
shared work-item contract. No defaults or trimming change the signed bytes.

`work.assigned` requires status `assigned`. `work.created` requires status `open`
and creates a run only with explicit `autoStart:true`. Other event kinds remain
unsupported and deny rather than implying a completion or status change.
Source/work/project/revision fields must agree. High-risk work requires human
review mode. Expired work denies. An accepted event is not a current grant or
proof that a source task can still execute later.

## Source-originated evidence references (v1.1)

CRM remains the sole accepted issuer. Index, Agent and Research source events
must first pass CRM's source intake and canonical outbox; their origins are not
accepted directly by the Workflow trigger.

`sourceRef` recognizes strict `task`, `index-correction`, `agent-task` and
`research-contribution` variants from the shared v1.1 contract. Task references
retain their revision and CRM project equality check. Source-specific project,
publication and content-revision IDs remain evidence metadata, separate from the
outer CRM project, required role and workflow revision. No URL is fetched.

Unknown kinds may retain opaque JSON metadata. Every source reference is bounded
to 16 KiB, eight nesting levels and 512 values, with at most 64 keys per object,
128 items per array and 4,096 characters per string. Unknown kind names must be
nonblank and at most 128 characters. Accessors, custom prototypes, cycles,
non-JSON values, prototype-pollution keys, NUL and malformed Unicode are rejected
without coercing signed fields. Known kinds cannot fall back to opaque storage
when malformed. Known reference URLs must be credential-free HTTPS URLs of at
most 2,048 characters. No metadata field grants authority or enables a device.
All existing required work fields, source key/signature, issuer/audience,
revision, criteria, role and expiry checks remain in force. Existing JSON storage
is reused; migration 006 is unchanged and is not applied by this release.

## Atomic runs and role boundaries

Migration `006-work-intake.sql` is explicit and additive. Apply it only in a
separately approved release; runtime never creates tables. Its single intake
statement locks event identity and work identity, checks the active exact
workflow revision and current approved Roles projection, and atomically stores
an inbox receipt, binding, run and audit event. It rolls back entirely on denial.

`requiredRole.resource` must match an exact resource derived from the workflow's
registered role list using the existing `roleResource` helper, and a known
`workflow.role.read` resource in the approved Roles policy. Labels never select
privileges. This is a conservative catalog check, not eligibility or execution
authority for any agent. A role without a registered projected resource holds.
The definition and revision are rechecked under lock after resource resolution.

Each `(workId, workflowRevision)` has at most one run. Its operation UUID is
allocated once with that durable run. `workId` remains the original source
correlation. Same event ID and content returns the original response; changed
content under that ID conflicts. A second event with the same exact work item
finds the original binding. Changed work revision or work contents never
silently update an existing run. A changed plan requires a separately reviewed
successor or new work item. Replay still checks current workflow/role availability.

New records are **paused**, with pending steps and zero device jobs. They store
work/revision, criteria, risk/review mode, exact role and source references,
evidence references, dependencies, source owner and project IDs and expiry.
CRM owner UUIDs are references only: they are never inferred to be Roles person
identities. The run actor is `service:crm-work`. Existing Roles run-history checks
remain in force. Generic history additionally omits private criteria, source and
owner/project/evidence references; those need a future exact source-authorized
readback. Generic run resume/manual completion cannot advance these runs.
A separately reviewed exact source-to-device binding is still required before
any execution through the existing protected assignment path.

## Validation and completion

The validation route mirrors the shared contract's CRM-destined signed
`work-validation` envelope: exact issuer `https://workflow.bittrees.org`, audience
`https://crm.bittrees.org`, domain `Bittrees Work Validation v1\n`. It does not
reinterpret this receipt as an execution grant. Issuance must be current, lifetime
at most five minutes. The configured validator signer is the trusted approval
service; a human signer must already have authenticated its approval and supply
its approval reference. This receiver does not create that approval or a reviewer
grant. Installing those approved keys is a separate authority review.

A decision must match the completed run and independently verified CRM receipt,
including original work/revision, workflow/revision, result/evidence digests and
the actual assigned device's generator principal. Self-validation denies. Human
work requires human-service attestation and a non-null approval reference.
Criteria must cover the exact acceptance set; accepted decisions must meet every
required criterion. Only scope/identity, decision, digests, timestamps and approval
reference are stored. No raw model output or criteria-result body is persisted.
Same validator revision replays exactly; changed decisions require a new revision.
Validation never marks CRM done, changes run status or releases a successor.

The existing protected `completeCrmAssignment` still verifies the independent CRM
result, lease, original operation and current Roles checks. A database trigger
atomically records a pending completion intent with that verified transition;
completion without the source receipt/job cannot create an intent. Signing uses
`WORKFLOW_WORK_EVENT_PRIVATE_KEY` after the transaction, under the feature flag.
The signed envelope is stored once in `workflow_work_completion_outbox` using
`Bittrees Work Completion v1\n`, the original tuple and five-minute lifetime.
Evidence digest covers the canonical verified CRM receipt reference.

A signing interruption leaves the completed run and pending intent durable.
Authenticated recovery through the existing completion readback signs that
original intent without another device attempt or CRM write. Concurrent retries
return the stored original envelope; expired signed evidence is not refreshed.
No delivery worker or CRM status mutation is added. CRM still needs its separate
accepted independent validation and current source authorization to mark done.

## Tests and limitations

Run `node --test --test-concurrency=2 tests/work-intake*.test.mjs`. Ephemeral keys
are generated only in memory. PGlite runs the actual migration twice and exercises
the real HTTP handlers and SQL, replay/restart, role/revision/expiry denials,
validation, and signing recovery. The lifecycle test additionally uses the real
protected CRM completion and existing synthetic Roles/lease/CRM proof fixtures.
Only that disposable lifecycle case attaches work metadata to an already-approved
assignment. It does not claim that intake automatically binds or executes a live
agent, or that a real human approval/session or remote CRM note was exercised.

The operator test interface is `tests/fixtures/work-items.mjs`. No production key,
live record, model call, network send, schema application or device activation is
part of this test or source-only release.
