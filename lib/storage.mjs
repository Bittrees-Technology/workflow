// Each write locks and checks the current Roles policy and verified identity links
// in one statement. $1 authenticated identity, $2 action, $3 workflow/project.
export const authorityCte=`identity_context AS (
 SELECT ARRAY[$1]::text[] || COALESCE((SELECT array_agg(identity) FROM roles_identity_links WHERE profile_id=(SELECT profile_id FROM roles_identity_links WHERE identity=$1)),ARRAY[]::text[]) || COALESCE((SELECT ARRAY['person:'||profile_id::text] FROM roles_identity_links WHERE identity=$1),ARRAY[]::text[]) AS subjects
), authority AS (
 SELECT h.digest,LEAST((p.document->>'expiresAt')::timestamptz,g.expires_at) AS expires_at
 FROM roles_authority_head h JOIN roles_workflow_policy() p ON p.digest=h.digest CROSS JOIN identity_context c
 JOIN LATERAL (
 SELECT max((g->>'expiresAt')::timestamptz) AS expires_at
 FROM jsonb_array_elements(p.document->'grants') g JOIN LATERAL jsonb_array_elements(p.document->'roles') r ON r->>'id'=g->>'role'
 WHERE r->>'scope'='workflow'
 AND (p.document->>'workflowMembershipMode' IS DISTINCT FROM 'explicit-grants' OR COALESCE(g->>'id','') NOT LIKE 'council.%')
 AND ((r->>'authentication'='verified-identity' AND g->>'principal'=ANY(c.subjects)) OR (r->>'authentication'='wallet' AND g->>'principal'=$1 AND $1 ~ '^0x[a-f0-9]{40}$'))
 AND (((r->'actions') ? $2 AND (g->'resources') ? $3)
 OR ((r->'actions') ? 'workflow.manage' AND (g->'resources') ? 'registry')
 OR ($2 IN ('workflow.manage','workflow.execute') AND (r->'actions') ? 'workflow.project.manage' AND (g->'resources') ? COALESCE(CASE WHEN $3 LIKE 'project:%' THEN $3 END,(SELECT 'project:'||(document->>'site') FROM workflow_definitions WHERE id=$3))))
 ) g ON g.expires_at>now()
 WHERE h.singleton=true AND (p.document->>'expiresAt')::timestamptz>now()
 AND EXISTS(SELECT 1 FROM jsonb_array_elements(p.document->'scopes') s WHERE s->>'id'='workflow' AND s->>'mode'='roles-authoritative')
 AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p.document->'suspensions') s WHERE s->>'scope'='workflow' AND s->>'principal'=ANY(c.subjects))
 FOR SHARE OF h
)`;
export async function currentPolicy(sql){const [r]=await sql`SELECT p.document FROM roles_authority_head h LEFT JOIN roles_authority_policies p ON p.digest=h.digest WHERE h.singleton=true`;return r?.document||null;}
export async function definitions(sql,includeRemoved=false){const rows=await sql`SELECT id,document,status,revision,updated_at FROM workflow_definitions WHERE (${includeRemoved} OR status<>'removed') ORDER BY document->>'name'`;return rows.map(r=>({...r.document,id:r.id,status:r.status,revision:r.revision,updatedAt:r.updated_at}));}
