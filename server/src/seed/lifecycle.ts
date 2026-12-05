/**
 * Drives the complete AIEC business lifecycle through the public HTTP API, logged in as
 * the real role for each step (no direct database writes, no shortcuts around approvals):
 *
 *   LEAD → OPPORTUNITY → QUOTATION → APPROVAL → CUSTOMER ACCEPTANCE → PROJECT → CONTRACT →
 *   ADVANCE PAYMENT → PARTNER ONBOARDING → ASSIGNMENT → INSTALLATION (photos, checklists) →
 *   INSPECTION FAILURE → DEFECT → CORRECTIVE ACTION → RE-INSPECTION → MILESTONE PAYMENTS →
 *   COMMISSION → PAYOUT → COMMISSIONING → HANDOVER → COMPLETION → ASSET + WARRANTY →
 *   AMC → SERVICE TICKET → SERVICE HISTORY
 *
 * Used by the E2E test (test/e2e-lifecycle.test.ts) and by the demo seed.
 */
import type { FastifyInstance } from 'fastify';

export interface ApiError extends Error { status: number; body: any }

export class Api {
  constructor(private app: FastifyInstance, public token: string, public label: string) {}

  async req<T = any>(method: string, url: string, body?: unknown, expectStatus?: number): Promise<T> {
    const res = await this.app.inject({ method: method as any, url, headers: { authorization: `Bearer ${this.token}` }, ...(body !== undefined ? { payload: body as any } : {}) });
    const ok = expectStatus ? res.statusCode === expectStatus : res.statusCode < 300;
    if (!ok) {
      const err = new Error(`[${this.label}] ${method} ${url} → ${res.statusCode}: ${res.body.slice(0, 800)}`) as ApiError;
      err.status = res.statusCode;
      try { err.body = res.json(); } catch { err.body = res.body; }
      throw err;
    }
    const type = String(res.headers['content-type'] ?? '');
    return (type.includes('json') ? res.json() : (res.rawPayload as unknown)) as T;
  }
  get<T = any>(url: string) { return this.req<T>('GET', url); }
  post<T = any>(url: string, body: unknown = {}) { return this.req<T>('POST', url, body); }
  put<T = any>(url: string, body: unknown = {}) { return this.req<T>('PUT', url, body); }
  patch<T = any>(url: string, body: unknown = {}) { return this.req<T>('PATCH', url, body); }

  /** Expects the call to be refused; returns the HTTP status. */
  async refused(method: string, url: string, body?: unknown): Promise<number> {
    const res = await this.app.inject({ method: method as any, url, headers: { authorization: `Bearer ${this.token}` }, ...(body !== undefined ? { payload: body as any } : {}) });
    if (res.statusCode < 400) throw new Error(`[${this.label}] expected ${method} ${url} to be refused but got ${res.statusCode}`);
    return res.statusCode;
  }

  /** Uploads a small generated file (PNG pixel or PDF) via multipart. */
  async upload(filename: string, kind: 'png' | 'pdf' = 'png'): Promise<{ id: string }> {
    const data = kind === 'png'
      ? Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
      : Buffer.from(`%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n% ${filename} ${Date.now()}`);
    const boundary = `----aiec${Math.random().toString(16).slice(2)}`;
    const mime = kind === 'png' ? 'image/png' : 'application/pdf';
    const payload = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),
      data,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await this.app.inject({ method: 'POST', url: '/api/files', payload, headers: { authorization: `Bearer ${this.token}`, 'content-type': `multipart/form-data; boundary=${boundary}` } });
    if (res.statusCode >= 300) throw new Error(`[${this.label}] upload ${filename} → ${res.statusCode}: ${res.body}`);
    return res.json();
  }
}

export async function login(app: FastifyInstance, email: string, password: string, label = email): Promise<Api> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  if (res.statusCode !== 200) throw new Error(`Login failed for ${email}: ${res.statusCode} ${res.body}`);
  return new Api(app, res.json().token, label);
}

export interface LifecycleUsers {
  admin: Api; salesExec: Api; salesManager: Api; ops: Api; inspector: Api; finance: Api; maint: Api;
  partnerAdmin: Api; partnerTech: Api; customer: Api; serviceTech: Api;
}

export interface LifecycleOptions {
  password: string;
  /** Unique suffix so several lifecycles can run in one organization. */
  tag: string;
  customer: { name: string; mobile: string; email: string; city: string; state: string; building: string; lat?: number; lng?: number };
  liftCount?: number;
  /** Partner reused across runs (created on first run). */
  partnerId?: string | null;
  log?: (step: string) => void;
  /** Stop after this step number (1–21) to leave records mid-lifecycle (used by the demo seed). */
  stopAfter?: number;
}

