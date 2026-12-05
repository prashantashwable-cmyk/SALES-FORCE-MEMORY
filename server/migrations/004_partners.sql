-- AIEC Platform — 004 Licensed partner management

CREATE TABLE partners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  legal_name text NOT NULL,
  trade_name text,
  address text,
  city text,
  state text,
  pin_code text,
  registration_no text,
  gstin text,
  contact_person text NOT NULL,
  phone text NOT NULL,
  email text NOT NULL,
  stage text NOT NULL DEFAULT 'application_received' CHECK (stage IN ('application_received','documents_pending',
    'under_verification','technical_assessment','commercial_review','approved','active','suspended','rejected','expired')),
  tier text NOT NULL DEFAULT 'registered',
  agreement_status text NOT NULL DEFAULT 'not_started' CHECK (agreement_status IN ('not_started','draft','sent','signed','expired','terminated')),
  agreement_signed_at date,
  compliance_status text NOT NULL DEFAULT 'pending' CHECK (compliance_status IN ('pending','compliant','non_compliant','expired')),
  install_team_capacity int NOT NULL DEFAULT 0 CHECK (install_team_capacity >= 0),
  service_team_capacity int NOT NULL DEFAULT 0 CHECK (service_team_capacity >= 0),
  max_active_projects int NOT NULL DEFAULT 5 CHECK (max_active_projects >= 0),
  bank_details_enc text,              -- AES-256-GCM encrypted; only partners.view_bank may decrypt
  bank_last4 text,
  performance_score numeric(5,2),
  score_breakdown jsonb,
  score_computed_at timestamptz,
  suspended_reason text,
  rejected_reason text,
  approved_at timestamptz,
  approved_by uuid REFERENCES users(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number)
);
CREATE INDEX partners_stage_idx ON partners (org_id, stage);
ALTER TABLE users ADD CONSTRAINT users_partner_fk FOREIGN KEY (partner_id) REFERENCES partners(id);

CREATE TABLE partner_capabilities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  lift_category text NOT NULL,       -- passenger / goods / home / hospital / ...
  system_type text,                  -- traction / hydraulic / MRL / null = any
  max_floors int,
  can_install boolean NOT NULL DEFAULT true,
  can_service boolean NOT NULL DEFAULT true,
  UNIQUE (partner_id, lift_category, system_type)
);

CREATE TABLE partner_service_areas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  partner_id uuid NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  state text NOT NULL,
  city text,                         -- null = whole state
  UNIQUE (partner_id, state, city)
);

-- Configurable licence requirements by jurisdiction and project type.
CREATE TABLE licence_requirements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  state text,                        -- null = all jurisdictions
  lift_category text,                -- null = all project types
  licence_category text NOT NULL,
  description text,
  mandatory boolean NOT NULL DEFAULT true,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE partner_licences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  partner_id uuid NOT NULL REFERENCES partners(id),
  licence_number text NOT NULL,
  issuing_authority text NOT NULL,
  licence_category text NOT NULL,
  state text,
  issue_date date,
  expiry_date date NOT NULL,
  document_id uuid,                  -- FK added in 008
  verification_status text NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending','verified','rejected')),
  verified_at timestamptz,
  verified_by uuid REFERENCES users(id),
  verification_notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (partner_id, licence_number),
  CHECK (issue_date IS NULL OR expiry_date > issue_date),
  -- A licence can only be marked verified by a named person at a recorded time.
  CHECK (verification_status <> 'verified' OR (verified_by IS NOT NULL AND verified_at IS NOT NULL))
);

CREATE TABLE partner_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  partner_id uuid NOT NULL REFERENCES partners(id),
  document_id uuid NOT NULL,         -- FK added in 008
  requirement text NOT NULL,
  verification_status text NOT NULL DEFAULT 'pending' CHECK (verification_status IN ('pending','verified','rejected')),
  verified_by uuid REFERENCES users(id),
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE partner_users (
  partner_id uuid NOT NULL REFERENCES partners(id),
  user_id uuid NOT NULL REFERENCES users(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  partner_role text NOT NULL DEFAULT 'technician' CHECK (partner_role IN ('admin','technician','service')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (partner_id, user_id)
);

CREATE TABLE partner_performance (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  partner_id uuid NOT NULL REFERENCES partners(id),
  score numeric(5,2) NOT NULL,
  metrics jsonb NOT NULL,
  weights jsonb NOT NULL,
  suggested_tier text,
  computed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX partner_performance_idx ON partner_performance (partner_id, computed_at DESC);

CREATE TRIGGER partners_touch BEFORE UPDATE ON partners FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER partner_licences_touch BEFORE UPDATE ON partner_licences FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
