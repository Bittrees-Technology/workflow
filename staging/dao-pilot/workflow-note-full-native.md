# One-task scheduled Workflows acceptance

The starting point is one exact, finite paused run with the CRM owner consent
and the native pin prepared before approval. The test seeds no assignment, job,
receipt, attempt or handoff. It uses the Workflows browser approval handler
and both protected readbacks, the current staged CRM issuers and signed
receipt routes, MCP `6500de7be110f57cedec9246b47eabffe4db38b3`, and the
native timer, private receiver and SQLite journals from
`110d2f52ea86b505c76776ca0ed4706883c39a79`. The timer expression is loaded
from the exact reviewed native checkout and allowed to fire at its original
30-second cadence. Workflows queues once before the timer. The first
eligible pickup must obtain fresh CRM consent after the original proof expires.

The request transport is in-process with generated credentials and a synthetic
Roles signer, runtime attestation and independent fixture-result validator.
The CRM and MCP stores use disposable local PostgreSQL over a private Unix
socket. Workflow SQL uses PGlite. The native acceptance reader uses the actual
private SQLite receipt and only returns accepted with matching scope. No
affirmative absence or acceptance is synthesized. The positive case uses
the already-installed Qwen3 1.7B tag through the existing loopback Ollama
listener. The fixture checks that the listener has no model loaded and verifies
the exact installed manifest digest
`8f68893c685c3ddff2aa3fffce2aa60a30bb2da65ca488b61fff134a4d1730e7`.
The only prompt is fictional, with an exact one-field output schema. No model
download or remote inference is involved.

## Reproduction

From the Workflows checkout:

```sh
export DAO_AI_SOURCE=/Users/jhineline/.codex/worktrees/dao-observer-20261207/ai
export DAO_CRM_SOURCE=../../crm-precommit-defensive-2026-12-07
export DAO_MCP_SOURCE=/Users/jhineline/.codex/worktrees/mcp-transport-review-20261207/mcp
export DAO_COMPOSE_NOTE_READBACK=1
export TSX_DISABLE_CACHE=1
for case_name in success expired revoked reservation-loss; do
  DAO_NOTE_ACCEPTANCE_CASE="$case_name" /opt/homebrew/opt/node@22/bin/node \
    --import "$DAO_AI_SOURCE/node_modules/tsx/dist/loader.mjs" \
    --test staging/dao-pilot/workflow-note-readback.test.mjs || break
done
```

The test checks pending before approval in each case. The expired case waits
past the real immutable deadline after publication and before native
reservation. The revoked case uses the actual staged CRM owner-consent
revocation on its separate synthetic record just before the natural tick.
Both hold before charging an attempt or touching CRM jobs/notes.

The reservation-loss case interrupts the intake transport after the native
reservation commits and before the launcher forwards the intake. It does not
kill another process. A natural tick after reopening the same journals
shows one durable acceptance and one original attempt, with no forwarded
requests or output. The native service holds because its current restart
branch requires a known CRM/Workflow receipt-reconciliation phase. This
boundary differs from a committed Workflow completion with a missing reply.

The next native code boundary is the transition between the SQLite
reservation and forwarding intake in the private launcher. Before considering
recovery, it needs to durably distinguish pre-forward reservation from a
possibly forwarded request and reconcile the same exact operation against
current sources. A restarted runtime cannot infer absence from an empty
runner phase. A possibly forwarded effect needs its original authoritative
receipt, and an expired or uncertain reservation must remain held. Do not
reset the original attempt, replace the handoff, or regenerate to resolve
either case.

## 9 December 2026 results

The positive case exited 0 in 69.4 seconds. The first cycle took 32.367
seconds, including one real pinned Qwen invocation and CRM writeback. MCP
acknowledged the actual native acceptance receipt. The independently read
and verified CRM receipt admitted one Workflows completion. The handler
committed it before the test dropped the reply. A 30.037-second natural
cycle after restart reconciled the same completion operation through the
signed CRM result and Workflows readback. The original task remained
Open, revision 2. Exactly one claim, one native attempt, one CRM assignment,
one CRM note/receipt and one Workflows completion were observed.

| Evidence | ID |
| --- | --- |
| Original Workflows run | `a7955a1d-dcb8-40a4-9cc6-3a04a82dc85a` |
| Original operation and assignment | `bec13a12-7c10-421e-b038-56dfecca862b` |
| MCP handoff | `595b2cfc-0914-4372-859f-219a8b986899` |
| Native acceptance digest | `3134e0e4efec15668ad809db9fd1046c979d13c4ac410b81005a7d4a6752210d` |
| CRM note | `93af0daa-b459-4bf6-963e-8e186ecb6ec0` |
| Workflows completion operation | `7701998e-813e-4f46-bdb9-c26c138e9af9` |
| Result digest | `8713becff7d1850972af18dd22ed823c64ee64e0485c19f0cc5b175d44f25716` |

| Separate negative | Time | Native attempts | Forwarded operations |
| --- | --- | --- | --- |
| Pending before UI approval | Direct preflight | 0 | 0 |
| Expired after publication | 43.6 s process | 0 | 0 |
| CRM source revoked before pickup | 35.0 s process | 0 | 0 |
| Reservation persisted before simulated loss of intake forwarding | 66.5 s process | 1 after restart | 0 |

The reservation-loss operation was `85d6093f-13f9-46fe-87e5-76d2f53f3158`.
Its central job stayed queued with zero device claims. CRM had zero
assignments, notes and result receipts, and no model was invoked. This
proves the injected pre-forward case; it does not resolve an arbitrary
crash with uncertain source/model effects.

All 45 focused Workflows tests passed. Early composed attempts corrected
two test-only issues, a mismatched CRM fixture signing key and a wrapper
that dropped the private gateway header. Neither issued inference or
completed work. Subsequent independent fixture runs passed. Each disposable
database and native journal was removed after its server/service stopped.
No live app, grant, source record, release or spending change was made.
