-- Default-off Workflows-origin note reviews, provisioned only from trusted staging custody.
CREATE TABLE IF NOT EXISTS workflow_crm_note_reviews (
  run_id uuid PRIMARY KEY REFERENCES workflow_runs(id),
  run_revision integer NOT NULL CHECK (run_revision > 0),
  workflow_id text NOT NULL REFERENCES workflow_definitions(id),
  workflow_revision integer NOT NULL CHECK (workflow_revision > 0),
  task_id uuid NOT NULL,
  task_revision integer NOT NULL CHECK (task_revision > 0),
  project_id uuid NOT NULL,
  connection_id uuid NOT NULL REFERENCES workflow_devices(id),
  principal text NOT NULL,
  tenant text NOT NULL,
  workspace uuid NOT NULL,
  credential_id text NOT NULL CHECK (credential_id ~ '^[0-9a-f]{64}$'),
  runtime_digest text NOT NULL CHECK (runtime_digest ~ '^[0-9a-f]{64}$'),
  runtime_lease_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  queued_at timestamptz,
  UNIQUE (tenant, workspace, task_id, task_revision, workflow_id, workflow_revision)
);
