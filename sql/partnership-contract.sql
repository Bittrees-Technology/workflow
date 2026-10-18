CREATE TABLE IF NOT EXISTS roles_bgov_balances(principal text PRIMARY KEY,balance numeric(78,0) NOT NULL CHECK(balance>=0),block_number bigint NOT NULL,block_hash text NOT NULL,checked_at timestamptz NOT NULL,valid_until timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS roles_partnership_councils(configuration_id uuid PRIMARY KEY, configuration jsonb NOT NULL, revision integer NOT NULL DEFAULT 0, document jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS roles_partnership_proposals(id uuid PRIMARY KEY, configuration_id uuid NOT NULL REFERENCES roles_partnership_councils(configuration_id), policy_digest text NOT NULL, council_revision integer NOT NULL, document jsonb NOT NULL, status text NOT NULL DEFAULT 'pending', revision integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS roles_partnership_votes(proposal_id uuid NOT NULL REFERENCES roles_partnership_proposals(id), voter text NOT NULL, decision text NOT NULL CHECK(decision IN ('approve','reject')), envelope jsonb NOT NULL, signature text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(proposal_id,voter));
CREATE TABLE IF NOT EXISTS roles_partnership_challenges(hash text PRIMARY KEY, session_hash text NOT NULL, voter text NOT NULL, proposal_id uuid NOT NULL REFERENCES roles_partnership_proposals(id), envelope jsonb NOT NULL, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS roles_partnership_events(id uuid PRIMARY KEY, configuration_id uuid NOT NULL, actor text NOT NULL, action text NOT NULL, proposal_id uuid, revision integer NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS roles_partnership_proposal_configuration ON roles_partnership_proposals(configuration_id,created_at DESC);
-- The approved root policy stays immutable. This projection adds only council-
-- approved workflow grants. Locks serialize consumer writes with revocation.
CREATE OR REPLACE FUNCTION roles_workflow_policy() RETURNS TABLE(digest text,document jsonb) LANGUAGE plpgsql VOLATILE AS $$
DECLARE root_policy jsonb; root_digest text; council_configuration jsonb; ledger jsonb; members jsonb; generated jsonb; tier_generated jsonb;
BEGIN
 SELECT p.document,h.digest INTO root_policy,root_digest FROM roles_authority_head h JOIN roles_authority_policies p ON p.digest=h.digest WHERE h.singleton=true FOR SHARE OF h;
 IF root_policy IS NULL THEN RETURN; END IF;
 PERFORM b.principal FROM roles_bgov_balances b FOR SHARE OF b;
 SELECT jsonb_set(root_policy,'{bgov}',COALESCE(jsonb_object_agg(b.principal,jsonb_build_object('balance',b.balance::text,'validUntil',b.valid_until)),'{}'::jsonb)) INTO root_policy FROM roles_bgov_balances b WHERE b.valid_until>now();
 SELECT jsonb_set(root_policy,'{grants}',COALESCE(jsonb_agg(g),'[]'::jsonb)) INTO root_policy FROM jsonb_array_elements(root_policy->'grants') g WHERE g->>'role' NOT IN ('bittrees.partner','bittrees.junior-partner','bittrees.associate') OR EXISTS(SELECT 1 FROM roles_bgov_balances b WHERE b.principal=g->>'principal' AND b.valid_until>now() AND b.balance>=CASE g->>'role' WHEN 'bittrees.partner' THEN 420 WHEN 'bittrees.junior-partner' THEN 210 ELSE 69 END);
 -- Safe-approved isolation: preserve explicit grants and council history,
 -- but do not derive workflow permissions from organization membership.
 IF root_policy->>'workflowMembershipMode'='explicit-grants' THEN
  SELECT jsonb_set(root_policy,'{grants}',COALESCE(jsonb_agg(g),'[]'::jsonb)) INTO root_policy FROM jsonb_array_elements(root_policy->'grants') g WHERE coalesce(g->>'id','') NOT LIKE 'council.%';
  RETURN QUERY SELECT root_digest,root_policy; RETURN;
 END IF;
 council_configuration:=root_policy->'partnership';
 IF council_configuration IS NULL OR (root_policy->>'expiresAt')::timestamptz<=now() THEN RETURN QUERY SELECT root_digest,root_policy; RETURN; END IF;
 IF council_configuration->>'version'<>'1' OR council_configuration->>'rule'<>'strict-majority' OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(root_policy->'scopes') s WHERE s->>'id'='partnership' AND s->>'mode'='roles-authoritative') OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(root_policy->'scopes') s WHERE s->>'id'='workflow' AND s->>'mode'='roles-authoritative') THEN RETURN QUERY SELECT root_digest,root_policy; RETURN; END IF;
 SELECT c.document INTO ledger FROM roles_partnership_councils c WHERE c.configuration_id=(council_configuration->>'id')::uuid AND c.configuration=council_configuration FOR SHARE OF c;
 IF EXISTS(SELECT 1 FROM roles_partnership_councils c WHERE c.configuration_id=(council_configuration->>'id')::uuid) AND ledger IS NULL THEN RETURN QUERY SELECT root_digest,root_policy; RETURN; END IF;
 IF ledger IS NULL THEN SELECT COALESCE(jsonb_agg(jsonb_build_object('principal',value,'role','bittrees.partner','project',NULL,'status','active','expiresAt',NULL)),'[]'::jsonb) INTO members FROM jsonb_array_elements_text(council_configuration->'initialPartners'); ELSE members:=ledger->'members'; END IF;
 SELECT COALESCE(jsonb_agg(jsonb_build_object('id','council.'||(council_configuration->>'id')||'.'||md5((m->>'principal')||':'||(m->>'role')||':'||COALESCE(m->>'project','')),'principal',m->>'principal','role',m->>'role','resources',CASE WHEN m->>'role'='bittrees.partner' THEN '["ecosystem"]'::jsonb ELSE jsonb_build_array('project:'||(m->>'project')) END,'expiresAt',CASE WHEN m->>'expiresAt' IS NULL THEN root_policy->'expiresAt' ELSE to_jsonb(LEAST((m->>'expiresAt')::timestamptz,(root_policy->>'expiresAt')::timestamptz)) END)),'[]'::jsonb) INTO generated
 FROM jsonb_array_elements(members) m JOIN LATERAL jsonb_array_elements(root_policy->'roles') r ON r->>'id'=m->>'role'
 WHERE m->>'status'='active' AND m->>'principal' ~ '^0x[a-f0-9]{40}$' AND (m->>'expiresAt' IS NULL OR (m->>'expiresAt')::timestamptz>now()) AND (m->>'role'<>'bittrees.partner' OR EXISTS(SELECT 1 FROM roles_bgov_balances b WHERE b.principal=m->>'principal' AND b.balance>=420 AND b.valid_until>now())) AND r->>'scope'='workflow' AND r->>'authentication'='verified-identity' AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(root_policy->'suspensions') s WHERE s->>'principal'=m->>'principal' AND s->>'scope' IN ('partnership','workflow'))
 AND ((m->>'role'='bittrees.partner' AND r->'actions' @> '["workflow.ecosystem.read","workflow.roles.read"]'::jsonb AND r->'actions' <@ '["workflow.ecosystem.read","workflow.roles.read"]'::jsonb) OR (m->>'role'='workflow.project.'||(m->>'project')||'.administrator' AND council_configuration->'projects' ? (m->>'project') AND r->'actions' @> '["workflow.project.read","workflow.project.manage","workflow.roles.read"]'::jsonb AND r->'actions' <@ '["workflow.project.read","workflow.project.manage","workflow.roles.read"]'::jsonb));
 -- Lower tiers can view only existing controller-approved role workflows.
 -- This optional bridge never grants execution, project administration or history.
 SELECT COALESCE(jsonb_agg(jsonb_build_object('id','council.viewer.'||md5((m->>'principal')||':'||(r->>'id')),'principal',m->>'principal','role','workflow.tier.'||substring(m->>'role' from 10)||'.viewer','resources',jsonb_build_array('project:'||split_part(r->>'id','.',3)||':role:'||CASE WHEN r->>'id' LIKE '%.junior-partner' THEN 'junior%20partner' ELSE 'associate' END),'expiresAt',LEAST((root_policy->>'expiresAt')::timestamptz,COALESCE((m->>'expiresAt')::timestamptz,(root_policy->>'expiresAt')::timestamptz),b.valid_until))),'[]'::jsonb) INTO tier_generated
 FROM jsonb_array_elements(members) m JOIN roles_bgov_balances b ON b.principal=m->>'principal'
 CROSS JOIN LATERAL jsonb_array_elements(root_policy->'roles') r
 WHERE m->>'status'='active' AND m->>'role' IN ('bittrees.junior-partner','bittrees.associate') AND m->>'principal' ~ '^0x[a-f0-9]{40}$'
 AND (m->>'expiresAt' IS NULL OR (m->>'expiresAt')::timestamptz>now()) AND b.valid_until>now() AND b.balance>=CASE m->>'role' WHEN 'bittrees.junior-partner' THEN 210 ELSE 69 END
 AND r->>'id' ~ '^workflow\.role\.[a-z0-9-]+\.(associate|junior-partner)$' AND (m->>'role'='bittrees.junior-partner' OR r->>'id' LIKE '%.associate')
 AND r->>'scope'='workflow' AND r->>'authentication'='verified-identity' AND r->'actions'='["workflow.role.read"]'::jsonb
 AND EXISTS(SELECT 1 FROM jsonb_array_elements(root_policy->'roles') bridge WHERE bridge->>'id'='workflow.tier.'||substring(m->>'role' from 10)||'.viewer' AND bridge->>'scope'='workflow' AND bridge->>'authentication'='verified-identity' AND bridge->'actions'='["workflow.role.read"]'::jsonb)
 AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(root_policy->'suspensions') x WHERE x->>'principal'=m->>'principal' AND x->>'scope' IN ('partnership','workflow'));
 RETURN QUERY SELECT root_digest,jsonb_set(root_policy,'{grants}',COALESCE(root_policy->'grants','[]'::jsonb)||generated||tier_generated);
END $$;
