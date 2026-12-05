-- AIEC Platform — 002 CRM: customers, leads, activities, opportunities, site surveys

CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  name text NOT NULL,
  category text NOT NULL DEFAULT 'individual',
  phone text,
  phone_normalized text,
  whatsapp text,
  email text,
  address text,
  city text,
  state text,
  pin_code text,
  gstin text,
  created_by uuid REFERENCES users(id),
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number)
);
CREATE INDEX customers_phone_idx ON customers (org_id, phone_normalized);
CREATE INDEX customers_name_idx ON customers (org_id, lower(name));
ALTER TABLE users ADD CONSTRAINT users_customer_fk FOREIGN KEY (customer_id) REFERENCES customers(id);

CREATE TABLE lead_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  sort int NOT NULL DEFAULT 0,
  UNIQUE (org_id, name)
);

-- Configurable lead stages
CREATE TABLE lead_stages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  key text NOT NULL,
  name text NOT NULL,
  sort int NOT NULL,
  is_closed boolean NOT NULL DEFAULT false,
  is_won boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  UNIQUE (org_id, key)
);

CREATE TABLE leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  customer_name text NOT NULL,
  mobile text NOT NULL,
  mobile_normalized text NOT NULL,
  whatsapp text,
  email text,
  customer_category text,
  source_id uuid REFERENCES lead_sources(id),
  property_type text,
  site_address text,
  city text,
  state text,
  pin_code text,
  latitude numeric(9,6),
  longitude numeric(9,6),
  building_name text,
  builder_name text,
  floors int CHECK (floors IS NULL OR floors BETWEEN 1 AND 200),
  lift_application text,
  lift_type text,
  estimated_budget numeric(14,2) CHECK (estimated_budget IS NULL OR estimated_budget >= 0),
  requirements text,
  expected_timeline text,
  owner_id uuid REFERENCES users(id),
  next_follow_up_at timestamptz,
  priority text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low','medium','high','urgent')),
  stage_key text NOT NULL DEFAULT 'new',
  lost_reason text,
  customer_id uuid REFERENCES customers(id),
  converted_at timestamptz,
  has_duplicates boolean NOT NULL DEFAULT false,
  archived_at timestamptz,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number),
  FOREIGN KEY (org_id, stage_key) REFERENCES lead_stages(org_id, key)
);
CREATE INDEX leads_owner_idx ON leads (org_id, owner_id);
CREATE INDEX leads_stage_idx ON leads (org_id, stage_key);
CREATE INDEX leads_mobile_idx ON leads (org_id, mobile_normalized);
CREATE INDEX leads_email_idx ON leads (org_id, lower(email));
CREATE INDEX leads_followup_idx ON leads (org_id, next_follow_up_at) WHERE archived_at IS NULL;
CREATE INDEX leads_created_idx ON leads (org_id, created_at DESC);

-- Possible duplicates are flagged for human review, never auto-merged.
CREATE TABLE lead_duplicates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  lead_id uuid NOT NULL REFERENCES leads(id),
  candidate_lead_id uuid NOT NULL REFERENCES leads(id),
  reasons text[] NOT NULL,
  score int NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','dismissed','confirmed')),
  reviewed_by uuid REFERENCES users(id),
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (lead_id, candidate_lead_id)
);

-- Universal activity timeline for every record type (calls, meetings, visits,
-- WhatsApp, notes, tasks, stage changes, payments, inspections, approvals...).
CREATE TABLE activities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  entity_type text NOT NULL,
  entity_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('call','meeting','site_visit','email','whatsapp','follow_up','task',
    'approval','document_upload','stage_change','payment_update','inspection','service_visit','note','system')),
  subject text NOT NULL,
  body text,
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('open','completed','cancelled')),
  due_at timestamptz,
  completed_at timestamptz,
  assigned_to uuid REFERENCES users(id),
  created_by uuid REFERENCES users(id),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  partner_visible boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX activities_entity_idx ON activities (org_id, entity_type, entity_id, created_at DESC);
CREATE INDEX activities_assignee_idx ON activities (org_id, assigned_to, status, due_at);

CREATE TABLE opportunity_stages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  key text NOT NULL,
  name text NOT NULL,
  sort int NOT NULL,
  default_probability int NOT NULL DEFAULT 10 CHECK (default_probability BETWEEN 0 AND 100),
  is_closed boolean NOT NULL DEFAULT false,
  is_won boolean NOT NULL DEFAULT false,
  UNIQUE (org_id, key)
);

CREATE TABLE opportunities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  name text NOT NULL,
  lead_id uuid REFERENCES leads(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  owner_id uuid REFERENCES users(id),
  expected_value numeric(14,2) NOT NULL DEFAULT 0 CHECK (expected_value >= 0),
  expected_close_date date,
  product_category text,
  lift_spec jsonb NOT NULL DEFAULT '{}'::jsonb,
  probability int NOT NULL DEFAULT 10 CHECK (probability BETWEEN 0 AND 100),
  competitor_info text,
  decision_status text NOT NULL DEFAULT 'evaluating',
  expected_profit numeric(14,2),
  stage_key text NOT NULL DEFAULT 'qualification',
  lost_reason text,
  closed_at timestamptz,
  site_address text,
  city text,
  state text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number),
  FOREIGN KEY (org_id, stage_key) REFERENCES opportunity_stages(org_id, key)
);
CREATE INDEX opportunities_owner_idx ON opportunities (org_id, owner_id);
CREATE INDEX opportunities_stage_idx ON opportunities (org_id, stage_key);
CREATE UNIQUE INDEX opportunities_lead_uq ON opportunities (lead_id) WHERE lead_id IS NOT NULL;
ALTER TABLE leads ADD COLUMN opportunity_id uuid REFERENCES opportunities(id);

CREATE TABLE site_surveys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  lead_id uuid REFERENCES leads(id),
  opportunity_id uuid REFERENCES opportunities(id),
  surveyed_by uuid REFERENCES users(id),
  survey_date date NOT NULL,
  shaft_width_mm int,
  shaft_depth_mm int,
  pit_depth_mm int,
  headroom_mm int,
  machine_room text,
  power_supply text,
  floors int,
  observations text,
  latitude numeric(9,6),
  longitude numeric(9,6),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (lead_id IS NOT NULL OR opportunity_id IS NOT NULL)
);

CREATE TRIGGER customers_touch BEFORE UPDATE ON customers FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER leads_touch BEFORE UPDATE ON leads FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER activities_touch BEFORE UPDATE ON activities FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER opportunities_touch BEFORE UPDATE ON opportunities FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
