-- Additive local-AI preparation only: no devices, grants, jobs or schedules are created.
CREATE TABLE IF NOT EXISTS workflow_devices(id uuid PRIMARY KEY,owner text NOT NULL,principal text NOT NULL,tenant text NOT NULL,workspace text NOT NULL,workflow_id text NOT NULL REFERENCES workflow_definitions(id),label text NOT NULL,expires_at timestamptz,revoked_at timestamptz,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS workflow_device_jobs(id uuid PRIMARY KEY,run_id uuid NOT NULL REFERENCES workflow_runs(id),connection_id uuid NOT NULL REFERENCES workflow_devices(id),step_index integer NOT NULL,state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','completed')),lease_id uuid,lease_until timestamptz,claim_operation uuid,attempts integer NOT NULL DEFAULT 0,evidence jsonb,evidence_hash text,completed_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(run_id,step_index));
CREATE TABLE IF NOT EXISTS workflow_device_proofs(id uuid PRIMARY KEY,expires_at timestamptz NOT NULL);

-- Preserve original authentication time across shared-session handoffs.
ALTER TABLE workflow_sessions ADD COLUMN IF NOT EXISTS authenticated_at timestamptz;
