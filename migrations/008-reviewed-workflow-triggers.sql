-- Explicit reviewed migration only. No configuration, grant, schedule or job is seeded.
CREATE TABLE IF NOT EXISTS workflow_trigger_schedules(
 id uuid PRIMARY KEY,owner text NOT NULL,workflow_id text NOT NULL REFERENCES workflow_definitions(id),
 binding jsonb NOT NULL,fingerprint text NOT NULL,state text NOT NULL DEFAULT 'active'
 CHECK(state IN('active','paused','revoked','denied','expired')),
 next_due_at timestamptz NOT NULL,pending jsonb,attempts int NOT NULL DEFAULT 0,
 last_error text,last_receipt jsonb,updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(owner,workflow_id)
);
CREATE TABLE IF NOT EXISTS workflow_trigger_occurrences(
 occurrence_id uuid PRIMARY KEY,schedule_id uuid NOT NULL REFERENCES workflow_trigger_schedules(id),
 operation_id uuid NOT NULL UNIQUE,scheduled_for timestamptz NOT NULL,
 run_id uuid NOT NULL UNIQUE REFERENCES workflow_runs(id),enqueue_attempts int NOT NULL CHECK(enqueue_attempts>0),created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS workflow_trigger_graphs(
 id uuid PRIMARY KEY,owner text NOT NULL,root_run_id uuid NOT NULL UNIQUE REFERENCES workflow_runs(id),
 graph_digest text NOT NULL,fingerprint text NOT NULL,document jsonb NOT NULL,
 state text NOT NULL DEFAULT 'active' CHECK(state IN('active','paused','revoked')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS workflow_trigger_lineage(
 run_id uuid PRIMARY KEY REFERENCES workflow_runs(id),graph_id uuid NOT NULL REFERENCES workflow_trigger_graphs(id),
 node_key text NOT NULL,source jsonb NOT NULL,parent_run_id uuid REFERENCES workflow_runs(id),
 operation_id uuid NOT NULL,last_checked_at timestamptz,UNIQUE(graph_id,node_key)
);
CREATE TABLE IF NOT EXISTS workflow_trigger_edges(
 tenant text NOT NULL,workspace text NOT NULL,dispatch_key text NOT NULL,
 graph_id uuid NOT NULL REFERENCES workflow_trigger_graphs(id),parent_run_id uuid NOT NULL REFERENCES workflow_runs(id),
 child_run_id uuid NOT NULL UNIQUE REFERENCES workflow_runs(id),operation_id uuid NOT NULL,
 parent_operation_id uuid NOT NULL,target jsonb NOT NULL,
 PRIMARY KEY(tenant,workspace,dispatch_key)
);
CREATE TABLE IF NOT EXISTS workflow_trigger_holds(
 graph_id uuid NOT NULL REFERENCES workflow_trigger_graphs(id),run_id uuid NOT NULL REFERENCES workflow_runs(id),
 reason text NOT NULL,at timestamptz NOT NULL DEFAULT clock_timestamp(),resolved_at timestamptz,PRIMARY KEY(graph_id,run_id)
);
CREATE TABLE IF NOT EXISTS workflow_trigger_escalations(
 run_id uuid PRIMARY KEY REFERENCES workflow_runs(id),operation_id uuid NOT NULL,
 reason text NOT NULL CHECK(reason='deadline-exceeded'),at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS workflow_trigger_attempts(
 id uuid PRIMARY KEY,schedule_id uuid NOT NULL REFERENCES workflow_trigger_schedules(id),
 operation_id uuid NOT NULL,attempt int NOT NULL CHECK(attempt>0),outcome text NOT NULL,
 at timestamptz NOT NULL DEFAULT clock_timestamp(),UNIQUE(operation_id,attempt,outcome)
);

-- A later independently signed rejection can only restrict its reviewed
-- lineage. No new run, job, grant or source status mutation is authorized.
CREATE OR REPLACE FUNCTION workflow_hold_rejected_lineage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.summary->>'decision'='rejected' THEN
  UPDATE workflow_trigger_graphs SET state='paused' WHERE id IN(
   SELECT graph_id FROM workflow_trigger_lineage WHERE run_id=NEW.run_id);
  UPDATE workflow_runs r SET document=r.document||'{"status":"paused","phase4Hold":"rejected-predecessor"}'::jsonb,
   revision=r.revision+1,updated_at=clock_timestamp()
   FROM workflow_trigger_lineage l WHERE l.run_id=r.id AND l.graph_id IN(
    SELECT graph_id FROM workflow_trigger_lineage WHERE run_id=NEW.run_id)
   AND r.document->>'status' IN('running','paused');
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS workflow_trigger_rejection_hold ON workflow_work_validations;
CREATE TRIGGER workflow_trigger_rejection_hold AFTER INSERT ON workflow_work_validations
 FOR EACH ROW EXECUTE FUNCTION workflow_hold_rejected_lineage();
