-- Explicit, reviewed migration only. No runtime auto-migration or execution enablement.
CREATE UNIQUE INDEX IF NOT EXISTS workflow_runs_work_revision
 ON workflow_runs (((document->>'workId')::uuid),((document->>'definitionRevision')::int))
 WHERE document ? 'workId';
CREATE TABLE IF NOT EXISTS workflow_work_events(
 event_id uuid PRIMARY KEY,event_digest text NOT NULL CHECK(event_digest ~ '^[a-f0-9]{64}$'),
 work_id uuid NOT NULL,response jsonb NOT NULL,received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS workflow_work_bindings(
 work_id uuid NOT NULL,workflow_revision int NOT NULL CHECK(workflow_revision>0),run_id uuid NOT NULL UNIQUE REFERENCES workflow_runs(id),
 work_digest text NOT NULL CHECK(work_digest ~ '^[a-f0-9]{64}$'),PRIMARY KEY(work_id,workflow_revision)
);
CREATE TABLE IF NOT EXISTS workflow_work_completion_outbox(
 run_id uuid PRIMARY KEY REFERENCES workflow_runs(id),tuple jsonb NOT NULL,receipt jsonb NOT NULL,
 envelope jsonb,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),signed_at timestamptz
);
CREATE TABLE IF NOT EXISTS workflow_work_validations(
 run_id uuid NOT NULL REFERENCES workflow_runs(id),validator_id text NOT NULL,validator_revision int NOT NULL,
 decision_digest text NOT NULL,summary jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(run_id,validator_id,validator_revision)
);
CREATE OR REPLACE FUNCTION workflow_receive_work_event(e jsonb,event_digest text,work_digest text,role_resources jsonb,expected_definition jsonb,new_run uuid)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE w jsonb:=e->'payload'->'workItem'; wf workflow_definitions%ROWTYPE; old workflow_work_events%ROWTYPE;
 bound workflow_work_bindings%ROWTYPE; policy jsonb; response jsonb; run_doc jsonb; should_start boolean;
BEGIN
 -- One lock order for duplicate event IDs and for all events naming the same work.
 PERFORM pg_advisory_xact_lock(hashtextextended(e->>'eventId',0));
 SELECT * INTO old FROM workflow_work_events WHERE event_id=(e->>'eventId')::uuid;
 IF FOUND THEN
  IF old.event_digest<>event_digest THEN RAISE EXCEPTION 'Work event ID conflict' USING ERRCODE='23505'; END IF;
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended(w->>'workId',1));
 SELECT * INTO wf FROM workflow_definitions WHERE id=w->'requiredRole'->>'workflowId' FOR SHARE;
 IF NOT FOUND OR wf.status<>'active' OR wf.revision<>(w->'requiredRole'->>'workflowRevision')::int THEN
  RAISE EXCEPTION 'Workflow revision unavailable' USING ERRCODE='23514'; END IF;
 SELECT p.document INTO policy FROM roles_workflow_policy() p;
 IF policy IS NULL OR policy->>'expiresAt' IS NULL OR (policy->>'expiresAt')::timestamptz<=clock_timestamp()
 OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(policy->'scopes') s WHERE s->>'id'='workflow' AND s->>'mode'='roles-authoritative')
 OR wf.document<>expected_definition OR NOT (role_resources ? (w->'requiredRole'->>'resource'))
 OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(policy->'roles') r JOIN LATERAL jsonb_array_elements(policy->'grants') g ON g->>'role'=r->>'id'
    WHERE r->>'scope'='workflow' AND r->'actions' ? 'workflow.role.read' AND g->'resources' ? (w->'requiredRole'->>'resource'))
 THEN RAISE EXCEPTION 'Role resource unavailable' USING ERRCODE='23514'; END IF;
 IF to_timestamp((e->>'issuedAt')::double precision/1000)>clock_timestamp()
 OR to_timestamp((e->>'issuedAt')::double precision/1000)<clock_timestamp()-interval '15 minutes'
 OR to_timestamp((e->>'expiresAt')::double precision/1000)<=clock_timestamp()
 OR (w->>'expiresAt' IS NOT NULL AND (w->>'expiresAt')::timestamptz<=clock_timestamp()) THEN
  RAISE EXCEPTION 'Work approval expired' USING ERRCODE='23514'; END IF;
 IF old.event_id IS NOT NULL THEN RETURN old.response; END IF;
 should_start:=e->>'eventType'='work.assigned' OR e->'payload'->'autoStart'='true'::jsonb;
 IF should_start THEN
  SELECT * INTO bound FROM workflow_work_bindings WHERE work_id=(w->>'workId')::uuid AND workflow_revision=wf.revision;
  IF FOUND THEN
   IF bound.work_digest<>work_digest THEN RAISE EXCEPTION 'Work revision conflict' USING ERRCODE='23505'; END IF;
   new_run:=bound.run_id;
  ELSE
   -- This is a source approval record, not device authority or a new queue.
   run_doc:=jsonb_build_object('status','paused','name',wf.document->>'name','kind',wf.document->>'kind','definitionRevision',wf.revision,
    'workId',w->'workId','workRevision',w->'revision','acceptanceCriteria',w->'acceptanceCriteria','riskClass',w->'riskClass',
    'dependsOn',w->'dependsOn','parentWorkId',w->'parentWorkId','requiredRole',w->'requiredRole','sourceRef',w->'sourceRef','evidence',w->'evidence','reviewMode',w->'reviewMode',
    'workExpiresAt',w->'expiresAt','workProjectId',w->'projectId','workOwnerId',w->'ownerId','sourceEventId',e->'eventId',
    'steps',(SELECT jsonb_agg(s||'{"status":"pending"}'::jsonb) FROM jsonb_array_elements(wf.document->'steps') s));
   INSERT INTO workflow_runs(id,workflow_id,actor,operation_id,document) VALUES(new_run,wf.id,'service:crm-work',new_run,run_doc);
   INSERT INTO workflow_work_bindings VALUES((w->>'workId')::uuid,wf.revision,new_run,work_digest);
   INSERT INTO workflow_events VALUES(gen_random_uuid(),'service:crm-work','work.received',wf.id,new_run,clock_timestamp());
  END IF;
 ELSE new_run:=NULL;
 END IF;
 response:=jsonb_build_object('eventId',e->'eventId','workId',w->'workId','runId',new_run);
 INSERT INTO workflow_work_events(event_id,event_digest,work_id,response) VALUES((e->>'eventId')::uuid,event_digest,(w->>'workId')::uuid,response);
 RETURN response;
