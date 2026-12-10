-- Private staging provisioning supplies CRM's owner independently of the
-- Workflows session identity. The queue transaction records its Roles head.
ALTER TABLE workflow_crm_note_reviews
  ADD COLUMN IF NOT EXISTS crm_owner_id uuid,
  ADD COLUMN IF NOT EXISTS queued_policy_digest text,
  ADD COLUMN IF NOT EXISTS queued_policy_revision integer;
