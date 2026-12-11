-- Reviewed additive migration; never applied at request time or in production
-- by this change. Does not grant devices, queue existing runs or enable execution.
CREATE OR REPLACE FUNCTION workflow_admit_work_run(binding jsonb,fingerprint text,new_job uuid,authority_deadline timestamptz)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r workflow_runs%ROWTYPE; w workflow_definitions%ROWTYPE; d workflow_devices%ROWTYPE;
 old_job workflow_device_jobs%ROWTYPE; b workflow_work_bindings%ROWTYPE; approval jsonb;
BEGIN
 SELECT * INTO r FROM workflow_runs WHERE id=(binding->>'runId')::uuid FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Work run unavailable' USING ERRCODE='23514'; END IF;
 SELECT * INTO w FROM workflow_definitions WHERE id=r.workflow_id FOR SHARE;
 SELECT * INTO d FROM workflow_devices WHERE id=(binding->>'connectionId')::uuid FOR SHARE;
 SELECT * INTO b FROM workflow_work_bindings WHERE run_id=r.id FOR SHARE;
 IF authority_deadline IS NULL OR authority_deadline<=clock_timestamp()
 OR d.id IS NULL OR w.id IS NULL OR b.run_id IS NULL
 OR r.actor<>'service:crm-work' OR r.operation_id<>r.id OR NOT (r.document ? 'workId') OR r.document ? 'crmAssignmentDigest'
 OR w.id<>binding->>'workflowId' OR w.revision<>(binding->>'workflowRevision')::int
 OR w.revision<>(r.document->>'definitionRevision')::int OR w.status<>'active' OR w.document->>'adapter'<>'local-ai'
 OR jsonb_array_length(w.document->'steps')<>1 OR jsonb_array_length(r.document->'steps')<>1
 OR w.document->'steps'->0->>'mode' IS DISTINCT FROM 'automated'
 OR (r.document->'steps'->0)-'status' IS DISTINCT FROM w.document->'steps'->0
 OR b.work_id<>(binding->>'workId')::uuid OR b.workflow_revision<>w.revision
 OR r.document->>'workId' IS DISTINCT FROM binding->>'workId'
 OR (r.document->>'workRevision')::int<>(binding->>'workRevision')::int
 OR r.document->'requiredRole'->>'workflowId' IS DISTINCT FROM w.id
 OR (r.document->'requiredRole'->>'workflowRevision')::int<>w.revision
 OR d.owner IS DISTINCT FROM binding->>'owner' OR d.workflow_id<>w.id
 OR d.principal IS DISTINCT FROM binding->>'principal' OR d.tenant IS DISTINCT FROM binding->>'tenant' OR d.workspace IS DISTINCT FROM binding->>'workspace'
 OR d.revoked_at IS NOT NULL OR (d.expires_at IS NOT NULL AND d.expires_at<=clock_timestamp())
 OR (binding->>'approvedAt')::timestamptz>clock_timestamp() OR (binding->>'expiresAt')::timestamptz<=clock_timestamp()
 OR (binding->>'expiresAt')::timestamptz<=(binding->>'approvedAt')::timestamptz
 OR (binding->>'expiresAt')::timestamptz>(binding->>'approvedAt')::timestamptz+interval '24 hours'
 OR (r.document->>'workExpiresAt' IS NOT NULL AND (r.document->>'workExpiresAt')::timestamptz<=clock_timestamp()) THEN
  RAISE EXCEPTION 'Reviewed work/device binding unavailable' USING ERRCODE='23514'; END IF;
 approval:=binding||jsonb_build_object('digest',fingerprint);
 SELECT * INTO old_job FROM workflow_device_jobs WHERE run_id=r.id ORDER BY step_index LIMIT 1;
 IF r.document ? 'workDeviceAdmission' THEN
  IF r.document->'workDeviceAdmission'<>approval OR old_job.id IS NULL OR old_job.step_index<>0 OR old_job.connection_id<>d.id
  OR EXISTS(SELECT 1 FROM workflow_device_jobs WHERE run_id=r.id AND id<>old_job.id) THEN
   RAISE EXCEPTION 'Work admission conflict' USING ERRCODE='23505'; END IF;
  RETURN jsonb_build_object('runId',r.id,'operationId',r.operation_id,'jobId',old_job.id,'replayed',true);
 END IF;
 IF r.document->>'status' IS DISTINCT FROM 'paused' OR old_job.id IS NOT NULL THEN
  RAISE EXCEPTION 'Paused unassigned work run required' USING ERRCODE='23514'; END IF;
 INSERT INTO workflow_device_jobs(id,run_id,connection_id,step_index) VALUES(new_job,r.id,d.id,0);
 UPDATE workflow_runs SET document=document||jsonb_build_object('status','running','executor','local-ai','workDeviceAdmission',approval),
  revision=revision+1,updated_at=clock_timestamp() WHERE id=r.id;
 INSERT INTO workflow_events VALUES(gen_random_uuid(),binding->>'owner','work.device.admitted',w.id,r.id,clock_timestamp());
 RETURN jsonb_build_object('runId',r.id,'operationId',r.operation_id,'jobId',new_job,'replayed',false);
