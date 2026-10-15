CREATE TABLE IF NOT EXISTS workflow_definitions (id text PRIMARY KEY, document jsonb NOT NULL, revision integer NOT NULL DEFAULT 1, status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','removed')), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS workflow_runs (id uuid PRIMARY KEY, workflow_id text NOT NULL REFERENCES workflow_definitions(id), actor text NOT NULL, operation_id uuid NOT NULL, document jsonb NOT NULL, revision integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(actor,operation_id));
CREATE INDEX IF NOT EXISTS workflow_runs_workflow ON workflow_runs(workflow_id,created_at DESC);
CREATE TABLE IF NOT EXISTS workflow_events (id uuid PRIMARY KEY, actor text NOT NULL, action text NOT NULL, workflow_id text NOT NULL, run_id uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS workflow_sessions (hash text PRIMARY KEY, identity text NOT NULL, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS workflow_nonces (hash text PRIMARY KEY, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS workflow_rate_limits (key text PRIMARY KEY, count integer NOT NULL, expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS workflow_email_challenges (hash text PRIMARY KEY, identity text NOT NULL, code_hash text NOT NULL, attempts integer NOT NULL DEFAULT 0, expires_at timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS workflow_email_identity ON workflow_email_challenges(identity);
