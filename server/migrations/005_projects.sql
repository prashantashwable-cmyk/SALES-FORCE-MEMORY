-- AIEC Platform — 005 Projects, partner assignment, installation, quality

CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  name text NOT NULL,
  customer_id uuid NOT NULL REFERENCES customers(id),
  opportunity_id uuid REFERENCES opportunities(id),
  quotation_id uuid NOT NULL REFERENCES quotations(id),
  quotation_version_id uuid NOT NULL REFERENCES quotation_versions(id),
  contract_value numeric(14,2) NOT NULL CHECK (contract_value >= 0),
  lift_category text,
  system_type text,
  lift_count int NOT NULL DEFAULT 1,
  floors int,
  technical_specs jsonb NOT NULL DEFAULT '{}'::jsonb,  -- copied from accepted version (no pricing) for partner visibility
  site_address text,
  city text,
  state text,
  partner_id uuid REFERENCES partners(id),
  project_manager_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'order_confirmed' CHECK (status IN ('order_confirmed','contract_pending',
    'advance_payment_pending','project_planning','technical_approval','site_readiness_pending','material_planning',
    'material_procurement','installation_scheduled','installation_in_progress','quality_inspection','rectification',
    'commissioning','customer_handover','project_completed','cancelled')),
  resume_status text,                 -- status to return to after rectification
  contract_signed_at date,
  contract_reference text,
  target_start date,
  target_completion date,
  actual_start date,
  actual_completion date,
  warranty_months int NOT NULL DEFAULT 12,
  installation_template text,
  customer_rating int CHECK (customer_rating IS NULL OR customer_rating BETWEEN 1 AND 5),
  customer_feedback text,
  financially_closed_at timestamptz,
  completed_at timestamptz,
  config_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number)
);
CREATE UNIQUE INDEX projects_quotation_uq ON projects (quotation_id) WHERE status <> 'cancelled';
CREATE INDEX projects_partner_idx ON projects (org_id, partner_id);
CREATE INDEX projects_status_idx ON projects (org_id, status);
CREATE INDEX projects_customer_idx ON projects (org_id, customer_id);

CREATE TABLE partner_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  project_id uuid NOT NULL REFERENCES projects(id),
  partner_id uuid NOT NULL REFERENCES partners(id),
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('pending_approval','requested','accepted','rejected','withdrawn','reassigned')),
  proposed_terms jsonb NOT NULL DEFAULT '{}'::jsonb,
  eligibility_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  technical_proposal text,
  rejection_reason text,
  reassignment_reason text,
  requested_by uuid REFERENCES users(id),
  responded_by uuid REFERENCES users(id),
  responded_at timestamptz,
  approval_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX partner_assignments_project_idx ON partner_assignments (project_id);
CREATE INDEX partner_assignments_partner_idx ON partner_assignments (org_id, partner_id, status);
CREATE UNIQUE INDEX partner_assignments_open_uq ON partner_assignments (project_id)
  WHERE status IN ('pending_approval','requested','accepted');

CREATE TABLE project_team (
  project_id uuid NOT NULL REFERENCES projects(id),
  user_id uuid NOT NULL REFERENCES users(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  team_role text NOT NULL DEFAULT 'technician' CHECK (team_role IN ('project_manager','technician','inspector','supervisor')),
  added_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);

-- Installation stages, generated from a configurable template per lift type.
CREATE TABLE project_milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  project_id uuid NOT NULL REFERENCES projects(id),
  key text NOT NULL,
  name text NOT NULL,
  sequence int NOT NULL,
  phase text NOT NULL DEFAULT 'installation' CHECK (phase IN ('installation','qa','commissioning','handover')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','scheduled','in_progress','blocked',
    'submitted','approved','rejected')),
  planned_start date,
  planned_end date,
  actual_start date,
  completed_at timestamptz,
  min_photos int NOT NULL DEFAULT 0,
  requires_inspection boolean NOT NULL DEFAULT false,
  submitted_by uuid REFERENCES users(id),
  submitted_at timestamptz,
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,
  rejection_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, key)
);
CREATE INDEX project_milestones_project_idx ON project_milestones (project_id, sequence);

CREATE TABLE project_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  project_id uuid NOT NULL REFERENCES projects(id),
  milestone_id uuid REFERENCES project_milestones(id),
  title text NOT NULL,
  description text,
  assigned_to uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','blocked','done','cancelled')),
  due_date date,
  depends_on uuid[] NOT NULL DEFAULT '{}',
  completed_at timestamptz,
  created_by uuid REFERENCES users(id),
  client_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX project_tasks_project_idx ON project_tasks (project_id);
CREATE INDEX project_tasks_assignee_idx ON project_tasks (org_id, assigned_to, status);

CREATE TABLE installation_checklists (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  project_id uuid NOT NULL REFERENCES projects(id),
  milestone_id uuid NOT NULL REFERENCES project_milestones(id),
  item text NOT NULL,
  required boolean NOT NULL DEFAULT true,
  checked boolean NOT NULL DEFAULT false,
  checked_by uuid REFERENCES users(id),
  checked_at timestamptz,
  remarks text,
  sort int NOT NULL DEFAULT 0
);
CREATE INDEX installation_checklists_ms_idx ON installation_checklists (milestone_id);

