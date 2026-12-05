-- AIEC Platform — 009 Row-level security
-- Layer 1 (permissive): organization isolation on every tenant table.
-- Layer 2 (restrictive): partner isolation — a partner company context only sees its own rows.
-- Layer 3 (restrictive): customer isolation — a customer portal context only sees its own rows.
-- The API runs as role aiec_app (no BYPASSRLS) with app.org_id / app.partner_id /
-- app.customer_id / app.user_id set per transaction. Application-level checks are
-- applied in addition to these policies (defence in depth).

GRANT USAGE ON SCHEMA public TO aiec_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO aiec_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO aiec_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO aiec_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aiec_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO aiec_app;
-- Audit and ledger history tables are append-only for the application role.
REVOKE UPDATE, DELETE ON audit_logs, approval_history, payment_verifications, commission_adjustments, document_versions FROM aiec_app;
REVOKE INSERT, UPDATE, DELETE ON permissions FROM aiec_app;

-- ---------------------------------------------------------------------------
-- Layer 1: organization isolation
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOR t IN
    SELECT c.table_name FROM information_schema.columns c
    JOIN information_schema.tables tb ON tb.table_name = c.table_name AND tb.table_schema = c.table_schema
    WHERE c.table_schema = 'public' AND c.column_name = 'org_id' AND tb.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I AS PERMISSIVE FOR ALL TO aiec_app USING (org_id = app_org()) WITH CHECK (org_id = app_org())', t);
  END LOOP;
END $$;

ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON organizations FOR SELECT TO aiec_app USING (id = app_org());
ALTER TABLE permissions ENABLE ROW LEVEL SECURITY;
CREATE POLICY read_all ON permissions FOR SELECT TO aiec_app USING (true);

-- ---------------------------------------------------------------------------
-- Layer 2 & 3 helpers
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app_is_internal() RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT app_partner() IS NULL AND app_customer() IS NULL $$;

-- Internal-only tables: hidden from partner and customer contexts for every command.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['leads','lead_duplicates','lead_sources','lead_stages','opportunities','opportunity_stages',
    'site_surveys','refunds','credit_notes','teams','workflow_definitions',
    'workflow_executions','integrations','integration_logs','licence_requirements','communication_templates',
    'saved_reports','products','quotation_terms','lift_specifications','spare_parts']
  LOOP
    EXECUTE format('CREATE POLICY internal_only ON %I AS RESTRICTIVE FOR ALL TO aiec_app USING (app_is_internal()) WITH CHECK (app_is_internal())', t);
  END LOOP;
END $$;