END $$;

-- A verified CRM result transition and its intent commit together. No signing,
-- remote mutation, scheduling or key access happens while this row is locked.
CREATE OR REPLACE FUNCTION workflow_record_work_completion() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE j record; receipt jsonb:=NEW.document->'crmCompletionReceipt';
BEGIN
 IF NEW.document ? 'workId' AND NEW.document->>'status'='completed' AND OLD.document->>'status' IS DISTINCT FROM 'completed' THEN
  IF NEW.document->>'workExpiresAt' IS NOT NULL AND (NEW.document->>'workExpiresAt')::timestamptz<=clock_timestamp() THEN
   RAISE EXCEPTION 'Work approval expired' USING ERRCODE='23514'; END IF;
  SELECT d.principal INTO j FROM workflow_device_jobs job JOIN workflow_devices d ON d.id=job.connection_id
   WHERE job.run_id=NEW.id AND job.step_index=0 AND job.state='completed' AND job.evidence_hash=receipt->>'resultDigest'
   AND job.lease_id IS NOT NULL AND NEW.document ? 'crmAssignmentDigest';
  IF NOT FOUND OR receipt->>'crmOperationId' IS NULL OR receipt->>'operationId' IS NULL THEN
   RAISE EXCEPTION 'Verified source completion required' USING ERRCODE='23514'; END IF;
  INSERT INTO workflow_work_completion_outbox(run_id,tuple,receipt) VALUES(NEW.id,
   jsonb_build_object('workId',NEW.document->'workId','workRevision',NEW.document->'workRevision','workflowId',NEW.workflow_id,
    'workflowRevision',NEW.document->'definitionRevision','runId',NEW.id,'resultDigest',receipt->'resultDigest',
    'completedAt',clock_timestamp(),'generatorPrincipal',j.principal),receipt);
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS workflow_work_completion ON workflow_runs;
CREATE TRIGGER workflow_work_completion AFTER UPDATE ON workflow_runs FOR EACH ROW EXECUTE FUNCTION workflow_record_work_completion();
