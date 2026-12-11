# Delayed one-task note pickup

This fixture composes the actual Workflows run approval and protected readbacks,
the CRM paused-consent issuer, MCP `11747ac5f1e1b2c359c6f94eb2e9244a034f7c3f`,
and native note admission `0e49a8e0693d80e7bf632bd2e57ea9d077d7a444`.
It starts with one paused Workflows run, one finite reviewed agent pin,
and the exact CRM owner's pre-existing consent for a synthetic open task
revision. No CRM assignment, Workflows job, native attempt, handoff, or
receipt is seeded.

The first actual 30-second timer runs while the review is paused. The
existing Workflows UI handler then accepts one explicit approval, using the
actual staged CRM paused issuer and its Workflows readback. A fresh native
service, broker session and MCP adapter open the same disposable journals.
The second actual 30-second timer reads the canonical committed metadata
after the original five-second CRM proof has expired. The postapproval
consent adapter is deliberately missing. MCP must hold before reserving
or publishing a ticket, and the native service must hold before recording
an attempt. The test stops at that boundary. It cannot turn a missing
adapter into a positive source or model result.

MCP's actual PostgreSQL journal uses the already-open disposable CRM
fixture database via an isolated schema and a private Unix socket. The
native service uses fresh SQLite files in the same registered fixture
directory, reopening them after the service restart. The timer expression
comes from the pinned companion source. There is no installed-app launch,
network transport, model load, production data or live storage. Runtime
attestation, gateway keys, and Roles signing are synthetic. The staged
source routes, queue, journal and native admission code are exercised.

## Swap-in boundary

The CRM candidate `staging/workflow-postapproval-consent-issuer.ts` exports
`createWorkflowPostapprovalConsentHandler` and
`currentNoteConsentParameters`. It needs a separately signed
`workflow_crm_postapproval_note_consent` decision with the original operation
and exact run, destination, and assignment parameters. The existing private
gateway should call it with the original body plus
`purpose: "crm-note-delayed-pickup"` and the CRM-owned dataset bearer.
Bind its `readCommittedReview` dependency to the existing protected
Workflows committed route, using a distinct fresh `workflow_crm_task`
decision and Workflows-owned gateway credential. A browser session, actor
pin, local committed hint, or earlier consent must not substitute for either
read.

The candidate returns a fresh CRM-signed `workflow-note-postapproval-consent`
envelope addressed to MCP. MCP 11747ac expects the earlier strict
`workflow-note-consent` shape addressed to Workflows. A direct callback swap
therefore cannot run the positive lane on that exact commit. The reviewed MCP
verifier needs to consume the new envelope directly, verifying the literal
purpose and audience, signature, exact operation/run/revision, approval
digest, credential/runtime, current policy, queued timestamp and all
freshness bounds against its just-read Workflows approval. Preserve the
journal's original deadline across publication/recovery. The source owner's
readback must not re-label or re-sign the earlier approval.

The native acceptance reader is a separate gate. MCP requires authoritative
acceptance/absence for the handoff UUID, original operation, native epoch,
pin and original deadline. Native 0e49a8e stores the original assignment
and review digest before an attempt but does not expose that exact durable
handoff receipt. Keep the receiver's status unknown until a reviewed native
bridge can provide it. This fixture never substitutes an affirmative absence
or accepted receipt.

Once those real test transports can be connected, keep the same pre-pins and
natural 30-second timer. Route admitted actions through the protected claim,
CRM task/write/readback, and Workflows completion handlers already exercised
in `workflow-note-native.fixture.mjs`. Verify one independently read CRM
note and one Workflows receipt on the original operation/run. Check the CRM
task remains open at the original revision. Lose a completion reply after
commit, then reopen the same journals on a natural tick and verify receipt
recovery without another model generation, claim, note, or terminal mutation.
Use an already-approved local model only after the authority and receipt
transport boundaries are available.

## Reproduction

From the Workflows checkout, use the separate source-only copy of the exact
native commit and reuse the proven dependencies without installing packages:

```sh
export DAO_AI_SOURCE=/Users/jhineline/.codex/worktrees/workflow-note-delay-20261209/ai
export DAO_AI_DEPENDENCIES=/Users/jhineline/.codex/worktrees/dao-observer-20261207/ai
export DAO_CRM_SOURCE=../../crm-precommit-defensive-2026-12-07
export DAO_MCP_SOURCE=/Users/jhineline/.codex/worktrees/mcp-transport-review-20261207/mcp
DAO_COMPOSE_NOTE_READBACK=1 DAO_COMPOSE_NOTE_DELAYED=1 TSX_DISABLE_CACHE=1 \
  /opt/homebrew/opt/node@22/bin/node --import "$DAO_AI_DEPENDENCIES/node_modules/tsx/dist/loader.mjs" \
  --test staging/dao-pilot/workflow-note-readback.test.mjs
```

## 9 December 2026 delayed readback

The pinned composition passed in 64.0 seconds. A real tick before approval
took 30.014 seconds. After approval and native service restart, the next
real tick took 30.039 seconds and reached the missing postapproval adapter
about 25.2 seconds after the original CRM proof expired. The same queued
job remained unclaimed at attempt zero. Both ticks held with zero MCP
handoffs, SQLite reservations, attempts, or model calls. CRM recorded zero
assignments, notes or result receipts. Workflows recorded zero completions,
and the source task stayed open at revision 2.

- Original Workflows run `3194132d-e867-4daf-8982-2f8c09f01038`
- Original operation and assignment `64b7b916-5708-45cd-a044-66d1122eadc2`
- Original synthetic CRM task `ceda2771-f507-4e25-94dc-b6e1b8c3a11d`

All 45 focused Workflows regression cases passed. The source-only native
worktree was attached to this chat and checkpointed. No files in either
owner's working checkout were changed. Artifact registration of that
detached checkout as a Workflows artifact was held because it sits outside
the Workflows checkout. Its own AI source checkpoint covers the pinned
tree, and the disposable fixture database/journal directory was registered
normally under Workflows.

## Actual CRM postapproval candidate preflight

Running the same test with `DAO_COMPOSE_NOTE_READBACK=1`,
`DAO_PROBE_POSTAPPROVAL_ISSUER=1` and the delayed switch omitted passed in
9.2 seconds. It invoked the actual CRM candidate with the exact current
Workflows committed projection on both independent reads. The candidate
issued a fresh proof addressed to MCP. MCP 11747ac reached that genuine
proof and returned held while it was still unexpired. CRM left zero
assignments, notes or result receipts. This verifies the literal schema
mismatch without extending either proof and without native execution.

- Original Workflows run `552b6963-f418-4bb4-9206-9a7ed4830ef4`
- Original operation and assignment `d858b171-09f9-40cb-9426-6befc71fde6f`
