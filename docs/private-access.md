# Private visibility contract v2

The pure access module is shared verbatim by Workflow (`lib/access.mjs`) and Roles (`lib/workflow-access.mjs`). Both consume the current controller-approved policy and only the authenticated identity’s verified Roles links. Source observations and invitations cannot authorize visibility. Workflow labels are matched only after an exact project-role read permission has been granted by Roles.

Partner viewing is separate from administrative power. Project administration never expands to another site, even where the same role label appears in both. Project role views return definitions, not a membership roster or other people’s grants. History is filtered by permitted workflow IDs before pagination. The Roles general directory-viewer invitation grants no access to otherwise hidden workflow records.

Email delivery uses the existing server-only Resend connection. Tests intercept all outbound delivery and verify code hashing, browser binding, attempt exhaustion, replay rejection and scoped session results. No real authentication email is sent during release verification.

The initial shared policy is inactive. The prepared policy adds role definitions and the already-requested raging.eth grant only; no Bittrees partner or project-administrator assignment is invented. Current participants need explicit approved assignments before their workflows become visible.
