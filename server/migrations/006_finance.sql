-- AIEC Platform — 006 Finance: milestones, invoices, payments, refunds, commission ledger

CREATE TABLE payment_milestones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  project_id uuid NOT NULL REFERENCES projects(id),
  key text NOT NULL,
  name text NOT NULL,
  sequence int NOT NULL,
  percentage numeric(6,3) NOT NULL CHECK (percentage >= 0 AND percentage <= 100),
  amount_due numeric(14,2) NOT NULL CHECK (amount_due >= 0),
  amount_verified numeric(14,2) NOT NULL DEFAULT 0 CHECK (amount_verified >= 0),
  amount_refunded numeric(14,2) NOT NULL DEFAULT 0 CHECK (amount_refunded >= 0),
  trigger_type text NOT NULL DEFAULT 'manual' CHECK (trigger_type IN ('on_order','project_status','installation_milestone','manual','date')),
  trigger_ref text,
  due_date date,
  status text NOT NULL DEFAULT 'not_due' CHECK (status IN ('not_due','due','partially_paid','proof_submitted',
    'under_verification','verified','overdue','disputed','refunded')),
  template_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, key)
);
CREATE INDEX payment_milestones_status_idx ON payment_milestones (org_id, status, due_date);

CREATE TABLE invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  project_id uuid NOT NULL REFERENCES projects(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  payment_milestone_id uuid REFERENCES payment_milestones(id),
  issue_date date NOT NULL,
  due_date date NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'issued' CHECK (status IN ('draft','issued','partially_paid','paid','cancelled')),
  notes text,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number)
);
CREATE INDEX invoices_project_idx ON invoices (project_id);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  project_id uuid NOT NULL REFERENCES projects(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  invoice_id uuid REFERENCES invoices(id),
  payment_milestone_id uuid REFERENCES payment_milestones(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  payment_date date NOT NULL,
  mode text NOT NULL CHECK (mode IN ('bank_transfer','upi','cheque','cash','card','gateway','other')),
  reference text,                    -- UTR / cheque no / transaction id
  bank_account text,
  receipt_file_id uuid,              -- FK added in 008
  status text NOT NULL DEFAULT 'proof_submitted' CHECK (status IN ('proof_submitted','under_verification',
    'verified','rejected','disputed','refunded','partially_refunded')),
  source text NOT NULL DEFAULT 'finance' CHECK (source IN ('finance','customer_portal','gateway','import')),
  recorded_by uuid REFERENCES users(id),
  verified_by uuid REFERENCES users(id),
  verified_at timestamptz,
  verification_notes text,
  bank_statement_ref text,
  amount_refunded numeric(14,2) NOT NULL DEFAULT 0 CHECK (amount_refunded >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number),
  CHECK (amount_refunded <= amount),
  CHECK (status NOT IN ('verified','refunded','partially_refunded') OR (verified_by IS NOT NULL AND verified_at IS NOT NULL))
);
-- Duplicate prevention: the same transaction reference cannot be recorded twice (unless rejected).
CREATE UNIQUE INDEX payments_reference_uq ON payments (org_id, mode, upper(reference))
  WHERE reference IS NOT NULL AND status <> 'rejected';
CREATE INDEX payments_project_idx ON payments (project_id, status);
CREATE INDEX payments_status_idx ON payments (org_id, status, payment_date);

CREATE OR REPLACE FUNCTION payments_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'IMMUTABLE_RECORD: payments cannot be deleted; reject or refund through approvals';
  END IF;
  IF OLD.status IN ('verified','refunded','partially_refunded') THEN
    IF (NEW.amount, NEW.payment_date, NEW.mode, NEW.reference, NEW.project_id, NEW.customer_id,
        NEW.payment_milestone_id, NEW.verified_by, NEW.verified_at, NEW.recorded_by)
       IS DISTINCT FROM
       (OLD.amount, OLD.payment_date, OLD.mode, OLD.reference, OLD.project_id, OLD.customer_id,
        OLD.payment_milestone_id, OLD.verified_by, OLD.verified_at, OLD.recorded_by) THEN
      RAISE EXCEPTION 'IMMUTABLE_RECORD: verified payment % cannot be edited; use an approved adjustment', OLD.number;
    END IF;
    IF NEW.status NOT IN ('verified','refunded','partially_refunded') THEN
      RAISE EXCEPTION 'IMMUTABLE_RECORD: verified payment % cannot return to %', OLD.number, NEW.status;
    END IF;
    IF NEW.amount_refunded < OLD.amount_refunded THEN
      RAISE EXCEPTION 'IMMUTABLE_RECORD: refunded amounts cannot decrease';
    END IF;
  END IF;
  IF OLD.status = 'rejected' AND NEW.status <> 'rejected' THEN
    RAISE EXCEPTION 'IMMUTABLE_RECORD: rejected payment proofs are final; submit a new proof';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payments_guard BEFORE UPDATE OR DELETE ON payments FOR EACH ROW EXECUTE FUNCTION payments_guard();

CREATE TABLE payment_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  payment_id uuid NOT NULL REFERENCES payments(id),
  action text NOT NULL CHECK (action IN ('start_review','verify','reject','dispute')),
  actor_id uuid NOT NULL REFERENCES users(id),
  notes text,
  bank_statement_ref text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER payment_verifications_immutable BEFORE UPDATE OR DELETE ON payment_verifications
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  payment_id uuid NOT NULL REFERENCES payments(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval','approved','rejected','processed')),
  approval_id uuid,
  processed_reference text,
  processed_at timestamptz,
  requested_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number)
);