END $$;

CREATE OR REPLACE FUNCTION workflow_record_work_completion() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE j record; receipt jsonb:=NEW.document->'crmCompletionReceipt'; a jsonb:=NEW.document->'workDeviceAdmission'; result_digest text;
BEGIN
 IF NEW.document ? 'workId' AND NEW.document->>'status'='completed' AND OLD.document->>'status' IS DISTINCT FROM 'completed' THEN
  IF NEW.document->>'workExpiresAt' IS NOT NULL AND (NEW.document->>'workExpiresAt')::timestamptz<=clock_timestamp() THEN
   RAISE EXCEPTION 'Work approval expired' USING ERRCODE='23514'; END IF;
  IF NEW.document ? 'crmAssignmentDigest' THEN
   -- Existing CRM assignment branch is unchanged.
   SELECT d.principal INTO j FROM workflow_device_jobs job JOIN workflow_devices d ON d.id=job.connection_id
    WHERE job.run_id=NEW.id AND job.step_index=0 AND job.state='completed' AND job.evidence_hash=receipt->>'resultDigest'
    AND job.lease_id IS NOT NULL AND NEW.document ? 'crmAssignmentDigest';
   IF NOT FOUND OR receipt->>'crmOperationId' IS NULL OR receipt->>'operationId' IS NULL THEN
    RAISE EXCEPTION 'Verified source completion required' USING ERRCODE='23514'; END IF;
   result_digest:=receipt->>'resultDigest';
  ELSE
   SELECT job.*,d.principal INTO j FROM workflow_device_jobs job JOIN workflow_devices d ON d.id=job.connection_id
    WHERE job.run_id=NEW.id AND job.step_index=0 AND job.state='completed'
    AND job.lease_id IS NOT NULL AND job.claim_operation IS NOT NULL AND job.completed_at IS NOT NULL
    AND job.evidence_hash ~ '^[a-f0-9]{64}$'
    AND a->>'runId'=NEW.id::text AND a->>'workId'=NEW.document->>'workId'
    AND a->>'workRevision'=NEW.document->>'workRevision' AND a->>'workflowId'=NEW.workflow_id
    AND a->>'workflowRevision'=NEW.document->>'definitionRevision'
    AND job.connection_id::text=a->>'connectionId' AND d.workflow_id=NEW.workflow_id
    AND d.principal=a->>'principal' AND d.owner=a->>'owner' AND d.tenant=a->>'tenant' AND d.workspace=a->>'workspace'
    AND d.revoked_at IS NULL AND (d.expires_at IS NULL OR d.expires_at>clock_timestamp())
    AND (a->>'approvedAt')::timestamptz<=clock_timestamp() AND (a->>'expiresAt')::timestamptz>clock_timestamp();
   IF NOT FOUND OR NEW.actor<>'service:crm-work' OR NEW.operation_id<>NEW.id
   OR jsonb_array_length(NEW.document->'steps')<>1 OR NEW.document->'steps'->0->>'status' IS DISTINCT FROM 'completed' THEN
    RAISE EXCEPTION 'Completed reviewed device job required' USING ERRCODE='23514'; END IF;
   result_digest:=j.evidence_hash;
   receipt:=jsonb_build_object('kind','device-job','jobId',j.id,'runId',NEW.id,'connectionId',j.connection_id,
    'operationId',NEW.operation_id,'claimOperationId',j.claim_operation,'leaseId',j.lease_id,'resultDigest',j.evidence_hash,'completedAt',j.completed_at);
  END IF;
  INSERT INTO workflow_work_completion_outbox(run_id,tuple,receipt) VALUES(NEW.id,
   jsonb_build_object('workId',NEW.document->'workId','workRevision',NEW.document->'workRevision','workflowId',NEW.workflow_id,
    'workflowRevision',NEW.document->'definitionRevision','runId',NEW.id,'resultDigest',result_digest,
    'completedAt',clock_timestamp(),'generatorPrincipal',j.principal),receipt);
 END IF;
 RETURN NEW;
END $$;
