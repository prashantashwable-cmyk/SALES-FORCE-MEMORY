-- AIEC Platform — 007 Maintenance & after-sales service

CREATE TABLE assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  project_id uuid REFERENCES projects(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  site_address text,
  city text,
  state text,
  lift_category text,
  system_type text,
  capacity text,
  stops int,
  serial_numbers jsonb NOT NULL DEFAULT '{}'::jsonb,
  installation_date date,
  commissioning_date date,
  warranty_start date,
  warranty_end date,
  service_partner_id uuid REFERENCES partners(id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','under_repair','decommissioned')),
  unit_index int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number)
);
CREATE UNIQUE INDEX assets_project_unit_uq ON assets (project_id, unit_index) WHERE project_id IS NOT NULL;
CREATE INDEX assets_customer_idx ON assets (org_id, customer_id);

CREATE TABLE warranties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  asset_id uuid NOT NULL REFERENCES assets(id),
  start_date date NOT NULL,
  end_date date NOT NULL,
  terms text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','void')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date)
);

CREATE TABLE amc_contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  customer_id uuid NOT NULL REFERENCES customers(id),
  asset_id uuid NOT NULL REFERENCES assets(id),
  contract_type text NOT NULL CHECK (contract_type IN ('comprehensive','non_comprehensive','warranty','on_call','preventive')),
  start_date date NOT NULL,
  end_date date NOT NULL,
  contract_value numeric(14,2) NOT NULL DEFAULT 0 CHECK (contract_value >= 0),
  discount_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  visit_frequency_months int NOT NULL DEFAULT 1 CHECK (visit_frequency_months BETWEEN 1 AND 12),
  included_services text,
  exclusions text,
  renewal_date date,
  responsible_partner_id uuid REFERENCES partners(id),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','active','expired','renewed','cancelled')),
  renewed_from uuid REFERENCES amc_contracts(id),
  renewal_reminder_sent_at timestamptz,
  approval_id uuid,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number),
  CHECK (end_date > start_date)
);
CREATE INDEX amc_contracts_end_idx ON amc_contracts (org_id, status, end_date);

CREATE TABLE service_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  asset_id uuid NOT NULL REFERENCES assets(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  amc_id uuid REFERENCES amc_contracts(id),
  category text NOT NULL,
  severity text NOT NULL DEFAULT 'medium' CHECK (severity IN ('low','medium','high','critical')),
  complaint text NOT NULL,
  description text,
  location text,
  reported_at timestamptz NOT NULL DEFAULT now(),
  reported_by uuid REFERENCES users(id),
  assigned_to uuid REFERENCES users(id),
  assigned_partner_id uuid REFERENCES partners(id),
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','acknowledged','assigned','technician_dispatched',
    'work_in_progress','parts_required','resolved','customer_confirmation','closed','reopened')),
  target_response_at timestamptz,
  target_resolution_at timestamptz,
  acknowledged_at timestamptz,
  resolved_at timestamptz,
  closed_at timestamptz,
  resolution text,
  reopen_count int NOT NULL DEFAULT 0,
  escalated_at timestamptz,
  customer_rating int CHECK (customer_rating IS NULL OR customer_rating BETWEEN 1 AND 5),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number)
);
CREATE INDEX service_tickets_status_idx ON service_tickets (org_id, status, target_resolution_at);
CREATE INDEX service_tickets_asset_idx ON service_tickets (asset_id, created_at DESC);

CREATE TABLE spare_parts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  code text NOT NULL,
  name text NOT NULL,
  unit_price numeric(14,2) NOT NULL DEFAULT 0,
  stock_qty int NOT NULL DEFAULT 0 CHECK (stock_qty >= 0),
  reorder_level int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, code)
);

CREATE TABLE service_visits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  asset_id uuid NOT NULL REFERENCES assets(id),
  ticket_id uuid REFERENCES service_tickets(id),
  amc_id uuid REFERENCES amc_contracts(id),
  visit_type text NOT NULL CHECK (visit_type IN ('preventive','breakdown','inspection','installation_followup')),
  scheduled_date date NOT NULL,
  technician_id uuid REFERENCES users(id),
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','completed','missed','cancelled')),
  findings text,
  work_done text,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX service_visits_asset_idx ON service_visits (asset_id, scheduled_date DESC);

CREATE TABLE service_visit_parts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  visit_id uuid NOT NULL REFERENCES service_visits(id),
  part_id uuid NOT NULL REFERENCES spare_parts(id),
  quantity int NOT NULL CHECK (quantity > 0),
  unit_price numeric(14,2) NOT NULL,
  chargeable boolean NOT NULL DEFAULT false
);

CREATE TABLE preventive_maintenance_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  amc_id uuid NOT NULL REFERENCES amc_contracts(id),
  asset_id uuid NOT NULL REFERENCES assets(id),
  due_date date NOT NULL,
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','scheduled','completed','overdue','cancelled')),
  visit_id uuid REFERENCES service_visits(id),
  reminder_sent_at timestamptz,
  escalated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (amc_id, due_date)
);
CREATE INDEX pm_due_idx ON preventive_maintenance_schedules (org_id, status, due_date);

CREATE TRIGGER assets_touch BEFORE UPDATE ON assets FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER amc_touch BEFORE UPDATE ON amc_contracts FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER service_tickets_touch BEFORE UPDATE ON service_tickets FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
