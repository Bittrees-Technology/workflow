# Phase 1 e2e v4 — composed staging gate

Extends v3 commit `ba02bbe06cc79e845125d8dc547d209c9a46f6de`, fixture blob
`461ef4bb6434a20137cdd3208c6b882f3868b567`. This change contains tests and
documentation only. It adds no application route, migration, grant or scheduler.

Observed result on Node 24: **25 passed, zero failed/skipped**.

## Actual chain

1. Index's actual correction route/pilot/signer emits source `work.created`.
2. Actual CRM source intake verifies the fixture source key and a separately
   pre-reviewed exact mapping, creates one task/work item and canonical CRM
   `work.assigned` outbox event.
3. Actual Workflow signed intake creates one paused original run. Actual reviewed
   device admission creates one step-0 job, including wrong-device/conflict and
   exact-replay checks. Preparation works with execution disabled.
4. The actual protected worker claim/renew/complete consumes one deterministic
   result under fresh exact signed fixture Roles decisions. Current owner-policy
   suspension, device revocation, Workflow pause and a signed Roles denial each
   prevent the next claim without spending an attempt.
5. The general completion trigger and existing immutable signing port produce
   one completion envelope. Actual CRM cryptographic verification accepts it.
6. Actual CRM status transitions use `recordVersion`; review reaches record
   version 3 while work revision and the completion's workRevision stay 1.
7. Actual fresh human-session approval issues the exact source approvalRef. A
   separate fixture validator key signs a human validation whose principal
   differs from the generating agent. Both Workflow and CRM validate the exact
   IDs/digests. CRM done requires both envelopes and reaches record version 4.
8. The fixture explicitly composes the existing owner-authorized CRM
   `saveRecord` note port after validated done. Its stable operation derives
   from the original run operation; the note retains the exact project, owner,
   run reference and deterministic result. The work-item finalizer itself does
   not emit a note. This proves existing ports composed by the fixture, not an
   installed autonomous production note adapter or an agent's CRM write grant.
9. After an actual PGlite database close/reopen, fresh callers recover the same
   job, lease, original operation, signed completion, done receipt and note.
   Attempts, deterministic results, notes and completion outbox remain one each.

All status/note writes go through the actual CRM business functions and their
current membership, ownership, reference, optimistic-version and idempotency
checks. No source receipt/approval/decision is seeded. The fictional source
workspace, owner, project, identities and already-granted device are setup data.

The Pg-compatible fixture transport reports SELECT rowCount from actual returned
rows; PGlite affectedRows is zero for SELECT even with a result. Both one-row and
zero-row probes guard that distinction. No application permission or reference
check is replaced.

## Negative and recovery coverage

- No done with completion only or validation only; stale recordVersion denies.
- Cryptographically valid but wrong workId, workRevision, workflowId,
  workflowRevision, runId, resultDigest or evidenceDigest denies in both apps.
- Independent rejection in a disposable database snapshot leaves blocked, zero
  notes and no second generation. This fork is separate from the primary
  accepted history; no rejected decision is reset or removed from that history.
- Generator equals validator, unknown key, altered signature/payload, wrong
  audience, stale source event, changed payload under the original event ID and
  direct Index-to-Workflow deny.
- Note replay with changed content, a foreign owner or another workspace denies.
- Dropped completion/signing/source replies recover the original committed
  records without another generation, attempt, note, completion or status write.

Fixture Roles denials exercise the authoritative decision-consumer boundary;
no external Roles delegation registry is queried or mutated. No installed AI
app or model is launched. The deterministic result function runs once, with
zero real model invocations, paid inference or application network calls.

## Reproduce

Use the existing authorized checkouts/dependencies, no installations:

```sh
export DAO_E2E_WORKFLOW_REPO=/path/to/workflow
export DAO_E2E_CRM_REPO=/path/to/crm
export DAO_E2E_INDEX_REPO=/path/to/index
export DAO_E2E_MCP_REPO=/path/to/mcp
export DAO_E2E_AI_REPO=/path/to/ai
export DAO_E2E_DB_DIR=/path/to/new-empty-disposable-directory
export DAO_E2E_EVIDENCE_FILE=/path/to/new-synthetic-evidence.json
TSX_DISABLE_CACHE=1 node --import "$DAO_E2E_CRM_REPO/node_modules/tsx/dist/loader.mjs" \
  --test --test-concurrency=1 staging/phase1-e2e-v4/gate.test.mjs
```

Register the temporary directory using the local NAS development workflow before
use, and preserve the 20 GiB reserve plus small fixture headroom. The fixture
refuses a nonempty data directory and refuses to overwrite an evidence file.
Retain the closed synthetic database for reviewed artifact closeout.

Pins: Workflow `a81ceed06a731c561b355ba1769ac60e5a3470e2`, CRM
`e0eb61ba21607d03500166b5c73b9156f7f8fd8f`, Index
`9853195326c5b408f6ad4f221be6fe76d0c5e433`, MCP
`297c09ffca94b0dc0070473951f31c6ff7705f25`, AI
`170a57bb65cbdff2f99975ca050fd0d22207a97d`. Workflow must descend from its pin
and all runtime application scopes (including imported DAO adapters) must match
it exactly before/after execution; test/documentation descendants may differ.
CRM and Index require the exact pinned tree and unchanged application scopes.
MCP/AI objects are verified; execution uses the permitted actual protected
Workflow device path, not their installed runtime.

One on-disk PGlite engine contains two isolated schemas. Actual CRM base, work,
source and work-revision migrations plus Workflow base and migrations 002–007
are applied only in this fixture. The rejected snapshot runs separately while
the primary engine is closed, then the untouched primary data directory reopens.
Only storage transport and deterministic generation are fixture implementations;
source, business, crypto, authorization and durable receipt functions are real.

The cross-repository gate is an explicit local operator command. Normal repository
CI runs the existing application suite/build; it does not pretend these external
repositories or native runtime are present. No production delivery, flag change,
grant, schema application, app installation or deployment is included.

The saved evidence includes public verification keys, source/canonical packets,
signed completion/validation, source done/note receipts and note readback. Verify
historical signature/tuple/result-note integrity without opening the database:

```sh
node staging/phase1-e2e-v4/audit.mjs /path/to/synthetic-evidence.json
```

The auditor checks five signatures (including the separate rejected fork). It
is read-only historical evidence verification, never fresh execution authority.