-- Field evidence: originals are preserved; replacement/removal is soft and audited.
CREATE TABLE installation_evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  project_id uuid NOT NULL REFERENCES projects(id),
  milestone_id uuid REFERENCES project_milestones(id),
  file_id uuid NOT NULL,             -- FK added in 008
  kind text NOT NULL DEFAULT 'photo' CHECK (kind IN ('photo','video','document')),
  purpose text NOT NULL DEFAULT 'progress' CHECK (purpose IN ('progress','inspection','rectification','handover','blocker')),
  caption text,
  captured_at timestamptz,
  latitude numeric(9,6),
  longitude numeric(9,6),
  uploaded_by uuid REFERENCES users(id),
  client_ref text,
  superseded_by uuid REFERENCES installation_evidence(id),
  removed_at timestamptz,
  removed_by uuid REFERENCES users(id),
  removal_reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX installation_evidence_project_idx ON installation_evidence (project_id, milestone_id);
CREATE UNIQUE INDEX installation_evidence_client_ref_uq ON installation_evidence (org_id, client_ref) WHERE client_ref IS NOT NULL;
CREATE OR REPLACE FUNCTION evidence_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'IMMUTABLE_RECORD: evidence cannot be deleted, mark it removed with a reason'; END IF;
  IF (NEW.file_id, NEW.project_id, NEW.captured_at, NEW.uploaded_by, NEW.created_at)
     IS DISTINCT FROM (OLD.file_id, OLD.project_id, OLD.captured_at, OLD.uploaded_by, OLD.created_at) THEN
    RAISE EXCEPTION 'IMMUTABLE_RECORD: original evidence cannot be altered';
  END IF;
  IF NEW.removed_at IS NOT NULL AND (NEW.removal_reason IS NULL OR NEW.removed_by IS NULL) THEN
    RAISE EXCEPTION 'EVIDENCE_REMOVAL_REASON_REQUIRED';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER installation_evidence_guard BEFORE UPDATE OR DELETE ON installation_evidence
  FOR EACH ROW EXECUTE FUNCTION evidence_guard();

CREATE TABLE inspections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  project_id uuid NOT NULL REFERENCES projects(id),
  milestone_id uuid REFERENCES project_milestones(id),
  checkpoint_key text NOT NULL,
  title text NOT NULL,
  expected_condition text NOT NULL,
  is_mandatory boolean NOT NULL DEFAULT true,
  is_handover boolean NOT NULL DEFAULT false,
  responsible_id uuid REFERENCES users(id),
  inspector_id uuid REFERENCES users(id),
  due_date date,
  result text NOT NULL DEFAULT 'pending' CHECK (result IN ('pending','passed','failed','waived')),
  remarks text,
  inspected_at timestamptz,
  attempt int NOT NULL DEFAULT 1,
  reinspection_of uuid REFERENCES inspections(id),
  waiver_approval_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Mandatory checkpoints can never be waived.
  CHECK (NOT (is_mandatory AND result = 'waived')),
  CHECK (result = 'pending' OR inspected_at IS NOT NULL)
);
CREATE INDEX inspections_project_idx ON inspections (project_id, checkpoint_key);

CREATE TABLE defects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  project_id uuid NOT NULL REFERENCES projects(id),
  inspection_id uuid NOT NULL REFERENCES inspections(id),
  classification text NOT NULL CHECK (classification IN ('minor','major','critical','safety')),
  description text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','rectified','verified','closed')),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);

CREATE TABLE corrective_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  defect_id uuid NOT NULL REFERENCES defects(id),
  action text NOT NULL,
  responsible_id uuid REFERENCES users(id),
  due_date date,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','verified')),
  completion_notes text,
  evidence_id uuid REFERENCES installation_evidence(id),
  completed_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE project_issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  project_id uuid NOT NULL REFERENCES projects(id),
  milestone_id uuid REFERENCES project_milestones(id),
  type text NOT NULL DEFAULT 'blocker' CHECK (type IN ('blocker','material_requirement','site_issue','safety')),
  description text NOT NULL,
  severity text NOT NULL DEFAULT 'medium' CHECK (severity IN ('low','medium','high','critical')),
  items jsonb,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','resolved')),
  raised_by uuid REFERENCES users(id),
  resolved_by uuid REFERENCES users(id),
  resolution text,
  resolved_at timestamptz,
  client_ref text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX project_issues_project_idx ON project_issues (project_id, status);

CREATE TABLE handover_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  project_id uuid NOT NULL UNIQUE REFERENCES projects(id),
  handover_date date NOT NULL,
  customer_signatory text NOT NULL,
  serial_numbers jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text,
  certificate_document_id uuid,
  recorded_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER projects_touch BEFORE UPDATE ON projects FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER partner_assignments_touch BEFORE UPDATE ON partner_assignments FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER project_milestones_touch BEFORE UPDATE ON project_milestones FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER project_tasks_touch BEFORE UPDATE ON project_tasks FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER inspections_touch BEFORE UPDATE ON inspections FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