-- Roles and role permissions are readable in every context (needed to resolve the
-- caller's permissions) but only internal administrators may change them.
CREATE POLICY internal_write ON roles AS RESTRICTIVE FOR INSERT TO aiec_app WITH CHECK (app_is_internal());
CREATE POLICY internal_update ON roles AS RESTRICTIVE FOR UPDATE TO aiec_app USING (app_is_internal());
CREATE POLICY internal_delete ON roles AS RESTRICTIVE FOR DELETE TO aiec_app USING (app_is_internal());
CREATE POLICY internal_write ON role_permissions AS RESTRICTIVE FOR INSERT TO aiec_app WITH CHECK (app_is_internal());
CREATE POLICY internal_update ON role_permissions AS RESTRICTIVE FOR UPDATE TO aiec_app USING (app_is_internal());
CREATE POLICY internal_delete ON role_permissions AS RESTRICTIVE FOR DELETE TO aiec_app USING (app_is_internal());

-- Tables any context may append to (audit trail, events, jobs) but only internal users may read.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['audit_logs','domain_events','jobs','notification_deliveries']
  LOOP
    EXECUTE format('CREATE POLICY internal_read ON %I AS RESTRICTIVE FOR SELECT TO aiec_app USING (app_is_internal())', t);
    EXECUTE format('CREATE POLICY internal_update ON %I AS RESTRICTIVE FOR UPDATE TO aiec_app USING (app_is_internal())', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Partner company isolation (restrictive)
-- ---------------------------------------------------------------------------
CREATE POLICY partner_scope ON partners AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR id = app_partner()) WITH CHECK (app_partner() IS NULL OR id = app_partner());
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['partner_capabilities','partner_service_areas','partner_licences','partner_documents',
    'partner_users','partner_assignments']
  LOOP
    EXECUTE format('CREATE POLICY partner_scope ON %I AS RESTRICTIVE FOR ALL TO aiec_app USING (app_partner() IS NULL OR partner_id = app_partner()) WITH CHECK (app_partner() IS NULL OR partner_id = app_partner())', t);
  END LOOP;
  -- Commercial records and scores: partners may read their own, never write.
  FOREACH t IN ARRAY ARRAY['partner_performance','commission_entries','commission_payouts','commission_rules']
  LOOP
    EXECUTE format('CREATE POLICY partner_scope ON %I AS RESTRICTIVE FOR ALL TO aiec_app USING (app_partner() IS NULL OR partner_id = app_partner()) WITH CHECK (app_partner() IS NULL)', t);
  END LOOP;
END $$;

-- Column-level guards for partner self-service edits.
CREATE OR REPLACE FUNCTION partner_self_edit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF app_partner() IS NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'partners' THEN
    IF (NEW.stage, NEW.tier, NEW.compliance_status, NEW.agreement_status, NEW.performance_score,
        NEW.approved_by, NEW.max_active_projects, NEW.legal_name, NEW.gstin, NEW.registration_no)
       IS DISTINCT FROM (OLD.stage, OLD.tier, OLD.compliance_status, OLD.agreement_status, OLD.performance_score,
        OLD.approved_by, OLD.max_active_projects, OLD.legal_name, OLD.gstin, OLD.registration_no) THEN
      RAISE EXCEPTION 'IMMUTABLE_RECORD: partner status, tier, compliance and legal identity are controlled by AIEC';
    END IF;
  ELSIF TG_TABLE_NAME = 'partner_licences' THEN
    IF NEW.verification_status <> 'pending' OR NEW.verified_by IS NOT NULL THEN
      RAISE EXCEPTION 'IMMUTABLE_RECORD: partners cannot verify their own licences';
    END IF;
    IF TG_OP = 'UPDATE' THEN
      IF OLD.verification_status = 'verified' THEN
        RAISE EXCEPTION 'IMMUTABLE_RECORD: verified licences cannot be edited by the partner';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER partners_self_edit_guard BEFORE UPDATE ON partners FOR EACH ROW EXECUTE FUNCTION partner_self_edit_guard();
CREATE TRIGGER partner_licences_self_edit_guard BEFORE INSERT OR UPDATE ON partner_licences FOR EACH ROW EXECUTE FUNCTION partner_self_edit_guard();

CREATE POLICY partner_scope ON projects AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR partner_id = app_partner()
         OR id IN (SELECT project_id FROM partner_assignments WHERE partner_id = app_partner() AND status IN ('requested','accepted')))
  WITH CHECK (app_partner() IS NULL OR partner_id = app_partner());

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['project_milestones','project_tasks','project_team','installation_checklists','installation_evidence',
    'inspections','defects','project_issues','handover_records']
  LOOP
    EXECUTE format('CREATE POLICY partner_scope ON %I AS RESTRICTIVE FOR ALL TO aiec_app USING (app_partner() IS NULL OR project_id IN (SELECT id FROM projects WHERE partner_id = app_partner())) WITH CHECK (app_partner() IS NULL OR project_id IN (SELECT id FROM projects WHERE partner_id = app_partner()))', t);
  END LOOP;
  -- Finance records of a partner's projects are read-only for the partner.
  FOREACH t IN ARRAY ARRAY['payment_milestones','invoices','payments']
  LOOP
    EXECUTE format('CREATE POLICY partner_scope ON %I AS RESTRICTIVE FOR ALL TO aiec_app USING (app_partner() IS NULL OR project_id IN (SELECT id FROM projects WHERE partner_id = app_partner())) WITH CHECK (app_partner() IS NULL)', t);
  END LOOP;
END $$;

-- In a partner context the only project change allowed is claiming an accepted assignment.
CREATE OR REPLACE FUNCTION project_partner_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF app_partner() IS NULL THEN RETURN NEW; END IF;
  IF (to_jsonb(NEW) - 'partner_id' - 'updated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'partner_id' - 'updated_at')
     OR NOT (OLD.partner_id IS NULL AND NEW.partner_id = app_partner()) THEN
    RAISE EXCEPTION 'IMMUTABLE_RECORD: partners cannot modify project records';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER projects_partner_guard BEFORE UPDATE ON projects FOR EACH ROW EXECUTE FUNCTION project_partner_guard();

CREATE POLICY partner_scope ON corrective_actions AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR defect_id IN (SELECT id FROM defects))
  WITH CHECK (app_partner() IS NULL OR defect_id IN (SELECT id FROM defects));