CREATE TABLE credit_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  project_id uuid NOT NULL REFERENCES projects(id),
  invoice_id uuid REFERENCES invoices(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval','approved','rejected')),
  approval_id uuid,
  requested_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number)
);

-- Commission rules (the approved commercial agreement). Rules are versioned by
-- effective dates; entries snapshot the rule used.
CREATE TABLE commission_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  name text NOT NULL,
  partner_id uuid REFERENCES partners(id),
  product_category text,
  project_id uuid REFERENCES projects(id),
  basis text NOT NULL CHECK (basis IN ('percentage','fixed')),
  rate numeric(7,4) CHECK (rate IS NULL OR (rate >= 0 AND rate <= 100)),
  fixed_amount numeric(14,2) CHECK (fixed_amount IS NULL OR fixed_amount >= 0),
  milestone_keys text[],             -- null = every payment milestone is eligible
  amount_basis text NOT NULL DEFAULT 'gross' CHECK (amount_basis IN ('gross','net_of_tax')),
  direction text NOT NULL DEFAULT 'payable_to_partner' CHECK (direction IN ('payable_to_partner','receivable_from_partner')),
  effective_from date NOT NULL DEFAULT CURRENT_DATE,
  effective_to date,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('draft','active','inactive')),
  agreement_reference text,
  approved_by uuid REFERENCES users(id),
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((basis = 'percentage' AND rate IS NOT NULL) OR (basis = 'fixed' AND fixed_amount IS NOT NULL))
);

