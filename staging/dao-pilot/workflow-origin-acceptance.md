# Workflows-origin automatic execution gate

The browser entry points are `POST /api/workflows/create`,
`/api/devices/grant`, and `/api/workflows/status`. The disposable handler
probe exercises these routes with fixed synthetic Roles and an approved
Local AI connection. Creation, pause and activation log their normal
events without producing an assignment, run or device job. Withholding
confirmation, duplicating the approval and revoking the connection also
produce zero jobs. No test calls `runs/start` to simulate an automatic
trigger. The separate `runs/start` route creates generic device work and
requires an explicit call. That queue path does not bind a CRM task or
writeback receipt.

The missing edge is a Workflows-owned approval event or outbox that binds
the exact eligible CRM task revision and approved agent to the existing
typed assignment intake. The current native assignment timer reads its
approved assignment list. It does not consume Workflows definition or
device-approval events.

## 9 December 2026 readback

- The browser-handler probe exited 0 with one passing test. Workflow
  `6051432a-824e-4311-a896-34731ab4323d` and device approval
  `e4d3f9d2-2449-4007-b92a-921f6d1ccc62` produced zero runs and zero jobs.
- The composed downstream test exited 0 with one passing test. The actual
  CRM source handler created one synthetic A note in disposable PostgreSQL
  16.15. After database restart, the protected broker read the same receipt.
  The pinned Roles verifier made ten SELECT-only inspections. Two natural
  timer cycles took 30.042 and 30.045 seconds. After losing the first
  response, the fresh native service finished one B job and read back one
  terminal receipt. Wrong, expired, revoked or uncertain evidence left B
  unqueued. The database and socket directories were removed after shutdown.
- The fixture directly seeded, claimed and completed A. It exercised the
  actual timer and native assignment service for B with a synthetic model,
  validator and B CRM result receiver. The A note and protected receipt
  path used actual CRM source and broker code. This is downstream evidence.
  Automatic Workflows-origin and CRM Ready-event delivery remain unverified.

| Synthetic evidence | Original identity |
| --- | --- |
| CRM A task | `00000000-0000-4000-8000-000000000012` |
| CRM A note operation | `64959490-ec28-45f3-9661-695179f535c3` |
| A Workflows completion operation | `ff494a44-86ed-4696-83d9-9728f22d2261` |
| B task | `dfbb1657-d187-4a4a-aa71-de454f0e9338` |
| B terminal Workflows operation | `c9826390-385e-4d71-b85b-e67c5797e12a` |
| B terminal result digest | `678b261447aed14a9bdaddc487f211003cec16220da4ba3e3a04b6da05f42bfe` |

Commands from the Workflows checkout:

```sh
/opt/homebrew/opt/node@24/bin/node --test staging/dao-pilot/workflow-origin-acceptance.test.mjs

export DAO_AI_SOURCE=/Users/jhineline/.codex/worktrees/dao-observer-20261207/ai
export DAO_CRM_SOURCE=../../crm-precommit-defensive-2026-12-07
export DAO_ROLES_SOURCE=/Users/jhineline/.codex/worktrees/roles-pilot-readiness-20261208
export ROLES_STAGING_DEPENDENCIES="$PWD/../../unified-login/repos/roles"
DAO_COMPOSE_CRM_POSTGRES=1 TSX_DISABLE_CACHE=1 /opt/homebrew/opt/node@22/bin/node \
  --import "$DAO_AI_SOURCE/node_modules/tsx/dist/loader.mjs" \
  --import "$DAO_ROLES_SOURCE/scripts/staging-existing-deps.mjs" \
  --test staging/dao-pilot/agent-chain-native.test.mjs
```

Workflows base `4d123ca3e96771115646657f60aadf2745bbe3b7`.
API SHA-256 `b42c539d6cca3305aaa915228552df24913e8eb359964a6c20349c641cda9ea3`.
Browser probe SHA-256 `40cefc39ea3505926c87bedb3a444d88a1e3632e78784c51e501cef3aaf163b5`.
Composed test SHA-256 `5f46dec894371e7c0f37c6589b362d5a5b510796aa71afe42e312d39874bc65a`.
No production calls or installed app activation.
