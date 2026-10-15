// Each write locks and checks the current Roles policy in the same statement.
// $1 actor, $2 action, $3 resource; all further parameters start at $4.
export const authorityCte=`authority AS (
 SELECT h.digest FROM roles_authority_head h JOIN roles_authority_policies p ON p.digest=h.digest
 WHERE h.singleton=true AND (p.document->>'expiresAt')::timestamptz>now()
 AND EXISTS(SELECT 1 FROM jsonb_array_elements(p.document->'scopes') s WHERE s->>'id'='workflow' AND s->>'mode'='roles-authoritative')
 AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(p.document->'suspensions') s WHERE s->>'scope'='workflow' AND s->>'principal'=$1)
 AND EXISTS(SELECT 1 FROM jsonb_array_elements(p.document->'grants') g JOIN LATERAL jsonb_array_elements(p.document->'roles') r ON r->>'id'=g->>'role'
 WHERE g->>'principal'=$1 AND (g->>'expiresAt')::timestamptz>now() AND r->>'scope'='workflow'
 AND (r->>'authentication'='verified-identity' OR $1 ~ '^0x[a-f0-9]{40}$')
 AND (((r->'actions') ? $2 AND (g->'resources') ? $3) OR ((r->'actions') ? 'workflow.manage' AND (g->'resources') ? 'registry')))
 FOR SHARE OF h
)`;
export async function currentPolicy(sql){const [r]=await sql`SELECT p.document FROM roles_authority_head h LEFT JOIN roles_authority_policies p ON p.digest=h.digest WHERE h.singleton=true`;return r?.document||null;}
export async function definitions(sql){const rows=await sql`SELECT id,document,status,revision,updated_at FROM workflow_definitions WHERE status<>'removed' ORDER BY document->>'name'`;return rows.map(r=>({...r.document,id:r.id,status:r.status,revision:r.revision,updatedAt:r.updated_at}));}