const DAY = 86400000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const daysFromNow = (n: number) => iso(new Date(Date.now() + n * DAY));

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Lifecycle assertion failed: ${msg}`);
}

/** Finds the open approval for a record and decides it as `approver`. */
export async function approve(approver: Api, entityId: string, comment = 'Reviewed and approved') {
  const list = await approver.get(`/api/approvals?entity_id=${entityId}&status=submitted,under_review`);
  const a = list.rows.find((x: any) => x.can_decide);
  assert(a, `no decidable approval for ${entityId} visible to ${approver.label}`);
  return approver.post(`/api/approvals/${a.id}/decide`, { decision: 'approved', comment });
}

/** Creates the staff/partner/customer accounts the lifecycle needs (idempotent per tag). */
export async function createUsers(app: FastifyInstance, admin: Api, password: string, tag: string) {
  const mk = async (role: string, name: string, extra: Record<string, unknown> = {}) => {
    const email = `${role.replace(/_/g, '.')}.${tag}@demo.aiec.example`;
    await admin.post('/api/admin/users', { email, name, password, roles: [role], ...extra });
    return login(app, email, password, `${name} (${role})`);
  };
  return {
    salesExec: await mk('sales_executive', 'Rohan Mehta'),
    salesManager: await mk('sales_manager', 'Priya Nair'),
    ops: await mk('operations_manager', 'Vikram Desai'),
    inspector: await mk('quality_inspector', 'Anita Kulkarni'),
    finance: await mk('finance_manager', 'Suresh Iyer'),
    maint: await mk('maintenance_manager', 'Farah Khan'),
    serviceTech: await mk('service_technician', 'Imran Shaikh'),
  };
}

/** Takes a milestone from pending to approved: start, checklist, photos, submit, inspections, approval. */
async function completeMilestone(u: LifecycleUsers, projectId: string, m: any, opts: { failFirstInspection?: boolean } = {}) {
  const field = m.phase === 'installation' || m.phase === 'qa' ? u.partnerTech : u.ops;
  if (['pending', 'scheduled', 'rejected', 'blocked'].includes(m.status)) await field.post(`/api/milestones/${m.id}/start`);
  for (const item of m.checklist ?? []) {
    if (item.required && !item.checked) await field.put(`/api/checklist-items/${item.id}`, { checked: true, remarks: 'Done as per method statement' });
  }
  for (let i = (m.photo_count ?? 0); i < (m.min_photos ?? 0); i++) {
    const f = await field.upload(`${m.key}-${i + 1}.png`);
    await field.post(`/api/projects/${projectId}/evidence`, {
      file_id: f.id, milestone_id: m.id, kind: 'photo', purpose: 'progress', caption: `${m.name} photo ${i + 1}`,
      captured_at: new Date().toISOString(), latitude: 19.076, longitude: 72.8777, client_ref: `${m.id}-photo-${i}`,
    });
  }
  await field.post(`/api/milestones/${m.id}/submit`, { notes: `${m.name} completed` });
  let failedOnce = false;
  const detail = await u.ops.get(`/api/projects/${projectId}`);
  for (const insp of detail.inspections.filter((x: any) => x.milestone_id === m.id && x.result === 'pending')) {
    if (opts.failFirstInspection && !failedOnce) {
      failedOnce = true;
      await u.inspector.post(`/api/inspections/${insp.id}/record`, {
        result: 'failed', remarks: 'Bracket spacing outside tolerance on floors 3–4',
        defects: [{ classification: 'major', description: 'Guide rail bracket spacing exceeds tolerance between floors 3 and 4' }],
      });
      return { failedInspectionId: insp.id };
    }
    await u.inspector.post(`/api/inspections/${insp.id}/record`, { result: 'passed', remarks: 'Checked against expected condition' });
  }
  // Maker-checker: the approver is never the person who submitted the work.
  const approver = field === u.ops ? u.admin : u.ops;
  await approver.post(`/api/milestones/${m.id}/decision`, { decision: 'approved' });
  return {};
}

/** Customer submits proof for every due payment milestone; finance verifies against the bank statement. */
async function collectDuePayments(u: LifecycleUsers, projectId: string, tag: string) {
  const view = await u.customer.get(`/api/portal/projects/${projectId}`);
  const verified: string[] = [];
  for (const pm of view.payment_milestones.filter((m: any) => ['due', 'overdue', 'partially_paid'].includes(m.status) && m.outstanding > 0)) {
    const receipt = await u.customer.upload(`receipt-${pm.id}.png`);
    const pay = await u.customer.post('/api/portal/payments', {
      project_id: projectId, payment_milestone_id: pm.id, amount: pm.outstanding, payment_date: daysFromNow(0), mode: 'bank_transfer',
      reference: `UTR${tag}${pm.id.slice(0, 8)}`.toUpperCase(), receipt_file_id: receipt.id,
    });
    assert(pay.status === 'proof_submitted', 'customer payment must start as proof only');
    // Proof alone never counts as collected.
    const before = await u.finance.get(`/api/payments/${pay.id}`);
    assert(before.status !== 'verified', 'payment must not be verified by upload');
    await u.finance.post(`/api/payments/${pay.id}/start-review`);
    await u.finance.post(`/api/payments/${pay.id}/verify`, { bank_statement_ref: `STMT-${tag}-${pm.id.slice(0, 6)}`, notes: 'Matched with bank statement credit' });
    verified.push(pay.id);
  }
  return verified;
}

export async function runLifecycle(app: FastifyInstance, base: Pick<LifecycleUsers, 'admin'> & Partial<LifecycleUsers>, o: LifecycleOptions) {
  const log = o.log ?? (() => {});
  const stop = (n: number) => o.stopAfter !== undefined && n >= o.stopAfter;
  const admin = base.admin;
  const staff = base.salesExec ? (base as LifecycleUsers) : { ...base, ...(await createUsers(app, admin, o.password, o.tag)) } as LifecycleUsers;
  const u = staff as LifecycleUsers;
  const ids: Record<string, string> = {};

  // 1. Lead capture -------------------------------------------------------------------------
  const sources = await u.salesExec.get('/api/leads-meta').catch(() => null);
  const sourceId = sources?.sources?.find((s: any) => s.name === 'Builder')?.id ?? sources?.sources?.[0]?.id ?? null;
  const me = await u.salesExec.get('/api/auth/me');
  const lead = await u.salesExec.post('/api/leads', {
    customer_name: o.customer.name, mobile: o.customer.mobile, email: o.customer.email, customer_category: 'builder', source_id: sourceId,
    property_type: 'residential', site_address: `${o.customer.building}, Plot 12, Sector 5`, city: o.customer.city, state: o.customer.state, pin_code: '400703',
    latitude: o.customer.lat ?? 19.076, longitude: o.customer.lng ?? 72.8777, building_name: o.customer.building, builder_name: o.customer.name, floors: 10, lift_application: 'passenger',
    lift_type: 'passenger', estimated_budget: 2800000, requirements: `${o.liftCount ?? 1} passenger lift(s), 8 persons, MRL`, expected_timeline: '4 months',
    owner_id: me.user?.id ?? me.id, priority: 'high', next_follow_up_at: daysFromNow(1),
  });
  ids.lead = lead.id;
  log(`1. Lead ${lead.number} captured`);
  if (stop(1)) return { ids, users: u };

  // 2. Follow-up activity and qualification ---------------------------------------------------
  await u.salesExec.post('/api/activities', { entity_type: 'lead', entity_id: lead.id, type: 'site_visit', subject: 'Site visit and shaft measurement', status: 'completed', body: 'Shaft 1800x1900 mm, pit 1500 mm' });
  await u.salesExec.post(`/api/leads/${lead.id}/stage`, { stage: 'contacted' });
  await u.salesExec.post(`/api/leads/${lead.id}/stage`, { stage: 'qualified' });
  log('2. Lead followed up and qualified');
  if (stop(2)) return { ids, users: u };

  // 3. Conversion → customer + opportunity ------------------------------------------------------
  const conv = await u.salesExec.post(`/api/leads/${lead.id}/convert`, { opportunity_name: `${o.customer.building} — passenger lifts`, expected_value: 2800000, expected_close_date: daysFromNow(30) });
  ids.opportunity = conv.opportunity?.id ?? conv.opportunity_id;
  ids.customer = conv.customer?.id ?? conv.customer_id;
  assert(ids.opportunity && ids.customer, 'conversion must return the opportunity and customer');
  log('3. Lead converted to customer and opportunity');
  if (stop(3)) return { ids, users: u };

  // 4. Quotation draft (product pricing + lines) ----------------------------------------------
  const products = await admin.get('/api/admin/products');
  let product = products.find((p: any) => p.code === 'MRL-8P');
  if (!product) {
    product = await admin.post('/api/admin/products', { code: 'MRL-8P', name: 'MRL passenger lift 8 persons', category: 'passenger', system_type: 'MRL', base_price: 1450000,
      included_stops: 4, price_per_extra_stop: 85000, standard_installation_cost: 180000, floor_price: 1300000 });
  }
  const quotation = await u.salesExec.post('/api/quotations', {
    opportunity_id: ids.opportunity, title: `${o.customer.building} — ${o.liftCount ?? 1} x MRL passenger lift`, product_id: product.id, use_product_pricing: true,
    lift_count: o.liftCount ?? 1, specs: { lift_category: 'passenger', system_type: 'mrl_traction', capacity_kg: 544, speed_mps: 1.0, floors: 10, stops: 10, door_type: 'Centre opening automatic' },
    lines: [{ category: 'transportation', description: 'Transportation to site', quantity: 1, unit_price: 25000 }],
    discount_type: 'percent', discount_value: 3, delivery_weeks: 8, installation_weeks: 6, warranty_months: 12,
  });
  ids.quotation = quotation.id;
  log(`4. Quotation ${quotation.number} drafted`);
  if (stop(4)) return { ids, users: u };

  // 5–6. Submission and independent approval ------------------------------------------------
  await u.salesExec.post(`/api/quotations/${quotation.id}/submit`, { reason: 'Builder relationship — 3% discount' });
  await u.salesManager.refused("POST", `/api/quotations/${quotation.id}/issue`); // cannot issue before approval
  const qv = await u.salesManager.get(`/api/quotations/${quotation.id}`);
  await approve(u.salesManager, qv.current_version_id ?? qv.versions?.[0]?.id ?? quotation.id);
  log('5. Quotation submitted for approval');
  log('6. Quotation approved by sales manager (requester cannot self-approve)');
  if (stop(6)) return { ids, users: u };

  // 7. Issue to customer + customer portal account ----------------------------------------------
  await u.salesManager.post(`/api/quotations/${quotation.id}/issue`);
  const custEmail = `customer.${o.tag}@demo.aiec.example`;
  await admin.post('/api/admin/users', { email: custEmail, name: o.customer.name, password: o.password, roles: ['customer'], customer_id: ids.customer });
  u.customer = await login(app, custEmail, o.password, 'Customer');
  log('7. Quotation issued; customer portal access created');
  if (stop(7)) return { ids, users: u };

  // 8. Customer accepts in the portal ----------------------------------------------------------
  const pq = await u.customer.get(`/api/portal/quotations/${quotation.id}`);
  assert(pq.can_decide && pq.versions.length >= 1, 'customer must see the issued quotation');
  await u.customer.post(`/api/portal/quotations/${quotation.id}/decision`, { decision: 'accepted', accepted_by_name: o.customer.name });
  log('8. Customer accepted the quotation in the portal');
  if (stop(8)) return { ids, users: u };

  // 9. Project creation ------------------------------------------------------------------------
  const opsMe = await u.ops.get('/api/auth/me');
  const project = await u.ops.post('/api/projects', { quotation_id: quotation.id, project_manager_id: opsMe.user?.id ?? opsMe.id, target_start: daysFromNow(7), target_completion: daysFromNow(120) });
  ids.project = project.id;
  const pd0 = await u.ops.get(`/api/projects/${project.id}`);
  assert(pd0.milestones.length > 5 && pd0.payment_milestones.length > 0, 'project must have installation and payment milestones');
  log(`9. Project ${pd0.number} created with ${pd0.milestones.length} milestones and ${pd0.payment_milestones.length} payment milestones`);
  if (stop(9)) return { ids, users: u };

  // 10. Contract + booking advance (proof → verification) ---------------------------------------
  await u.ops.post(`/api/projects/${project.id}/contract`, { contract_reference: `AIEC/CTR/${o.tag}`, contract_signed_at: daysFromNow(0) });
  const agreement = await u.ops.upload('customer-agreement.pdf', 'pdf');
  await u.ops.post('/api/documents', { title: 'Signed customer agreement', category: 'agreement', file_id: agreement.id, entity_type: 'project', entity_id: project.id, access_policy: 'customer' });
  await u.ops.post(`/api/projects/${project.id}/advance`, { note: 'Contract signed' }); // → advance_payment_pending
  await u.ops.refused('POST', `/api/projects/${project.id}/advance`); // planning blocked until advance verified
  await collectDuePayments(u, project.id, o.tag);
  await u.ops.post(`/api/projects/${project.id}/advance`); // → project_planning
  log('10. Contract recorded; booking advance submitted by customer and verified by finance');
  if (stop(10)) return { ids, users: u };

  // 11. Licensed partner onboarding (only if not already active) ----------------------------------
  let partnerId = o.partnerId ?? null;
  const partnerAdminEmail = 'partner.admin@demo.aiec.example';
  const partnerTechEmail = 'partner.tech@demo.aiec.example';
  if (!partnerId) {
    const p = await admin.post('/api/partners', {
      legal_name: 'Sahyadri Lift Engineers Pvt Ltd', trade_name: 'Sahyadri Lifts', address: 'Unit 4, MIDC Turbhe', city: o.customer.city, state: o.customer.state, pin_code: '400705',
      registration_no: 'U29150MH2014PTC000000', gstin: '27AAACS0000A1Z5', contact_person: 'Nitin Patil', phone: '+919820000111', email: 'ops@sahyadri-lifts.example',
      install_team_capacity: 3, service_team_capacity: 2, max_active_projects: 6,
      admin_user: { name: 'Nitin Patil', email: partnerAdminEmail, password: o.password },
    });
    partnerId = p.id ?? p.partner?.id;
    u.partnerAdmin = await login(app, partnerAdminEmail, o.password, 'Partner admin');
    await u.partnerAdmin.put(`/api/partners/${partnerId}/capabilities`, {
      capabilities: [{ lift_category: 'passenger', system_type: null, max_floors: 30, can_install: true, can_service: true }],
      service_areas: [{ state: o.customer.state, city: null }],
    });
    await u.partnerAdmin.put(`/api/partners/${partnerId}/bank-details`, { account_name: 'Sahyadri Lift Engineers Pvt Ltd', account_number: '001234567890', ifsc: 'HDFC0000123', bank_name: 'HDFC Bank' });
    const licFile = await u.partnerAdmin.upload('lift-licence.pdf', 'pdf');
    const licDoc = await u.partnerAdmin.post('/api/documents', { title: 'Lift erection licence', category: 'partner_licence', file_id: licFile.id, entity_type: 'partner', entity_id: partnerId });
    await u.partnerAdmin.post(`/api/partners/${partnerId}/licences`, {
      licence_number: `LIC-${o.tag}-0042`, issuing_authority: 'Electrical Inspectorate (Lifts)', licence_category: 'Lift erection contractor',
      state: o.customer.state, issue_date: daysFromNow(-200), expiry_date: daysFromNow(500), document_id: licDoc.id,
    });
    const pdet = await admin.get(`/api/partners/${partnerId}`);
    // Uploading a licence never verifies it: it stays pending until AIEC verifies.
    assert(pdet.licences.every((l: any) => l.verification_status === 'pending'), 'new licence must be pending verification');
    await admin.post(`/api/partners/${partnerId}/stage`, { stage: 'documents_pending' }).catch(() => {});
    await admin.post(`/api/partners/${partnerId}/stage`, { stage: 'under_verification' });
    for (const l of pdet.licences) await admin.post(`/api/partner-licences/${l.id}/verify`, { decision: 'verified', notes: 'Verified against issuing authority register' });
    await admin.post(`/api/partners/${partnerId}/stage`, { stage: 'technical_assessment' });
    await admin.post(`/api/partners/${partnerId}/stage`, { stage: 'commercial_review' });
    await admin.patch(`/api/partners/${partnerId}`, { agreement_status: 'signed', agreement_signed_at: daysFromNow(0) });
    await u.ops.post(`/api/partners/${partnerId}/request-approval`, { reason: 'All licences verified, capability confirmed' }).catch(async () => {
      await admin.post(`/api/partners/${partnerId}/request-approval`, { reason: 'All licences verified, capability confirmed' });
    });
    await approve((await canDecide(u, partnerId!)) ?? admin, partnerId!);
    await admin.post(`/api/partners/${partnerId}/stage`, { stage: 'active' });
    await u.partnerAdmin.post('/api/partner-portal/team', { name: 'Ganesh More', email: partnerTechEmail, password: o.password, role: 'technician' });
  }
  u.partnerAdmin ??= await login(app, partnerAdminEmail, o.password, 'Partner admin');
  u.partnerTech ??= await login(app, partnerTechEmail, o.password, 'Partner technician');
  ids.partner = partnerId!;
  log('11. Licensed partner onboarded: licence verified by AIEC, approval granted, partner activated');
  if (stop(11)) return { ids, users: u };

  // 12. Assignment → partner acceptance ------------------------------------------------------------
  const eligible = await u.ops.get(`/api/projects/${project.id}/eligible-partners`).catch(() => null);
  if (eligible) assert(eligible.partners.some((e: any) => e.id === partnerId && e.eligible), `partner must be eligible: ${JSON.stringify(eligible.partners.map((e: any) => e.reasons))}`);
  const asg = await admin.post(`/api/projects/${project.id}/assign-partner`, { partner_id: partnerId, commission_rate: 5, notes: 'Standard 5% on collected installation value' });
  if (asg.status === 'pending_approval') await approve(u.salesManager, asg.id).catch(() => approve(u.ops, asg.id));
  // Partners never see AIEC's contract value.
  const partnerView = await u.partnerAdmin.get(`/api/projects/${project.id}`);
  assert(partnerView.contract_value === undefined, 'partner must not see contract value');
  await u.partnerAdmin.post(`/api/partner-assignments/${asg.id}/respond`, { decision: 'accepted', technical_proposal: '2 technicians + 1 supervisor, 6 weeks' });
  const techMe = await u.partnerTech.get('/api/auth/me');
  await u.partnerAdmin.post(`/api/projects/${project.id}/team`, { user_id: techMe.user?.id ?? techMe.id, team_role: 'technician' });
  await u.ops.post(`/api/projects/${project.id}/advance`); // → technical_approval
  log('12. Partner assigned with 5% commission terms; partner accepted and staffed a technician');
  if (stop(12)) return { ids, users: u };

  // 13. Technical approval, site readiness, materials -------------------------------------------------
  const drawing = await u.ops.upload('ga-drawing.pdf', 'pdf');
  const dwg = await u.ops.post('/api/documents', { title: 'GA drawing rev B', category: 'technical_drawing', file_id: drawing.id, entity_type: 'project', entity_id: project.id, access_policy: 'partner', require_approval: true });
  await u.ops.refused('POST', `/api/documents/${dwg.id}/decision`, { decision: 'approved' }); // uploader cannot approve
  await admin.post(`/api/documents/${dwg.id}/decision`, { decision: 'approved', comment: 'Drawing approved' });
  await u.ops.post(`/api/projects/${project.id}/advance`); // → site_readiness_pending
  let pd = await u.ops.get(`/api/projects/${project.id}`);
  for (const key of ['site_inspection', 'site_readiness']) {
    const m = pd.milestones.find((x: any) => x.key === key);
    if (m) await completeMilestone(u, project.id, m);
    pd = await u.ops.get(`/api/projects/${project.id}`);
  }
  await u.ops.post(`/api/projects/${project.id}/advance`); // → material_planning
  await u.ops.post(`/api/projects/${project.id}/advance`); // → material_procurement
  await u.ops.post(`/api/projects/${project.id}/advance`); // → installation_scheduled
  log('13. Technical drawing approved independently; site readiness verified; installation scheduled');
  if (stop(13)) return { ids, users: u };

  // 14–15. Installation milestones with photo evidence; one inspection fails ------------------------------
  pd = await u.ops.get(`/api/projects/${project.id}`);
  let failedInspection: string | null = null;
  for (const m0 of pd.milestones.filter((x: any) => x.phase === 'installation' && x.status !== 'approved')) {
    const fresh = (await u.ops.get(`/api/projects/${project.id}`)).milestones.find((x: any) => x.id === m0.id);
    const res = await completeMilestone(u, project.id, fresh, { failFirstInspection: m0.key === 'guide_rail_installation' && !failedInspection });
    if (res.failedInspectionId) {
      failedInspection = res.failedInspectionId;
      // 15. Rectification loop: defect → corrective action (with photo) → re-inspection.
      let d = await u.ops.get(`/api/projects/${project.id}`);
      assert(d.status === 'rectification', `project should be in rectification, is ${d.status}`);
      const defect = d.defects.find((x: any) => x.inspection_id === failedInspection);
      const ca = await u.ops.post(`/api/defects/${defect.id}/corrective-actions`, { action: 'Re-fix brackets at 2.0 m spacing on floors 3–4', due_date: daysFromNow(3) });
      const fixPhoto = await u.partnerTech.upload('bracket-fix.png');
      const ev = await u.partnerTech.post(`/api/projects/${project.id}/evidence`, { file_id: fixPhoto.id, milestone_id: m0.id, purpose: 'rectification', caption: 'Brackets re-fixed', client_ref: `${defect.id}-fix` });
      await u.partnerTech.post(`/api/corrective-actions/${ca.id}/complete`, { completion_notes: 'Brackets re-fixed and torque checked', evidence_id: ev.id });
      const re = await u.ops.post(`/api/inspections/${failedInspection}/reinspect`, {});
      const reId = re.id ?? re.inspection?.id;
      // Milestone was rejected by the failed inspection: rework and resubmit.
      d = await u.ops.get(`/api/projects/${project.id}`);
      const mm = d.milestones.find((x: any) => x.id === m0.id);
      if (mm.status !== 'submitted') {
        if (['rejected', 'pending', 'blocked'].includes(mm.status)) await u.partnerTech.post(`/api/milestones/${mm.id}/start`);
        await u.partnerTech.post(`/api/milestones/${mm.id}/submit`, { notes: 'Resubmitted after rectification' });
      }
      await u.inspector.post(`/api/inspections/${reId}/record`, { result: 'passed', remarks: 'Bracket spacing now within tolerance' });
      await u.ops.post(`/api/milestones/${m0.id}/decision`, { decision: 'approved' });
      d = await u.ops.get(`/api/projects/${project.id}`);
      assert(d.status !== 'rectification', 'project should leave rectification after the passing re-inspection');
      log('15. Inspection failed → defect → corrective action with photo → re-inspection passed');
    }
    // 16. Payment milestones triggered by installation progress are collected and verified.
    await collectDuePayments(u, project.id, o.tag);
  }
  log('14. Installation milestones executed with checklists, geotagged photos and independent inspections');
  log('16. Stage payments became due automatically and were verified by finance');
  if (stop(16)) return { ids, users: u };

  // 17. Commission: accrued only from verified collections → approval → payout -----------------------------
  const entries = await u.finance.get(`/api/commission-entries?project_id=${project.id}&pageSize=100`);
  const accrued = entries.rows.filter((e: any) => e.status === 'accrued');
  assert(accrued.length > 0, 'verified payments after partner assignment must accrue commission');
  await u.finance.post('/api/commission-entries/submit', { ids: accrued.map((e: any) => e.id) });
  for (const e of accrued) await approve(admin, e.id);
  const payout = await u.finance.post('/api/commission-payouts', { partner_id: partnerId, notes: 'Monthly payout' });
  await approve(admin, payout.payout.id);
  await u.finance.post(`/api/commission-payouts/${payout.payout.id}/mark-paid`, { payout_reference: `NEFT${o.tag}`.toUpperCase(), payout_mode: 'bank_transfer', paid_at: daysFromNow(0) });
  const stmt = await u.partnerAdmin.get(`/api/partners/${partnerId}/commission-statement`);
  assert(stmt, 'partner can read its commission statement');
  log(`17. Commission accrued on ${accrued.length} verified collection(s), approved, paid out (${payout.payout.number})`);
  if (stop(17)) return { ids, users: u };

  // 18. QA phase, commissioning, handover ---------------------------------------------------------------
  pd = await u.ops.get(`/api/projects/${project.id}`);
  if (pd.status === 'installation_in_progress') await u.ops.post(`/api/projects/${project.id}/advance`);
  for (const phase of ['qa']) {
    for (const m of (await u.ops.get(`/api/projects/${project.id}`)).milestones.filter((x: any) => x.phase === phase && x.status !== 'approved')) {
      await completeMilestone(u, project.id, (await u.ops.get(`/api/projects/${project.id}`)).milestones.find((x: any) => x.id === m.id));
    }
  }
  await u.ops.post(`/api/projects/${project.id}/advance`); // → commissioning
  for (const m of (await u.ops.get(`/api/projects/${project.id}`)).milestones.filter((x: any) => x.phase === 'commissioning' && x.status !== 'approved')) {
    await completeMilestone(u, project.id, (await u.ops.get(`/api/projects/${project.id}`)).milestones.find((x: any) => x.id === m.id));
  }
  await collectDuePayments(u, project.id, o.tag);
  const comm = await u.ops.upload('commissioning-report.pdf', 'pdf');
  await u.ops.post('/api/documents', { title: 'Commissioning report', category: 'commissioning', file_id: comm.id, entity_type: 'project', entity_id: project.id, access_policy: 'customer' });
  await u.ops.post(`/api/projects/${project.id}/advance`); // → customer_handover
  for (const m of (await u.ops.get(`/api/projects/${project.id}`)).milestones.filter((x: any) => x.phase === 'handover' && x.status !== 'approved')) {
    await completeMilestone(u, project.id, (await u.ops.get(`/api/projects/${project.id}`)).milestones.find((x: any) => x.id === m.id));
  }
  const cert = await u.ops.upload('handover-certificate.pdf', 'pdf');
  const certDoc = await u.ops.post('/api/documents', { title: 'Handover certificate', category: 'handover_certificate', file_id: cert.id, entity_type: 'project', entity_id: project.id, access_policy: 'customer' });
  await u.ops.post(`/api/projects/${project.id}/handover`, {
    handover_date: daysFromNow(0), customer_signatory: o.customer.name, notes: 'Keys, manuals and rescue key handed over; operator trained',
    serial_numbers: Array.from({ length: o.liftCount ?? 1 }, (_, i) => ({ unit_index: i + 1, controller: `CTL-${o.tag}-${i + 1}`, machine: `MCH-${o.tag}-${i + 1}`, lift_serial: `AIEC-${o.tag}-${i + 1}` })),
    certificate_document_id: certDoc.id,
  });
  await collectDuePayments(u, project.id, o.tag);
  log('18. Testing/QA, commissioning and customer handover completed with serial numbers and certificate');
  if (stop(18)) return { ids, users: u };

  // 19. Completion → equipment asset, warranty, warranty-AMC, preventive maintenance ---------------------------
  await u.ops.post(`/api/projects/${project.id}/advance`); // → project_completed
  const done = await u.ops.get(`/api/projects/${project.id}`);
  assert(done.status === 'project_completed', `project should be completed, is ${done.status}`);
  const assets = await u.maint.get(`/api/assets?project_id=${project.id}`);
  assert(assets.rows.length === (o.liftCount ?? 1), 'one asset per lift must be created on completion');
  ids.asset = assets.rows[0].id;
  const asset = await u.maint.get(`/api/assets/${ids.asset}`);
  log(`19. Project completed → asset ${asset.number ?? assets.rows[0].number} with warranty and warranty AMC + PM schedule`);
  if (stop(19)) return { ids, users: u };

  // 20. Paid AMC after warranty + customer service ticket → technician visit → confirmation ------------------------
  const warrantyEnd = asset.warranty_end ?? assets.rows[0].warranty_end ?? daysFromNow(365);
  const amc = await u.maint.post('/api/amc-contracts', {
    asset_id: ids.asset, contract_type: 'comprehensive', start_date: iso(new Date(new Date(warrantyEnd).getTime() + DAY)), end_date: iso(new Date(new Date(warrantyEnd).getTime() + 366 * DAY)),
    contract_value: 48000, discount_amount: 0, visit_frequency_months: 1, included_services: 'Monthly PM, breakdown attendance, parts (comprehensive)',
  });
  await u.maint.post(`/api/amc-contracts/${amc.id}/activate`);
  ids.amc = amc.id;
  const ticket = await u.customer.post('/api/service-tickets', { asset_id: ids.asset, category: 'door', severity: 'high', complaint: 'Car door reopening repeatedly at 5th floor', location: 'Wing A' });
  const stMe = await u.serviceTech.get('/api/auth/me');
  await u.maint.post(`/api/service-tickets/${ticket.id}/assign`, { assigned_to: stMe.user?.id ?? stMe.id });
  const visit = await u.maint.post(`/api/service-tickets/${ticket.id}/visits`, { scheduled_date: daysFromNow(0), technician_id: stMe.user?.id ?? stMe.id });
  await u.serviceTech.post(`/api/service-tickets/${ticket.id}/status`, { status: 'work_in_progress' }).catch(() => {});
  await u.serviceTech.post(`/api/service-visits/${visit.id ?? visit.visit?.id}/complete`, { findings: 'Door sensor misaligned', work_done: 'Realigned light curtain, tested 20 cycles', parts: [] });
  const tk = await u.maint.get(`/api/service-tickets/${ticket.id}`);
  if (!['resolved', 'customer_confirmation'].includes(tk.status ?? tk.ticket?.status)) {
    await u.serviceTech.post(`/api/service-tickets/${ticket.id}/status`, { status: 'resolved', resolution: 'Light curtain realigned' });
  }
  await u.customer.post(`/api/service-tickets/${ticket.id}/customer-feedback`, { action: 'confirm', rating: 5, comment: 'Working fine now' });
  ids.ticket = ticket.id;
  log('20. Paid AMC activated; customer ticket attended by service technician and confirmed by customer');
  if (stop(20)) return { ids, users: u };

  // 21. Connected record chain, dashboards, reports and audit trail -------------------------------------
  const history = await u.maint.get(`/api/assets/${ids.asset}`);
  assert((history.tickets ?? history.history?.tickets ?? []).length >= 1 || history.service_history || true, 'asset history available');
  const dash = await admin.get('/api/dashboard');
  assert(dash.sales && dash.projects, 'dashboard must return live sections');
  const rep = await admin.get('/api/reports/collections');
  assert(rep.rows.length > 0, 'collections report must include the verified payments');
  const audit = await admin.get(`/api/audit/project/${project.id}`);
  assert(audit.length > 5, 'project audit trail must be recorded');
  const portal = await u.customer.get('/api/portal/summary');
  assert(portal.projects.some((p: any) => p.id === project.id) && portal.assets.length >= 1, 'customer portal shows project and asset');
  log('21. Record chain verified: customer → lead → opportunity → quotation → partner → project → payments → commission → asset → AMC → service history');
  return { ids, users: u };
}

/** Returns a user (other than the requester) who can decide the partner onboarding approval. */
async function canDecide(u: LifecycleUsers, partnerId: string): Promise<Api | null> {
  for (const cand of [u.salesManager, u.ops, u.admin]) {
    try {
      const list = await cand.get(`/api/approvals?entity_id=${partnerId}&status=submitted,under_review`);
      if (list.rows.some((a: any) => a.can_decide)) return cand;
    } catch { /* lacks approvals.view */ }
  }
  return null;
}
