# Bittrees Workflows

Workflow registry at https://workflow.bittrees.org. React/Vite frontend, Vercel Node API, durable Neon tables isolated under `workflow_`. Uses the existing Bittrees hosting and wallet identity stack so it can participate in the central Roles policy.

## What works

- Public source-reviewed registry, role/type/site/status filters, sorting and export.
- Ordered process steps with responsible roles and human/automated labels.
- Wallet SIWE sign-in: host-bound, single-use five-minute challenge, eight-hour host-isolated secure sessions.
- Add, remove, pause and resume registry workflows. Removal cancels open hub runs and retains history.
- Durable hub-managed human runs with ordered completion, evidence, pause/resume/cancel and revision checks.
- A real automated Roles health check with stored success/failure receipt.
- Current central Roles policy enforcement on every operation; mutation statements lock and recheck the policy, grant validity and current record revision atomically.
- Roles top-level view and index directory integration in their companion changes.

## Authority activation

No administrator bypass or bootstrap grant exists. `raging.eth` resolved on 15 October 2026 to `0xE5350D96FC3161BF5c385843ec5ee24E8B465B2f`. The grant is wallet-bound; ENS transfer does not transfer authority. Its activation requires a controller-approved policy.

Connect that wallet and select **Workflow authority → Prepare admin proposal**. The generated document preserves other policy entries and adds the exact `workflow` scope, `workflow.administrator` role and `workflow-raging-admin` grant. Review `policy` in the downloaded envelope and use TLD **Controller policies** to prepare the shared policy, obtain the Safe threshold approval, execute and activate it. The current head revision/digest is bound; regenerate if another policy activates first. A no-policy installation gets only this requested workflow scope; other product scopes require their own reviewed policies. Existing expired grants are not revived.

The authority is the shared `roles_authority_head` / `roles_authority_policies` storage owned by Roles and activated through TLD. The hub never writes those tables. Role labels on workflows are discovery metadata, not grants. An administrator needs `workflow.manage` on `registry`; operators need `workflow.execute` on the exact workflow ID and `workflow.read` on `registry` to view run history. All must be in an active `roles-authoritative` workflow scope.

## Source integration limits

Initial definitions are reviewed source workflows, not an exhaustive discovery or live synchronization claim. External workflow controls link to the source website. Pausing/removing a listing does not pause/delete source schedules. Private source histories and roles are not inferred. Source automation cannot be triggered through the hub until a source-specific connector enforces its native permissions and returns a real receipt. No outbound messaging, treasury action or arbitrary URL dispatch is implemented. Hub automation currently supports only the fixed read-only Roles health endpoint. Automated runs are manually triggered; this release does not add background schedules.

## Development

Node 22+, `npm ci`, `npm run dev`, `npm test`, `npm run build`. Provision `DATABASE_URL`, `APP_ORIGIN`, and optionally `ETH_RPC_URL` server-side. Run the additive migration/seed with `node --env-file=.env.local scripts/migrate.mjs`. Schema applies only workflow tables; existing definitions are not overwritten. Production must use `APP_ORIGIN=https://workflow.bittrees.org` and HTTPS. Secure cookies are not weakened in local preview.

Secrets are excluded from Git and client bundles. API responses omit database/provider details. Catalogue has an explicit CORS allowlist for the public Roles and index views; private runs do not enable cross-origin access.