CREATE POLICY partner_scope ON commission_adjustments AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR entry_id IN (SELECT id FROM commission_entries))
  WITH CHECK (app_partner() IS NULL);
CREATE POLICY partner_scope ON commission_payout_items AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR payout_id IN (SELECT id FROM commission_payouts))
  WITH CHECK (app_partner() IS NULL);

-- Quotations carry AIEC customer pricing: never visible to partners.
CREATE POLICY partner_scope ON quotations AS RESTRICTIVE FOR ALL TO aiec_app USING (app_partner() IS NULL) WITH CHECK (app_partner() IS NULL);
CREATE POLICY partner_scope ON quotation_versions AS RESTRICTIVE FOR ALL TO aiec_app USING (app_partner() IS NULL) WITH CHECK (app_partner() IS NULL);
CREATE POLICY partner_scope ON quotation_items AS RESTRICTIVE FOR ALL TO aiec_app USING (app_partner() IS NULL) WITH CHECK (app_partner() IS NULL);

CREATE POLICY partner_scope ON customers AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR id IN (SELECT customer_id FROM projects WHERE partner_id = app_partner()))
  WITH CHECK (app_partner() IS NULL);

CREATE POLICY partner_scope ON activities AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR (partner_visible AND (
    (entity_type = 'project' AND entity_id IN (SELECT id FROM projects WHERE partner_id = app_partner()))
    OR (entity_type = 'partner' AND entity_id = app_partner())
    OR (entity_type = 'service_ticket' AND entity_id IN (SELECT id FROM service_tickets)))))
  WITH CHECK (app_partner() IS NULL OR (partner_visible AND (
    (entity_type = 'project' AND entity_id IN (SELECT id FROM projects WHERE partner_id = app_partner()))
    OR (entity_type = 'partner' AND entity_id = app_partner())
    OR (entity_type = 'service_ticket' AND entity_id IN (SELECT id FROM service_tickets)))));

CREATE POLICY partner_scope ON assets AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR service_partner_id = app_partner() OR project_id IN (SELECT id FROM projects WHERE partner_id = app_partner()))
  WITH CHECK (app_partner() IS NULL);
CREATE POLICY partner_scope ON warranties AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR asset_id IN (SELECT id FROM assets)) WITH CHECK (app_partner() IS NULL);
CREATE POLICY partner_scope ON amc_contracts AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR responsible_partner_id = app_partner()) WITH CHECK (app_partner() IS NULL);
CREATE POLICY partner_scope ON service_tickets AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR assigned_partner_id = app_partner())
  WITH CHECK (app_partner() IS NULL OR assigned_partner_id = app_partner());
CREATE POLICY partner_scope ON service_visits AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR ticket_id IN (SELECT id FROM service_tickets) OR amc_id IN (SELECT id FROM amc_contracts))
  WITH CHECK (app_partner() IS NULL OR ticket_id IN (SELECT id FROM service_tickets) OR amc_id IN (SELECT id FROM amc_contracts));
CREATE POLICY partner_scope ON service_visit_parts AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR visit_id IN (SELECT id FROM service_visits))
  WITH CHECK (app_partner() IS NULL OR visit_id IN (SELECT id FROM service_visits));
CREATE POLICY partner_scope ON preventive_maintenance_schedules AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR amc_id IN (SELECT id FROM amc_contracts)) WITH CHECK (app_partner() IS NULL OR amc_id IN (SELECT id FROM amc_contracts));

CREATE POLICY partner_scope ON documents AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR partner_id = app_partner()
         OR (access_policy IN ('partner','partner_and_customer') AND project_id IN (SELECT id FROM projects WHERE partner_id = app_partner())))
  WITH CHECK (app_partner() IS NULL OR partner_id = app_partner());
CREATE POLICY partner_scope ON document_versions AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR document_id IN (SELECT id FROM documents))
  WITH CHECK (app_partner() IS NULL OR document_id IN (SELECT id FROM documents));
CREATE POLICY partner_scope ON files AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR partner_id = app_partner()
         OR id IN (SELECT file_id FROM document_versions) OR id IN (SELECT file_id FROM installation_evidence))
  WITH CHECK (app_partner() IS NULL OR partner_id = app_partner());

