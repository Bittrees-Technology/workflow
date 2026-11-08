CREATE UNIQUE INDEX IF NOT EXISTS workflow_runs_crm_assignment ON workflow_runs ((document->>'crmAssignmentId')) WHERE document ? 'crmAssignmentId';
