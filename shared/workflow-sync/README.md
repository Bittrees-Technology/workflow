# Shared workflow registration

Canonical server-side SDK: `Bittrees-Technology/workflow/shared/workflow-sync`. Copy this entire directory into a participating app and provide Zod4 (or install this directory as a local dependency). The SDK does not import hub authority, source execution or browser authentication code.

Apply `migrations/sources/001-registry.sql` in the source database. After the app's existing server authorization and ownership checks, call `registerSourceWorkflow(sql, record)` within the same transaction as the native workflow change. The SQL adapter's `query(text, params)` returns an array of result rows; Neon already matches this interface, while a pg client uses `async (q,p)=>(await client.query(q,p)).rows`.

A record contains `sourceId`, `definition` (name, description, site, kind, responsible roles, `control:'source'`, ordered human/automated steps), source revision/status, visibility and verified owner identities. `project` visibility permits only shared process metadata and requires an empty owners list; `owner` visibility requires verified wallet/email owners. Preserve the source app's native authorization. Never copy private prompts, credentials, records or run payloads into a shared definition.

Use a stable source ID and strictly increasing revision. Register creation, edits, pause/resume and removal; removal publishes a `removed` tombstone. Enroll the app's read-only catalogue connection once in Workflow. Subsequent additions need no hub release or directory update. For other storage engines use `feed.mjs` with the signed request/response contract, a fixed source endpoint and owner filtering before signing. Hub authentication does not grant source execution.

See `docs/source-workflow-sync.md` for reader permissions, source enrollment and validation. The hub applies current Roles/BGOV visibility after the source's ownership check.