CREATE POLICY partner_scope ON approvals AS RESTRICTIVE FOR SELECT TO aiec_app
  USING (app_partner() IS NULL OR partner_id = app_partner());
CREATE POLICY partner_scope ON users AS RESTRICTIVE FOR SELECT TO aiec_app
  USING (app_partner() IS NULL OR partner_id = app_partner() OR (partner_id IS NULL AND customer_id IS NULL));
CREATE POLICY partner_write ON users AS RESTRICTIVE FOR UPDATE TO aiec_app
  USING (app_partner() IS NULL OR partner_id = app_partner());
CREATE POLICY partner_insert ON users AS RESTRICTIVE FOR INSERT TO aiec_app
  WITH CHECK (app_partner() IS NULL OR partner_id = app_partner());
-- A partner administrator may only grant field roles to their own company's users.
CREATE POLICY partner_scope ON user_roles AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_partner() IS NULL OR user_id IN (SELECT id FROM users WHERE partner_id = app_partner()))
  WITH CHECK (app_partner() IS NULL OR (user_id IN (SELECT id FROM users WHERE partner_id = app_partner())
              AND role_id IN (SELECT id FROM roles WHERE key IN ('technician','service_technician'))));

-- ---------------------------------------------------------------------------
-- Customer portal isolation (restrictive)
-- ---------------------------------------------------------------------------
CREATE POLICY customer_scope ON customers AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR id = app_customer()) WITH CHECK (app_customer() IS NULL);
CREATE POLICY customer_scope ON quotations AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR (customer_id = app_customer() AND status IN ('issued','accepted','rejected','expired','converted')))
  WITH CHECK (app_customer() IS NULL OR customer_id = app_customer());
CREATE POLICY customer_scope ON quotation_versions AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR (quotation_id IN (SELECT id FROM quotations) AND status IN ('issued','accepted','declined')))
  WITH CHECK (app_customer() IS NULL OR quotation_id IN (SELECT id FROM quotations));
CREATE POLICY customer_scope ON quotation_items AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR version_id IN (SELECT id FROM quotation_versions)) WITH CHECK (app_customer() IS NULL);
CREATE POLICY customer_scope ON projects AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR customer_id = app_customer()) WITH CHECK (app_customer() IS NULL);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['project_milestones','payment_milestones','invoices','handover_records']
  LOOP
    EXECUTE format('CREATE POLICY customer_scope ON %I AS RESTRICTIVE FOR ALL TO aiec_app USING (app_customer() IS NULL OR project_id IN (SELECT id FROM projects)) WITH CHECK (app_customer() IS NULL)', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['project_tasks','project_team','installation_checklists','installation_evidence','inspections',
    'defects','corrective_actions','project_issues','partner_assignments','partner_capabilities','partner_service_areas',
    'partner_licences','partner_documents','partner_users','partner_performance','commission_entries','commission_payouts',
    'commission_rules','commission_adjustments','commission_payout_items','activities','approvals','partners',
    'preventive_maintenance_schedules','service_visit_parts']
  LOOP
    EXECUTE format('CREATE POLICY customer_scope ON %I AS RESTRICTIVE FOR ALL TO aiec_app USING (app_customer() IS NULL) WITH CHECK (app_customer() IS NULL)', t);
  END LOOP;
END $$;
-- Customers may submit payment proof for their own projects; they can never verify it.
CREATE POLICY customer_scope ON payments AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR customer_id = app_customer())
  WITH CHECK (app_customer() IS NULL OR (customer_id = app_customer() AND status = 'proof_submitted' AND verified_by IS NULL
              AND project_id IN (SELECT id FROM projects)));
CREATE POLICY customer_scope ON assets AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR customer_id = app_customer()) WITH CHECK (app_customer() IS NULL);
CREATE POLICY customer_scope ON warranties AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR asset_id IN (SELECT id FROM assets)) WITH CHECK (app_customer() IS NULL);
CREATE POLICY customer_scope ON amc_contracts AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR customer_id = app_customer()) WITH CHECK (app_customer() IS NULL);
CREATE POLICY customer_scope ON service_tickets AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR customer_id = app_customer())
  WITH CHECK (app_customer() IS NULL OR (customer_id = app_customer() AND asset_id IN (SELECT id FROM assets)));
