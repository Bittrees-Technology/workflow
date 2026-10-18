# Bittrees Workflows

Private workflow hub at https://workflow.bittrees.org. Ethereum SIWE and email-code sign-in, React/Vite frontend, Vercel Node API, and durable Neon `workflow_` records. Roles owns all workflow authority.

## Visibility

No workflow definitions, counts, roles, steps or history are returned anonymously. The browser bundle contains UI code, not seeded workflow data. Catalogue, filters, counts, website lists and exports use only server-authorized records. The parallel Roles view applies the identical shared access contract and never returns grant principals.

- Workflow administrator: current `workflow.manage` grant on `registry`; can view/manage across projects.
- Bittrees partner (assigned role plus at least 420 BGOV): `workflow.ecosystem.read` on `ecosystem`; can view workflows and project role definitions across the ecosystem. This does not grant execution, mutations, private run evidence, source messaging or treasury access.
- Project administrator: `workflow.project.read`, `workflow.project.manage`, and `workflow.roles.read` on `project:<site>`; sees/administers workflows and role definitions only for that project.
- Role member: `workflow.role.read` on an exact project-role resource, such as `project:crm:role:researcher`; sees definitions containing that responsible role in that project. Repeated role labels in other projects do not match.
- Exact workflow permissions: `workflow.read` / `workflow.execute` on a workflow ID are supported. Private run evidence additionally needs `workflow.history.read` on that ID/project or the legacy explicit `workflow.read` on `registry`; administrators retain their corresponding scope.

Roles policy validity, scope enrollment, grant expiry and suspensions are rechecked on every request. A workflow-scope suspension of any verified linked identity blocks alias-based access. Writes lock and recheck the current authority head, verified identity links, grant validity and the current record revision in one statement. Project boundaries apply to creation, pause/remove, execution and run updates.

## Identity

Wallet challenges are Ethereum/domain/URI-bound, expire after five minutes and are single use. Email sign-in uses an eight-digit code, ten-minute expiry, five attempts, single consumption and a browser-bound challenge cookie. Unknown email requests return the same generic response without delivery. Only identities registered through Roles, a current direct grant, or `WORKFLOW_SIGNIN_ALLOWLIST` are eligible for email delivery; eligibility grants no workflow visibility.

Sessions use Secure, HttpOnly, SameSite=Lax host-only cookies and expire after eight hours. Identity-dependent APIs are no-store. The UI rechecks access on focus and every 30 seconds while visible, discards private data after access errors, and signs out a wallet session when the wallet account changes.

Verified email/wallet/profile links come only from `roles_identity_links`; no link is inferred or created by this hub. A `verified-identity` role can follow those links. A wallet-required role still requires that exact wallet sign-in; linking an email does not weaken it.

## Authority activation

No role grants are activated by deployment. The approved activation and exact policy are recorded in `docs/admin-policy-proposal.json`. `raging.eth` resolved on 15 October 2026 to `0xE5350D96FC3161BF5c385843ec5ee24E8B465B2f`; its administrator grant was activated as policy revision 1 on 15 October 2026 after finalized controller Safe approval. The initial validity ends on 14 November 2026. It is wallet-bound and does not transfer with a later ENS transfer.

For a future policy update, use TLD **Controller policies** to load and review the bootstrap draft, or regenerate a proposal with `node --env-file=.env.local scripts/prepare-policy.mjs`. Review its `policy` document through TLD **Controller policies**, obtain the controller Safe threshold approval, execute and activate it. Existing policy entries are preserved; expired grants are not revived. Regenerate if the authority head changes.

The proposal also bootstraps raging.eth as the sole full partner under a strict-majority council. After activation, use Roles → Partner decisions for assignments of Partner, Junior partner, Associate, and project administrator. Full partners alone vote; junior partners and associates do not. One of one initially suffices; adding a second full partner makes the next threshold two of two, and three partners require two approvals. Each vote needs the exact partner wallet signature. Project administrators manage only their approved project; partners receive ecosystem viewing without workflow execution authority.

Tier eligibility additionally requires BGOV on Ethereum mainnet: Partner 420, Junior partner 210, Associate 69. Holdings alone confer no role. Below-threshold tier access pauses; read evidence lasts at most 30 seconds, while proposals and votes require fresh common-block verification. Only eligible full partners count as deciders. A separate administrator grant retains its own permissions.

Council decisions are bound to the current signed policy, membership revision, and exact role change. Membership changes invalidate other pending proposals. The final full partner cannot be removed. The controller Safe retains ultimate policy authority, and its owners/threshold are unchanged. Only that Safe can grant global workflow administration. The raw signed policy remains immutable; server-side access derives bounded workflow grants from approved council assignments, capped by policy expiry and suspensions. Assignments remain until revoked while the controller policy is valid; renew before expiry. No deployment activates access.

The proposal defines per-project role-viewer permission templates without assigning them. A project-role template ID is `workflow.role.<site>.<role-slug>`; its resource is `project:<site>:role:<lowercase-URL-encoded-label>`. The resource, rather than a display label or role ID alone, defines visibility.

## Workflow controls

Ordered steps, human/automated classification, role/site/status filtering, sorting, and authorized export are available. Hub-managed human runs store ordered completion notes and support pause/resume/cancel with revision checks. A fixed automated Roles health check retains the actual source result. Removal cancels open hub runs and retains historical records.

