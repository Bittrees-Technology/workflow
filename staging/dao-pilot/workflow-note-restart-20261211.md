# Restart before note intake forwarding

Native candidate `fb6f4b6bc4c0ccdc0595a2d3ebfa0db0236309a7` builds on the
current main-based staging journal. The native worker preserves the original
attempt and acceptance. The trusted launcher advances the original intake
marker in one SQLite write transaction immediately before it invokes the
transport. A missing marker or a marker that could represent a forwarded
operation holds on restart. The worker does not infer a transport outcome
from an empty runner journal.

With a positive pre-forward record, the private staging provider compares
the verified native receipt with the exact existing MCP PostgreSQL handoff.
It uses the actual MCP postapproval verifier and CRM issuer to check fresh
Roles and exact current source consent. Both reads belong to the same
original operation. It leaves the original handoff and its deadline intact.
A private continuation provider and verified uninterrupted journal custody
are required. The installed app's ordinary startup does not supply that
provider. The fixture begins from one explicitly reviewed paused task and
does not seed a queue job, worker attempt, or CRM receipt.

## Reproduction

```sh
export DAO_RESTART_NATIVE_COMMIT=fb6f4b6bc4c0ccdc0595a2d3ebfa0db0236309a7
export DAO_AI_SOURCE=/Users/jhineline/.codex/worktrees/dao-observer-20261207/ai
export DAO_CRM_SOURCE=../../crm-precommit-defensive-2026-12-07
export DAO_MCP_SOURCE=/Users/jhineline/.codex/worktrees/mcp-transport-review-20261207/mcp
export DAO_COMPOSE_NOTE_READBACK=1
export TSX_DISABLE_CACHE=1
for case_name in resume-before-forward hold-uncertain-forward; do
  DAO_NOTE_ACCEPTANCE_CASE="$case_name" /opt/homebrew/opt/node@22/bin/node \
    --import "$DAO_AI_SOURCE/node_modules/tsx/dist/loader.mjs" \
    --test staging/dao-pilot/workflow-note-readback.test.mjs || break
done
```

MCP `3301742ce69fcd84d868145ee775d419be223b20` retains the exact reviewed
adapter and journal code from `6500de7`. The two cases use the actual native
30-second timer, protected Workflows approval/readbacks, actual disposable
CRM source handlers and the real staged journals. The transport interruption
and process restart are staged in-process. Roles keys, device attestation, and
the model-output validator are synthetic. The positive case uses the
already-installed, digest-checked Qwen 3 1.7B via the local Ollama listener
with fictional model input. The negative case issues no model request.

## Results

The pre-forward test passed in 98.0 seconds. The first cycle reserved one
native attempt and lost the intake request before it entered the launcher.
The 32.695-second restart cycle verified fresh consent and recovered the
original operation. It ran the local model once, wrote one CRM note and
committed a receipt-verified Workflows completion. The test dropped that
completion reply. The third natural tick read the same receipt and left the
original attempt and CRM note counts at one. The source task stayed Open
at revision 2.

| Evidence | ID |
| --- | --- |
| Original operation | `ef6a7628-5811-44e9-948c-427a05b7b4f2` |
| Original Workflows run | `0190ac11-4292-4051-9efd-56103b54abd9` |
| Native handoff | `699cbe9d-808e-485e-b03f-1667a9334bd3` |
| CRM note | `8d03e04a-2bd5-4b18-9736-5afa1e10345b` |
| CRM note operation | `723f57b5-598b-4682-ab85-b0eb7afefb18` |
| Workflows completion operation | `a960a593-9094-4723-b0b0-9f4a9ddc187b` |

The uncertain-forward test passed in 67.1 seconds. It interrupted the
transport after the durable forwarding marker for original operation
`a1e76f13-f358-4564-96f9-cd533598b8b7`. The next natural tick held. It preserved
the original attempt and recorded zero continuations, source calls, model
invocations, CRM assignments, CRM notes or completion receipts.

The 45 focused native checks, TypeScript verification, and 45 focused
Workflows checks passed. The existing Workflows checkout had lost its
dependencies to cleanup. Its locked test dependencies were restored from
the local npm cache with scripts and network disabled. No package or model
download was needed. Disposable databases and journals were removed at
test closeout.

## CRM-origin approval rehearsal

`DAO_NOTE_APPROVAL_SOURCE=crm` selects the CRM owner approval service used by
`POST /api/datasets/workflow-task-consents` on CRM base `8b88ec2`. The
fixture prepares a paused review, then proves a different active CRM user and
an unapproved task cannot queue it. It commits the exact task consent as the
CRM owner. The staged in-process test hands that committed approval to the
existing protected Workflows queue service, which independently checks CRM's
signed proof and current Roles. No Workflows browser session is created and
no second human approval is requested. Repeating the CRM approval returns a
conflict and leaves one original job.

This setup exercises the server-side CRM approval used by the browser. The
handoff is a fixture callback, since CRM consent persistence does not itself
enqueue or deliver an event to Workflows. There is no new event producer,
public route, approval grant or production rollout in this test.

Use the same source directories and runtime listed above, with:

```sh
DAO_NOTE_APPROVAL_SOURCE=crm DAO_NOTE_ACCEPTANCE_CASE=resume-before-forward \
  /opt/homebrew/opt/node@22/bin/node \
  --import "$DAO_AI_SOURCE/node_modules/tsx/dist/loader.mjs" \
  --test staging/dao-pilot/workflow-note-readback.test.mjs
```

The CRM-origin rehearsal passed in 104.0 seconds. A scheduled tick reserved
one native attempt and was interrupted before intake forwarding. The next
tick, after native restart, revalidated current Roles and fresh source
consent and continued the original operation. The pinned Qwen 3 1.7B
model ran once. CRM stored one note and one signed result receipt.
Workflows completed from that receipt. The third tick recovered the
dropped completion reply without another attempt or CRM note. The CRM
task remained Open at revision 2.

| CRM-origin evidence | ID |
| --- | --- |
| Original operation | `bb25cba0-0551-4e1c-b17d-a6e4e23abc82` |
| Original Workflows run | `aa20fd82-5a98-4b3e-8c0e-6119a94ec8b1` |
| Native handoff | `9e2a2201-94e6-435d-909f-32916b6ef29d` |
| CRM note | `c375a696-b9ff-450a-afc0-435fa35bc88b` |
| CRM note operation | `6fd0ac73-bef9-4c8a-9133-95bc6590e23e` |
| Workflows completion operation | `2f83de6b-1969-4e0d-9249-9ea7d4038565` |

The regression suite passed 45 focused checks. The integration used
disposable PostgreSQL and SQLite, synthetic Roles signing and runtime
attestation, and the existing loopback Ollama listener. The fixture
removed its databases and socket on exit. No deployed app, permissions,
credentials, scheduling, or spending changed.