CREATE POLICY customer_scope ON service_visits AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR asset_id IN (SELECT id FROM assets)) WITH CHECK (app_customer() IS NULL);
CREATE POLICY customer_scope ON documents AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR (access_policy IN ('customer','partner_and_customer')
         AND (customer_id = app_customer() OR project_id IN (SELECT id FROM projects))))
  WITH CHECK (app_customer() IS NULL OR customer_id = app_customer());
CREATE POLICY customer_scope ON document_versions AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR document_id IN (SELECT id FROM documents))
  WITH CHECK (app_customer() IS NULL OR document_id IN (SELECT id FROM documents));
CREATE POLICY customer_scope ON files AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR customer_id = app_customer()
         OR id IN (SELECT file_id FROM document_versions) OR id IN (SELECT receipt_file_id FROM payments))
  WITH CHECK (app_customer() IS NULL OR customer_id = app_customer());
CREATE POLICY customer_scope ON users AS RESTRICTIVE FOR SELECT TO aiec_app
  USING (app_customer() IS NULL OR id = app_user() OR (partner_id IS NULL AND customer_id IS NULL));
CREATE POLICY customer_write ON users AS RESTRICTIVE FOR UPDATE TO aiec_app
  USING (app_customer() IS NULL OR id = app_user());
CREATE POLICY customer_insert ON users AS RESTRICTIVE FOR INSERT TO aiec_app WITH CHECK (app_customer() IS NULL);
CREATE POLICY customer_scope ON user_roles AS RESTRICTIVE FOR ALL TO aiec_app
  USING (app_customer() IS NULL OR user_id = app_user()) WITH CHECK (app_customer() IS NULL);

-- Personal tables: a user sees only their own rows (internal admins included).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_favorites','recent_views','notification_preferences']
  LOOP
    EXECUTE format('CREATE POLICY own_rows ON %I AS RESTRICTIVE FOR ALL TO aiec_app USING (user_id = app_user()) WITH CHECK (user_id = app_user())', t);
  END LOOP;
END $$;
CREATE POLICY own_rows ON saved_views AS RESTRICTIVE FOR ALL TO aiec_app
  USING (user_id = app_user() OR shared) WITH CHECK (user_id = app_user());
