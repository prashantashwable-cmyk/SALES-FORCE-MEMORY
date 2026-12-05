-- AIEC Platform — 008 Platform: files, documents, notifications, approvals,
-- workflow automation, events, jobs, integrations, personalisation

CREATE TABLE files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  storage_key text NOT NULL UNIQUE,
  filename text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  sha256 text NOT NULL,
  uploaded_by uuid REFERENCES users(id),
  partner_id uuid REFERENCES partners(id),      -- owning partner (for isolation), if uploaded under a partner scope
  customer_id uuid REFERENCES customers(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER files_immutable BEFORE UPDATE ON files FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  title text NOT NULL,
  category text NOT NULL CHECK (category IN ('customer_document','quotation','agreement','partner_licence',
    'partner_contract','technical_drawing','site_survey','project_photo','installation_report','inspection_certificate',
    'commissioning','handover_certificate','warranty','invoice','payment_receipt','commission_statement',
    'amc_contract','service_report','compliance','material_record','other')),
  entity_type text,
  entity_id uuid,
  project_id uuid REFERENCES projects(id),
  partner_id uuid REFERENCES partners(id),
  customer_id uuid REFERENCES customers(id),
  access_policy text NOT NULL DEFAULT 'internal' CHECK (access_policy IN ('internal','partner','customer','partner_and_customer','restricted')),
  status text NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded','pending_approval','approved','rejected','archived')),
  current_version int NOT NULL DEFAULT 1,
  expires_on date,
  expiry_notified_at timestamptz,
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number)
);
CREATE INDEX documents_entity_idx ON documents (org_id, entity_type, entity_id);
CREATE INDEX documents_project_idx ON documents (project_id, category);

CREATE TABLE document_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  document_id uuid NOT NULL REFERENCES documents(id),
  version_no int NOT NULL,
  file_id uuid NOT NULL REFERENCES files(id),
  notes text,
  uploaded_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version_no)
);
CREATE TRIGGER document_versions_immutable BEFORE UPDATE OR DELETE ON document_versions
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

ALTER TABLE partner_licences ADD CONSTRAINT partner_licences_doc_fk FOREIGN KEY (document_id) REFERENCES documents(id);
ALTER TABLE partner_documents ADD CONSTRAINT partner_documents_doc_fk FOREIGN KEY (document_id) REFERENCES documents(id);
ALTER TABLE installation_evidence ADD CONSTRAINT installation_evidence_file_fk FOREIGN KEY (file_id) REFERENCES files(id);
ALTER TABLE payments ADD CONSTRAINT payments_receipt_fk FOREIGN KEY (receipt_file_id) REFERENCES files(id);
ALTER TABLE handover_records ADD CONSTRAINT handover_cert_fk FOREIGN KEY (certificate_document_id) REFERENCES documents(id);

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  user_id uuid NOT NULL REFERENCES users(id),
  type text NOT NULL,
  title text NOT NULL,
  body text,
  entity_type text,
  entity_id uuid,
  read_at timestamptz,
  dedupe_key text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (user_id, read_at, created_at DESC);
CREATE UNIQUE INDEX notifications_dedupe_uq ON notifications (user_id, dedupe_key) WHERE dedupe_key IS NOT NULL;

-- External delivery attempts. Status is only "sent"/"delivered" when the provider confirms it.
CREATE TABLE notification_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  notification_id uuid REFERENCES notifications(id),
  channel text NOT NULL CHECK (channel IN ('email','sms','whatsapp','push')),
  recipient text,
  status text NOT NULL CHECK (status IN ('not_configured','queued','accepted','delivered','failed')),
  provider_reference text,
  error text,
  attempts int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE notification_preferences (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES organizations(id),
  notification_type text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('in_app','email','sms','whatsapp','push')),
  enabled boolean NOT NULL DEFAULT true,
  PRIMARY KEY (user_id, notification_type, channel)
);

CREATE TABLE communication_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  key text NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email','sms','whatsapp')),
  subject text,
  body text NOT NULL,
  approved boolean NOT NULL DEFAULT false,
  approved_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, key, channel)
);

CREATE TABLE approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  type text NOT NULL CHECK (type IN ('quotation_discount','quotation_approval','price_exception','partner_onboarding',
    'partner_assignment','partner_tier_change','project_scope_change','installation_milestone','inspection_exception',
    'payment_adjustment','commission_approval','commission_payout','refund','amc_discount','lead_transfer')),
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  title text NOT NULL,
  requested_change jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason text,
  required_permission text NOT NULL REFERENCES permissions(key),
  threshold_info jsonb,
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('draft','submitted','under_review','approved','rejected','cancelled')),
  requested_by uuid NOT NULL REFERENCES users(id),
  current_owner_id uuid REFERENCES users(id),
  decided_by uuid REFERENCES users(id),
  decided_at timestamptz,
  decision_comment text,
  supporting_document_ids uuid[] NOT NULL DEFAULT '{}',
  partner_id uuid REFERENCES partners(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number),
  -- Segregation of duties: nobody approves their own request.
  CHECK (decided_by IS NULL OR decided_by <> requested_by)
);
CREATE INDEX approvals_status_idx ON approvals (org_id, status, required_permission);
CREATE INDEX approvals_entity_idx ON approvals (org_id, entity_type, entity_id);
CREATE UNIQUE INDEX approvals_open_uq ON approvals (entity_type, entity_id, type) WHERE status IN ('submitted','under_review');