Initial source-reviewed definitions are a starting inventory, not exhaustive automatic discovery. Source controls link to the owning website; pausing/removing a hub listing does not change a source schedule. Private source history is not imported. Remote controls need source-specific connectors and native permission enforcement. No outbound workflow messaging, treasury action, arbitrary URL dispatch or new background schedule is enabled.

## Development

Node 22+, `npm ci`, `npm run dev`, `npm test`, `npm run build`. Server values: `DATABASE_URL`, `APP_ORIGIN`, `ETH_RPC_URL`, server-only `BGOV_RPC_URL`, `RESEND_API_KEY`, `MAIL_FROM`, and optional `WORKFLOW_SIGNIN_ALLOWLIST`. The verified Bittrees sender is `Bittrees Workflows <workflow@bittrees.org>`.

Run `node --env-file=.env.local scripts/migrate.mjs` for additive schema and seed provisioning. Existing definitions are preserved. Production requires HTTPS and `APP_ORIGIN=https://workflow.bittrees.org`. No credentials are committed or included in client assets. Old generated deployment URLs retain the existing hosting-level authentication protection.

## Production database and recovery

Since 15 October 2026, production uses `bittrees_workflow` with login `workflow_production` on `main` in Neon project `bittrees-consolidated` (`holy-brook-94367840`, Frankfurt). Roles remains the authority source in its separate `bittrees_roles` database. Five foreign tables expose authority heads, policies, identity links, partnership councils and BGov balances through `workflow_roles_access`; `ROLES_DATABASE_URL` supports the separately scoped direct BGov write path.

Restore Workflow-owned tables and Roles separately, then recreate the scoped foreign-table mappings and credentials before enabling traffic. The seven old projects have been retired; encrypted backups and recovery keys remain retained. Preview and staging use isolated branches, and Bounties remains on Supabase. Rebuild any code rollback with current environment values rather than promoting an old deployment with retired connection strings.

## News briefing workflows

The News briefing creation listing covers source metadata, generation, validation and IPFS revision storage. News remains the executor. Three hub-managed human workflows support key-point investigation, context expansion and limitations review with ordered evidence notes, existing Roles enforcement and source permissions. The Acer connector imports completed public briefing revisions as paused review proposals. It does not dispatch downstream actions.

Register these four additive definitions using `node --env-file=<server-environment> scripts/register-news-workflows.mjs`. Registration preserves existing definitions and does not start runs or modify grants. Existing exact-ID viewers need an independently authorized grant for the new IDs; project-scoped visibility continues through the existing access rules.

The Acer `bittrees-news-proposals.timer` checks the existing archive every ten minutes, in batches of five, with a durable timestamp/CID cursor. It begins at the latest completed briefing rather than replaying all history. A failed submission retains its cursor; replay is deduplicated by CID and follow-up type. Paused or removed definitions suppress new proposals. No publisher fetches or model calls are added.

The server-only `NEWS_BRIEFING_TRIGGER_SECRET` permits only the fixed review-proposal intake endpoint. Acer holds this token and a News read-only connection, not the Workflow database credential. Generated fields are treated as untrusted text, never arbitrary destination URLs or execution instructions. Key points and limitations create separate review proposals; a context proposal requires a distinct context field. Existing Roles permissions govern proposal visibility and acceptance. Accept for review starts human review steps only; it grants no external-action permission.

### Index correction reviews

The authenticated service endpoint `POST /api/triggers/index-correction` accepts only a fixed correction event from CRM. Configure `INDEX_CORRECTIONS_TRIGGER_SECRET` and the approved wallet in `INDEX_CORRECTIONS_REVIEWER`; register the fixed definition with `node scripts/register-index-corrections.mjs` using the existing database environment. Registration and intake check current Roles authority and never create grants. A submission reference creates at most one run. Only the assigned wallet can complete the explicit publication approval step. This is a human review workflow: publication uses the existing separate site process, and closing the CRM task is manual.

### Local AI device execution

`local-ai` automated definitions run ordered text-generation steps on an explicitly connected Mac. Starting a run creates a durable queue item; a confirmed completion atomically creates its next step. This release does not create recurring schedules or execute arbitrary source-changing tools. Existing source app schedules remain separate.

The worker is disabled by default. Publishing does not enable it or approve a device. After separately reviewed activation, set `WORKFLOW_DEVICE_WORKER_ENABLED=1`; both server keys must also be configured. Apply the additive `migrations/002-device-worker.sql` before deploying the updated session code. Set `WORKFLOW_MCP_DEVICE_TOKEN` to a dedicated random gateway credential and `ROLES_MCP_DECISION_PUBLIC_KEY` to the verified Roles decision key. The device route accepts only gateway requests with a fresh signed Roles decision bound to the exact operation, arguments, tenant, workspace, principal and workflow. Current source-owner authority and revocation are rechecked on every operation. Do not expose this token to a device or browser.

The owner connects an enrolled device under the workflow detail panel after fresh sign-in. Existing sessions with no original authentication timestamp must sign in again to grant a device connection. Roles requires separate exact claim/renew/complete delegation; until-revoked delegation additionally requires each parent `delegate-until-revoked:workflow:<action>` permission. No deployment grants authority.

Run history displays saved output, model identity, instruction hash and evidence hash. A model-generated result is evidence of a local text-generation step, not independent verification of an external action or fact. Claim replay preserves the original lease deadline; an expired claim requires a new operation and consumes one of at most five attempts. Leases last 15 minutes; the Mac bounds each attempt to 12 minutes. Lost completion replies replay the same saved evidence. Revoked or changed authority prevents progress. Administrators should review runs that exhaust their retry limit; do not mark these complete.
