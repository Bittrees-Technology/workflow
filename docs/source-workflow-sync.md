# Source workflow synchronization

The hub reads current process metadata from source-owned catalogues on each signed-in refresh (the foreground UI refreshes every 30 seconds). It never receives source execution credentials, arbitrary callback URLs or permission grants. Current Roles/BGOV rules still decide project visibility; private workflow definitions additionally require the same verified owner in the source app. A partner or project administrator does not gain access to another owner's private processes.

## Current adapters

- AI: paired workflow delegations, plus saved local workflow/template IDs after the paired companion publishes its index. Unpaired devices are excluded. Revocation, pause and approval expiry are reflected by the source. Last-seen time identifies offline devices.
- CRM: standing lead-research workflows, restricted to the owner's currently verified identities.
- Mercado: operations-notification rule status, excluding recipients and customer content.
- MCP: automation records whose source subject is a verified wallet or email identity. Arbitrary workspace-key subject labels are deliberately not inferred as people; those require an explicit verified owner binding before private metadata can be exposed.
- News: personal publication and subscription workflows, restricted to verified owner identities; destination and publication content are omitted.
- Mail: authenticated, source-signed workflow feed; requires a current exact mailbox grant and owner wallet. Messages, subjects, recipients and mailbox details are omitted.
- AutoNote, Insights, Roles and TLD: the standard source registry is available for future process definitions. Their existing reviewed process handoffs remain in the hub catalog. These apps currently do not expose a custom workflow builder.
- Gov, Research, Capital, Wallet, Chat and Bounties: reviewed process handoffs remain source-managed. Their storage adapters require separate onboarding before a new custom process can be auto-discovered; do not infer dynamic synchronization from the handoff listing.

Unreachable or invalid sources are explicitly marked unavailable and their private rows are withheld. No failure is treated as successful deletion. This is a live metadata view; the hub does not duplicate private source execution history. Synced processes cannot be paused, triggered or removed using hub-only controls: open the source controls instead. Source tombstones retain removed process records where the source supports them.

## Standard for a future app

1. Register the project with Roles and preserve its native ownership and execution approvals.
2. Apply `migrations/sources/001-registry.sql` to its own database. In its existing authorized workflow transaction call `registerSourceWorkflow` from `lib/sync/register.mjs`, with a stable source ID, a strictly increasing revision, ordered human/automated steps, and `control: 'source'`. Call it for create, edit, pause/resume and removal; removal uses `status: 'removed'` rather than deleting history. Private workflows require verified owner wallet/email identities; project workflows must contain only shared process metadata.
3. Alternatively expose `/api/workflow-catalogue` using the domain-separated request/response contract in `shared/workflow-feed.mjs`. Authenticate the hub service key and filter owner metadata in the source before signing the response. Read requests cannot approve or execute anything. Preserve your source app's authorization.
4. Provision a source-specific database reader that can execute only `workflow_sync.catalogue(text[])`, with no underlying table access; or enroll its signed-feed public key. Configure protected `WORKFLOW_SOURCE_DATABASES` or public `WORKFLOW_SOURCE_FEED_PUBLIC_KEYS` on Workflow. A new approved source requires this one-time operator enrollment, not a hub release. Source identifiers are restricted to Bittrees project slugs and feed URLs to the matching HTTPS Bittrees origin.
5. Test additions, edits, pause/removal, revoked ownership, other-wallet denial, stale source detection and zero execution/permission side effects before activation.

Do not publish task prompts, files, credentials, personal content or run payloads as definitions. The registry helper is a server-side building block, never a public unguarded endpoint. Local AI uses opaque IDs because its existing privacy contract keeps even template names on-device.