CREATE POLICY own_rows_read ON notifications AS RESTRICTIVE FOR SELECT TO aiec_app USING (user_id = app_user());
CREATE POLICY own_rows_update ON notifications AS RESTRICTIVE FOR UPDATE TO aiec_app USING (user_id = app_user());
CREATE POLICY own_rows ON sessions AS RESTRICTIVE FOR ALL TO aiec_app USING (user_id = app_user() OR app_is_internal()) WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- Privileged entry points (SECURITY DEFINER, fixed search_path). These are the
-- only cross-tenant reads: authentication lookups and the background scheduler.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION auth_lookup_user(p_email text)
RETURNS TABLE (id uuid, org_id uuid, email text, name text, password_hash text, status text, mfa_enabled boolean,
               mfa_secret_enc text, failed_logins int, locked_until timestamptz, partner_id uuid, customer_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT u.id, u.org_id, u.email, u.name, u.password_hash, u.status, u.mfa_enabled, u.mfa_secret_enc,
         u.failed_logins, u.locked_until, u.partner_id, u.customer_id
  FROM users u WHERE lower(u.email) = lower(p_email)
$$;

CREATE OR REPLACE FUNCTION auth_lookup_session(p_token_hash text)
RETURNS TABLE (session_id uuid, user_id uuid, org_id uuid, mfa_pending boolean, expires_at timestamptz,
               user_status text, partner_id uuid, customer_id uuid, email text, name text,
               roles text[], permissions text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.id, s.user_id, s.org_id, s.mfa_pending, s.expires_at, u.status, u.partner_id, u.customer_id, u.email, u.name,
    COALESCE((SELECT array_agg(DISTINCT r.key) FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id), '{}'),
    COALESCE((SELECT array_agg(DISTINCT rp.permission_key) FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id WHERE ur.user_id = u.id), '{}')
  FROM sessions s JOIN users u ON u.id = s.user_id
  WHERE s.token_hash = p_token_hash AND s.revoked_at IS NULL AND s.expires_at > now()
$$;

CREATE OR REPLACE FUNCTION system_list_orgs() RETURNS TABLE (id uuid, code text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$ SELECT id, code FROM organizations $$;

CREATE OR REPLACE FUNCTION system_claim_jobs(p_limit int)
RETURNS SETOF jobs LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  UPDATE jobs SET status = 'running', locked_at = now(), attempts = attempts + 1
  WHERE id IN (SELECT id FROM jobs WHERE status = 'pending' AND run_at <= now()
               ORDER BY run_at FOR UPDATE SKIP LOCKED LIMIT p_limit)
  RETURNING *
$$;

CREATE OR REPLACE FUNCTION system_pending_events(p_limit int)
RETURNS TABLE (id uuid, org_id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT id, org_id FROM domain_events WHERE processed_at IS NULL ORDER BY created_at LIMIT p_limit
$$;

REVOKE ALL ON FUNCTION auth_lookup_user(text), auth_lookup_session(text), system_list_orgs(),
  system_claim_jobs(int), system_pending_events(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_lookup_user(text), auth_lookup_session(text), system_list_orgs(),
  system_claim_jobs(int), system_pending_events(int) TO aiec_app;

-- ---------------------------------------------------------------------------
-- Defence in depth for field records a partner can write: approvals, inspection
-- results and defect closure stay with AIEC even if an API check were bypassed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION partner_field_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF app_partner() IS NULL THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME = 'project_milestones' THEN
    IF TG_OP = 'INSERT' THEN RAISE EXCEPTION 'IMMUTABLE_RECORD: milestones are generated by AIEC'; END IF;
    IF (NEW.status = 'approved' AND OLD.status <> 'approved')
       OR (NEW.approved_by, NEW.approved_at) IS DISTINCT FROM (OLD.approved_by, OLD.approved_at)
       OR OLD.status = 'approved' THEN
      RAISE EXCEPTION 'IMMUTABLE_RECORD: milestone approval is controlled by AIEC';
    END IF;
  ELSIF TG_TABLE_NAME = 'inspections' THEN
    RAISE EXCEPTION 'IMMUTABLE_RECORD: inspections are recorded by AIEC quality inspectors';
  ELSIF TG_TABLE_NAME = 'defects' THEN
    IF TG_OP = 'INSERT' OR NOT (OLD.status = 'open' AND NEW.status = 'rectified')
       OR (NEW.classification, NEW.description, NEW.inspection_id) IS DISTINCT FROM (OLD.classification, OLD.description, OLD.inspection_id) THEN
      RAISE EXCEPTION 'IMMUTABLE_RECORD: partners may only mark defects as rectified';
    END IF;
  ELSIF TG_TABLE_NAME = 'corrective_actions' THEN
    IF TG_OP = 'UPDATE' AND (NEW.status = 'verified' OR OLD.status <> 'open') THEN
      RAISE EXCEPTION 'IMMUTABLE_RECORD: corrective actions are verified by AIEC';
    END IF;
  ELSIF TG_TABLE_NAME = 'handover_records' THEN
    RAISE EXCEPTION 'IMMUTABLE_RECORD: handover is recorded by AIEC';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER project_milestones_partner_guard BEFORE INSERT OR UPDATE ON project_milestones FOR EACH ROW EXECUTE FUNCTION partner_field_guard();
CREATE TRIGGER inspections_partner_guard BEFORE INSERT OR UPDATE OR DELETE ON inspections FOR EACH ROW EXECUTE FUNCTION partner_field_guard();
CREATE TRIGGER defects_partner_guard BEFORE INSERT OR UPDATE OR DELETE ON defects FOR EACH ROW EXECUTE FUNCTION partner_field_guard();
CREATE TRIGGER corrective_actions_partner_guard BEFORE UPDATE ON corrective_actions FOR EACH ROW EXECUTE FUNCTION partner_field_guard();
CREATE TRIGGER handover_records_partner_guard BEFORE INSERT OR UPDATE OR DELETE ON handover_records FOR EACH ROW EXECUTE FUNCTION partner_field_guard();

-- Configuration is readable in every context (business rules apply to partner and
-- customer actions too) but only internal administrators may change it.
CREATE POLICY internal_write ON system_settings AS RESTRICTIVE FOR INSERT TO aiec_app WITH CHECK (app_is_internal());
CREATE POLICY internal_update ON system_settings AS RESTRICTIVE FOR UPDATE TO aiec_app USING (app_is_internal());
CREATE POLICY internal_delete ON system_settings AS RESTRICTIVE FOR DELETE TO aiec_app USING (app_is_internal());
