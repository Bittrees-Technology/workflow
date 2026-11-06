CREATE TABLE IF NOT EXISTS workflow_definitions (id text PRIMARY KEY, document jsonb NOT NULL, revision integer NOT NULL DEFAULT 1, status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','removed')), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS workflow_runs (id uuid PRIMARY KEY, workflow_id text NOT NULL REFERENCES workflow_definitions(id), actor text NOT NULL, operation_id uuid NOT NULL, document jsonb NOT NULL, revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(actor,operation_id));
CREATE INDEX IF NOT EXISTS workflow_runs_workflow ON workflow_runs(workflow_id,created_at DESC);
CREATE TABLE IF NOT EXISTS workflow_events (id uuid PRIMARY KEY, actor text NOT NULL, action text NOT NULL, workflow_id text NOT NULL, run_id uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS workflow_sessions (hash text PRIMARY KEY, identity text NOT NULL, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS workflow_nonces (hash text PRIMARY KEY, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS workflow_rate_limits (key text PRIMARY KEY, count integer NOT NULL, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS workflow_email_challenges (hash text PRIMARY KEY, identity text NOT NULL, code_hash text NOT NULL, attempts integer NOT NULL DEFAULT 0, expires_at timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS workflow_email_identity ON workflow_email_challenges(identity);

CREATE TABLE IF NOT EXISTS workflow_devices(id uuid PRIMARY KEY,owner text NOT NULL,principal text NOT NULL,tenant text NOT NULL,workspace text NOT NULL,workflow_id text NOT NULL REFERENCES workflow_definitions(id),label text NOT NULL,expires_at timestamptz,revoked_at timestamptz,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS workflow_device_jobs(id uuid PRIMARY KEY,run_id uuid NOT NULL REFERENCES workflow_runs(id),connection_id uuid NOT NULL REFERENCES workflow_devices(id),step_index integer NOT NULL,state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','completed')),lease_id uuid,lease_until timestamptz,claim_operation uuid,attempts integer NOT NULL DEFAULT 0,evidence jsonb,evidence_hash text,completed_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(run_id,step_index));
CREATE TABLE IF NOT EXISTS workflow_device_proofs(id uuid PRIMARY KEY,expires_at timestamptz NOT NULL);

-- Preserve original authentication time across shared-session handoffs.
ALTER TABLE workflow_sessions ADD COLUMN IF NOT EXISTS authenticated_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS workflow_runs_crm_assignment ON workflow_runs ((document->>'crmAssignmentId')) WHERE document ? 'crmAssignmentId';
