-- Apply in each source database, as its existing schema owner. The hub only
-- receives EXECUTE on catalogue(text[]); it receives no underlying table access.
CREATE SCHEMA IF NOT EXISTS workflow_sync;
CREATE TABLE IF NOT EXISTS workflow_sync.definitions (
 id text PRIMARY KEY,
 document jsonb NOT NULL,
 status text NOT NULL CHECK(status IN ('active','paused','removed')),
 revision bigint NOT NULL CHECK(revision>0),
 visibility text NOT NULL CHECK(visibility IN ('project','owner')),
 owners text[] NOT NULL DEFAULT ARRAY[]::text[],
 updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK((visibility='owner' AND cardinality(owners)>0) OR (visibility='project' AND cardinality(owners)=0))
);
CREATE OR REPLACE VIEW workflow_sync.metadata AS
 SELECT id source_id,document,status,revision,updated_at,visibility,owners,NULL::timestamptz last_seen_at FROM workflow_sync.definitions;
CREATE OR REPLACE FUNCTION workflow_sync.catalogue(subjects text[])
 RETURNS TABLE(document jsonb) LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,workflow_sync AS $$
 SELECT jsonb_build_object('sourceId',source_id,'definition',document,
 'status',status,'revision',revision,'updatedAt',updated_at,'visibility',visibility,
 'owners',owners,'lastSeenAt',last_seen_at)
 FROM workflow_sync.metadata
 WHERE visibility='project' OR (visibility='owner' AND owners && subjects)
 ORDER BY source_id
$$;
REVOKE ALL ON SCHEMA workflow_sync FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA workflow_sync FROM PUBLIC;
REVOKE ALL ON FUNCTION workflow_sync.catalogue(text[]) FROM PUBLIC;
