-- Apply only to the isolated CRM staging database. No application startup import.
CREATE SCHEMA IF NOT EXISTS crm_note_staging;
CREATE TABLE crm_note_staging.approval_outbox (
  review_id text PRIMARY KEY CHECK (review_id ~ '^[0-9a-f]{64}$'),
  owner_id uuid NOT NULL,
  dataset_id uuid NOT NULL,
  operation_id uuid NOT NULL UNIQUE,
  run_id uuid NOT NULL UNIQUE,
  task_id uuid NOT NULL,
  task_revision integer NOT NULL CHECK (task_revision > 0),
  workflow_id text NOT NULL,
  workflow_revision integer NOT NULL CHECK (workflow_revision > 0),
  principal text NOT NULL,
  expires_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'prepared' CHECK (state IN ('prepared','pending','forwarding','delivered')),
  delivered_at timestamptz
);

CREATE FUNCTION crm_note_staging.record_committed_approval() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF NEW.review->'completeTask' = 'false'::jsonb
      AND (CASE WHEN jsonb_typeof(NEW.review->'tasks') = 'array'
        THEN jsonb_array_length(NEW.review->'tasks') = 1 ELSE false END) THEN
    UPDATE crm_note_staging.approval_outbox
    SET state='pending', expires_at=least(expires_at,NEW.expires_at)
    WHERE state='prepared' AND review_id=NEW.review_id AND owner_id=NEW.owner_id
      AND dataset_id=NEW.dataset_id AND expires_at>clock_timestamp() AND NEW.revoked_at IS NULL
      AND NEW.expires_at>clock_timestamp()
      AND task_id::text=NEW.review->'tasks'->0->>'id'
      AND to_jsonb(task_revision)=NEW.review->'tasks'->0->'version'
      AND workflow_id=NEW.review->>'workflow'
      AND to_jsonb(workflow_revision)=NEW.review->'workflowRevision'
      AND principal=NEW.review->>'device';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER staged_crm_note_approval_outbox AFTER INSERT ON public.crm_workflow_task_consents
FOR EACH ROW EXECUTE FUNCTION crm_note_staging.record_committed_approval();
