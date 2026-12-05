-- AIEC Platform — 003 Sales: products, configurable specifications, quotations

CREATE TABLE products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  code text NOT NULL,
  name text NOT NULL,
  category text NOT NULL,            -- passenger / goods / home / hospital / ...
  system_type text,                  -- traction / hydraulic / MRL / ...
  base_price numeric(14,2) NOT NULL DEFAULT 0 CHECK (base_price >= 0),
  included_stops int NOT NULL DEFAULT 2,
  price_per_extra_stop numeric(14,2) NOT NULL DEFAULT 0,
  standard_installation_cost numeric(14,2) NOT NULL DEFAULT 0,
  floor_price numeric(14,2),         -- below this, a price-exception approval is required
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, code)
);

-- Configurable technical specification fields (lift_specifications)
CREATE TABLE lift_specifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  key text NOT NULL,
  label text NOT NULL,
  field_type text NOT NULL DEFAULT 'text' CHECK (field_type IN ('text','number','select','textarea','boolean')),
  options text[],
  unit text,
  required boolean NOT NULL DEFAULT false,
  section text NOT NULL DEFAULT 'technical',
  sort int NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  UNIQUE (org_id, key)
);

CREATE TABLE quotation_terms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  name text NOT NULL,
  body text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE quotations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  opportunity_id uuid NOT NULL REFERENCES opportunities(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  product_id uuid REFERENCES products(id),
  title text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','approved','issued',
    'accepted','rejected','expired','cancelled','converted')),
  current_version_id uuid,
  accepted_version_id uuid,
  valid_until date,
  issued_at timestamptz,
  accepted_at timestamptz,
  accepted_by_name text,
  acceptance_meta jsonb,
  rejected_at timestamptz,
  rejection_reason text,
  owner_id uuid REFERENCES users(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number)
);
CREATE INDEX quotations_opp_idx ON quotations (org_id, opportunity_id);
CREATE INDEX quotations_status_idx ON quotations (org_id, status);
CREATE INDEX quotations_customer_idx ON quotations (org_id, customer_id);

CREATE TABLE quotation_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  quotation_id uuid NOT NULL REFERENCES quotations(id),
  version_no int NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending_approval','approved','rejected',
    'issued','accepted','declined','superseded')),
  specs jsonb NOT NULL DEFAULT '{}'::jsonb,
  lift_count int NOT NULL DEFAULT 1 CHECK (lift_count BETWEEN 1 AND 50),
  subtotal numeric(14,2) NOT NULL DEFAULT 0,
  discount_type text NOT NULL DEFAULT 'none' CHECK (discount_type IN ('none','percent','amount')),
  discount_value numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_value >= 0),
  discount_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  discount_pct numeric(7,3) NOT NULL DEFAULT 0,
  taxable_amount numeric(14,2) NOT NULL DEFAULT 0,
  tax_rate numeric(6,3) NOT NULL DEFAULT 0,
  tax_amount numeric(14,2) NOT NULL DEFAULT 0,
  total numeric(14,2) NOT NULL DEFAULT 0 CHECK (total >= 0),
  advance_amount numeric(14,2) NOT NULL DEFAULT 0,
  payment_schedule jsonb NOT NULL DEFAULT '[]'::jsonb,
  delivery_weeks int,
  installation_weeks int,
  warranty_months int,
  exclusions text,
  terms text,
  special_conditions text,
  pricing_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,   -- configuration used for this calculation
  approval_required text,            -- none / manager / owner
  change_note text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (quotation_id, version_no),
  CHECK (discount_amount <= subtotal)
);
ALTER TABLE quotations ADD CONSTRAINT quotations_current_version_fk FOREIGN KEY (current_version_id) REFERENCES quotation_versions(id);
ALTER TABLE quotations ADD CONSTRAINT quotations_accepted_version_fk FOREIGN KEY (accepted_version_id) REFERENCES quotation_versions(id);

CREATE TABLE quotation_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  version_id uuid NOT NULL REFERENCES quotation_versions(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN ('equipment','manufacturing','installation','transportation',
    'civil','electrical','other')),
  description text NOT NULL,
  quantity numeric(12,2) NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_price numeric(14,2) NOT NULL CHECK (unit_price >= 0),
  amount numeric(14,2) NOT NULL CHECK (amount >= 0),
  sort int NOT NULL DEFAULT 0
);
CREATE INDEX quotation_items_version_idx ON quotation_items (version_id);

-- Commercial content of a submitted/approved/issued/accepted version cannot change.
CREATE OR REPLACE FUNCTION quotation_version_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'QUOTATION_LOCKED: only draft versions can be deleted'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.status <> 'draft' AND (
      NEW.specs, NEW.lift_count, NEW.subtotal, NEW.discount_type, NEW.discount_value, NEW.discount_amount,
      NEW.tax_rate, NEW.tax_amount, NEW.total, NEW.advance_amount, NEW.payment_schedule, NEW.terms,
      NEW.exclusions, NEW.warranty_months, NEW.delivery_weeks, NEW.installation_weeks, NEW.special_conditions
    ) IS DISTINCT FROM (
      OLD.specs, OLD.lift_count, OLD.subtotal, OLD.discount_type, OLD.discount_value, OLD.discount_amount,
      OLD.tax_rate, OLD.tax_amount, OLD.total, OLD.advance_amount, OLD.payment_schedule, OLD.terms,
      OLD.exclusions, OLD.warranty_months, OLD.delivery_weeks, OLD.installation_weeks, OLD.special_conditions
    ) THEN
    RAISE EXCEPTION 'QUOTATION_LOCKED: version % is % and cannot be modified', OLD.version_no, OLD.status;
  END IF;
  IF OLD.status = 'accepted' AND NEW.status <> 'accepted' THEN
    RAISE EXCEPTION 'QUOTATION_LOCKED: accepted versions are final';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER quotation_versions_guard BEFORE UPDATE OR DELETE ON quotation_versions
  FOR EACH ROW EXECUTE FUNCTION quotation_version_guard();

CREATE OR REPLACE FUNCTION quotation_items_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status text;
BEGIN
  SELECT status INTO v_status FROM quotation_versions WHERE id = COALESCE(NEW.version_id, OLD.version_id);
  IF v_status IS NOT NULL AND v_status <> 'draft' THEN
    RAISE EXCEPTION 'QUOTATION_LOCKED: line items of a % version cannot be modified', v_status;
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER quotation_items_guard BEFORE INSERT OR UPDATE OR DELETE ON quotation_items
  FOR EACH ROW EXECUTE FUNCTION quotation_items_guard();

CREATE TRIGGER products_touch BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER quotations_touch BEFORE UPDATE ON quotations FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER quotation_versions_touch BEFORE UPDATE ON quotation_versions FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
