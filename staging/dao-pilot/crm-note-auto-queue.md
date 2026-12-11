# Automatic CRM approval delivery in staging

The staging host wraps CRM's existing owner-only task approval service. It
runs that service once and automatically delivers the committed approval to
the existing protected Workflows queue. It needs one independently reviewed
finite binding for the CRM owner, dataset, task revision, workflow revision,
agent, original operation and paused run. Browser callers supply the
existing CRM approval inputs only. They cannot select a destination or
change the original operation.

The staging-only CRM schema in `crm-note-approval-outbox.sql` records a
pending delivery in the same PostgreSQL transaction as the committed
consent. A rollback leaves the route prepared and queues nothing. The
private `crm-note-approval-outbox.mjs` host marks the exact pending
operation as forwarding with a conditional database update, then calls
the approved Workflows service after the statement has committed. The
Workflows service verifies fresh Roles and an exact CRM-signed note-only
proof. A lost response is reconciled with independently authenticated
committed Workflows metadata. If the protected read supplies no matching
receipt, the outbox holds the original forwarding record. No retry sends
a second request after forwarding might have occurred. A host restart
can deliver an original pending row and can read back a forwarding row.

The schema and host are used only by the isolated staging test. The
normal CRM approval route is unchanged. No production transport, new
permission, background poll, dependency or model download was added.

## Reproduction

From the Workflows checkout:

```sh
export DAO_RESTART_NATIVE_COMMIT=fb6f4b6bc4c0ccdc0595a2d3ebfa0db0236309a7
export DAO_AI_SOURCE=/Users/jhineline/.codex/worktrees/dao-observer-20261207/ai
export DAO_CRM_SOURCE=../../crm-precommit-defensive-2026-12-07
export DAO_MCP_SOURCE=/Users/jhineline/.codex/worktrees/mcp-transport-review-20261207/mcp
DAO_COMPOSE_NOTE_READBACK=1 DAO_NOTE_APPROVAL_SOURCE=crm DAO_CRM_AUTO_QUEUE=1 \
  DAO_NOTE_ACCEPTANCE_CASE=resume-before-forward TSX_DISABLE_CACHE=1 \
  /opt/homebrew/opt/node@22/bin/node --import "$DAO_AI_SOURCE/node_modules/tsx/dist/loader.mjs" \
  --test staging/dao-pilot/workflow-note-readback.test.mjs
```

The test uses the CRM server-side approval, real staging SQL and queue
service, private MCP resolver and journal, Local AI scheduler and
SQLite journals, and the digest-pinned Qwen model through the existing
loopback listener. Roles signatures and runtime attestation are synthetic.
It drops the Workflows queue acknowledgement, then reconstructs the
CRM delivery host against the existing outbox. The native portion also
interrupts the first intake before forwarding, restarts on a natural
tick, and later drops and recovers the completion reply. No Workflows
browser approval is used.

The focused outbox test covers rollback, malformed source metadata,
pending delivery resumed on startup, revocation, unrelated receipt and
lost response reconciliation with one original send.

## 11 December 2026 result

The composed test passed in 106.1 seconds. CRM owner approval automatically
sent one Workflows queue request. After the lost response, the reconstructed
CRM host confirmed the committed job through a signed, read-only Workflows
lookup. On the first scheduled Local AI tick, the fixture interrupted intake
before forwarding. The next tick reused the original native attempt,
verified fresh source consent, and ran the pinned model once. CRM stored
one note and one result receipt. Workflows independently verified the
signed receipt before completion. After another lost response, the third
tick recovered the same completion. The CRM task remained Open at revision 2.

| Evidence | ID |
| --- | --- |
| Original approval operation | `39487c68-d206-4bb3-b24a-d37b253ed74a` |
| Workflows run | `e49207fe-9cd1-4c22-8f61-ebf6c78c4a4c` |
| Native handoff | `60787e3a-dc3b-4fa5-bf5c-e1a6210e19b4` |
| CRM note | `46bee826-6f65-4e12-9936-2d24e2c39b78` |
| CRM note operation | `c7c7f2b1-2049-40d0-b2bc-c1803b34a004` |
| Workflows completion operation | `d5e49c90-0f2a-423b-a3fe-dd2e8e9e2a76` |

All 46 focused checks passed. The sandbox database, local journals and
private socket were removed on exit. No deployed app, permissions,
credentials, scheduled jobs or spending changed.