CREATE TABLE commission_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  project_id uuid NOT NULL REFERENCES projects(id),
  partner_id uuid NOT NULL REFERENCES partners(id),
  payment_id uuid NOT NULL REFERENCES payments(id),
  payment_milestone_id uuid REFERENCES payment_milestones(id),
  rule_id uuid REFERENCES commission_rules(id),
  rule_snapshot jsonb NOT NULL,
  calculation_basis text NOT NULL,
  eligible_amount numeric(14,2) NOT NULL CHECK (eligible_amount >= 0),
  rate numeric(7,4),
  calculated_amount numeric(14,2) NOT NULL CHECK (calculated_amount >= 0),
  adjustments_total numeric(14,2) NOT NULL DEFAULT 0,
  approved_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (approved_amount >= 0),
  paid_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  direction text NOT NULL DEFAULT 'payable_to_partner',
  status text NOT NULL CHECK (status IN ('not_eligible','pending_collection','accrued','under_review','approved',
    'partially_paid','paid','reversed','disputed')),
  submitted_by uuid REFERENCES users(id),
  submitted_at timestamptz,
  approved_by uuid REFERENCES users(id),
  approved_at timestamptz,
  approval_id uuid,
  dispute_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number),
  CHECK (paid_amount <= approved_amount)
);
-- One commission entry per verified collection per rule: prevents duplicate accrual.
CREATE UNIQUE INDEX commission_entries_payment_uq ON commission_entries (payment_id, COALESCE(rule_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX commission_entries_partner_idx ON commission_entries (org_id, partner_id, status);

CREATE OR REPLACE FUNCTION commission_entries_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'IMMUTABLE_RECORD: commission entries cannot be deleted; post an adjustment'; END IF;
  IF (NEW.payment_id, NEW.rule_id, NEW.rule_snapshot, NEW.eligible_amount, NEW.rate, NEW.calculated_amount, NEW.project_id, NEW.partner_id)
     IS DISTINCT FROM (OLD.payment_id, OLD.rule_id, OLD.rule_snapshot, OLD.eligible_amount, OLD.rate, OLD.calculated_amount, OLD.project_id, OLD.partner_id) THEN
    RAISE EXCEPTION 'IMMUTABLE_RECORD: commission calculation of % cannot be edited; post an adjustment', OLD.number;
  END IF;
  IF NEW.paid_amount < OLD.paid_amount THEN
    RAISE EXCEPTION 'IMMUTABLE_RECORD: paid commission cannot decrease';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commission_entries_guard BEFORE UPDATE OR DELETE ON commission_entries
  FOR EACH ROW EXECUTE FUNCTION commission_entries_guard();

CREATE TABLE commission_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  entry_id uuid NOT NULL REFERENCES commission_entries(id),
  kind text NOT NULL CHECK (kind IN ('correction','reversal','refund_reversal','dispute_resolution')),
  amount numeric(14,2) NOT NULL,     -- signed
  reason text NOT NULL,
  approval_id uuid,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER commission_adjustments_immutable BEFORE UPDATE OR DELETE ON commission_adjustments
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

CREATE TABLE commission_payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  number text NOT NULL,
  partner_id uuid NOT NULL REFERENCES partners(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'pending_approval' CHECK (status IN ('pending_approval','approved','rejected','paid','cancelled')),
  approval_id uuid,
  payout_reference text,
  payout_mode text,
  paid_at timestamptz,
  recorded_by uuid REFERENCES users(id),
  requested_by uuid REFERENCES users(id),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, number),
  CHECK (status <> 'paid' OR (payout_reference IS NOT NULL AND paid_at IS NOT NULL))
);
CREATE UNIQUE INDEX commission_payouts_reference_uq ON commission_payouts (org_id, upper(payout_reference)) WHERE payout_reference IS NOT NULL;

CREATE OR REPLACE FUNCTION commission_payouts_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'IMMUTABLE_RECORD: payouts cannot be deleted'; END IF;
  IF OLD.status = 'paid' THEN RAISE EXCEPTION 'IMMUTABLE_RECORD: paid payout % is final', OLD.number; END IF;
  IF NEW.amount IS DISTINCT FROM OLD.amount THEN RAISE EXCEPTION 'IMMUTABLE_RECORD: payout amount cannot change'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER commission_payouts_guard BEFORE UPDATE OR DELETE ON commission_payouts
  FOR EACH ROW EXECUTE FUNCTION commission_payouts_guard();

CREATE TABLE commission_payout_items (
  payout_id uuid NOT NULL REFERENCES commission_payouts(id),
  entry_id uuid NOT NULL REFERENCES commission_entries(id),
  org_id uuid NOT NULL REFERENCES organizations(id),
  amount numeric(14,2) NOT NULL CHECK (amount > 0),
  PRIMARY KEY (payout_id, entry_id)
);

CREATE TRIGGER payment_milestones_touch BEFORE UPDATE ON payment_milestones FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER invoices_touch BEFORE UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER payments_touch BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER commission_rules_touch BEFORE UPDATE ON commission_rules FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER commission_entries_touch BEFORE UPDATE ON commission_entries FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
CREATE TRIGGER commission_payouts_touch BEFORE UPDATE ON commission_payouts FOR EACH ROW EXECUTE FUNCTION touch_updated_at();