CREATE TABLE approval_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  approval_id uuid NOT NULL REFERENCES approvals(id),
  action text NOT NULL,
  actor_id uuid REFERENCES users(id),
  comment text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER approval_history_immutable BEFORE UPDATE OR DELETE ON approval_history
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Transactional outbox of domain events. Automations consume these exactly once per workflow.
CREATE TABLE domain_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  type text NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_id uuid REFERENCES users(id),
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX domain_events_pending_idx ON domain_events (created_at) WHERE processed_at IS NULL;
CREATE INDEX domain_events_entity_idx ON domain_events (org_id, entity_type, entity_id);

CREATE TABLE workflow_definitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  name text NOT NULL,
  description text,
  trigger_event text NOT NULL,
  conditions jsonb NOT NULL DEFAULT '{"op":"and","rules":[]}'::jsonb,
  actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  active boolean NOT NULL DEFAULT true,
  version int NOT NULL DEFAULT 1,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workflow_definitions_trigger_idx ON workflow_definitions (org_id, trigger_event) WHERE active;

CREATE TABLE workflow_executions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  workflow_id uuid NOT NULL REFERENCES workflow_definitions(id),
  workflow_version int NOT NULL,
  event_id uuid REFERENCES domain_events(id),
  idempotency_key text NOT NULL,
  entity_type text,
  entity_id uuid,
  mode text NOT NULL DEFAULT 'live' CHECK (mode IN ('live','test')),
  status text NOT NULL CHECK (status IN ('running','succeeded','skipped','failed','scheduled')),
  matched boolean,
  attempts int NOT NULL DEFAULT 1,
  log jsonb NOT NULL DEFAULT '[]'::jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE UNIQUE INDEX workflow_executions_idem_uq ON workflow_executions (idempotency_key) WHERE mode = 'live';
CREATE INDEX workflow_executions_wf_idx ON workflow_executions (workflow_id, created_at DESC);

-- Background job queue (FOR UPDATE SKIP LOCKED). Scheduled actions and periodic sweeps.
CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid REFERENCES organizations(id),
  type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  run_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','succeeded','failed','dead')),
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 5,
  last_error text,
  dedupe_key text,
  locked_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_pending_idx ON jobs (run_at) WHERE status = 'pending';
CREATE UNIQUE INDEX jobs_dedupe_uq ON jobs (dedupe_key) WHERE dedupe_key IS NOT NULL;

CREATE TABLE integrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  provider text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('whatsapp','email','sms','push','payment_gateway','accounting','maps','esign','storage','webhook')),
  display_name text NOT NULL,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  secrets_enc text,
  enabled boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'not_configured' CHECK (status IN ('not_configured','configured','test_passed','test_failed','disabled')),
  last_tested_at timestamptz,
  last_test_result text,
  webhook_secret_enc text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, kind, provider)
);

CREATE TABLE integration_logs (
  id bigserial PRIMARY KEY,
  org_id uuid NOT NULL REFERENCES organizations(id),
  integration_id uuid REFERENCES integrations(id),
  direction text NOT NULL CHECK (direction IN ('outbound','inbound')),
  operation text NOT NULL,
  request jsonb,
  response jsonb,
  status_code int,
  success boolean NOT NULL,
  error text,
  duration_ms int,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX integration_logs_idx ON integration_logs (integration_id, created_at DESC);

CREATE TABLE saved_views (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  module text NOT NULL,
  name text NOT NULL,
  config jsonb NOT NULL,
  shared boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, module, name)
);

CREATE TABLE saved_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  report_key text NOT NULL,
  name text NOT NULL,
  params jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, name)
);

CREATE TABLE user_favorites (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES organizations(id),
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  label text NOT NULL,
  pinned boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, entity_type, entity_id)
);

CREATE TABLE recent_views (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES organizations(id),
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  label text NOT NULL,
  viewed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, entity_type, entity_id)
);
CREATE INDEX recent_views_idx ON recent_views (user_id, viewed_at DESC);

CREATE TRIGGER documents_touch BEFORE UPDATE ON documents FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER approvals_touch BEFORE UPDATE ON approvals FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER workflow_definitions_touch BEFORE UPDATE ON workflow_definitions FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER integrations_touch BEFORE UPDATE ON integrations FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
