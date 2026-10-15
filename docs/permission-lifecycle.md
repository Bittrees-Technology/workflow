# Roles lifecycle integration

Deploy the Roles operational health response before this Workflow release. The fixed health adapter now fails its run if Roles is reachable but operational health is missing or degraded. Successful health receipts still do not confer source execution authority.

The catalog adds human-reviewed AI own-access and TLD policy-renewal processes. Both remain source-controlled; no adapter executes their steps. Run `node --env-file=/path/to/production.env scripts/register-lifecycle-workflows.mjs` to add only these two definitions with INSERT ... ON CONFLICT DO NOTHING, preserving existing records. No workflow is started or enabled by registration.

Roles reads workflow_definitions directly, so human/automated coverage, policy permissions and project links use the same database records. ROLES_REPO=/path/to/roles npm test checks the shared permission contract. Source-owned manual and scheduled workflows keep their existing permissions, consent and delivery controls.
