import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import { addDays, audit, changes, emit, getOr404, lockOr404, logActivity, nextNumber, notify, today, usersWithPermission } from '../lib/core.js';
import { decrypt, encrypt, hashPassword, validatePasswordStrength } from '../lib/crypto.js';
import { hasPerm, requireInternal, requirePerm, type Ctx } from '../lib/ctx.js';
import { badRequest, conflict, forbidden, notFound, ruleViolation } from '../lib/errors.js';
import {
  applicableRequirements, complianceStatus, evaluateEligibility, PARTNER_STAGE_FLOW, performanceScore, suggestTier, type PerformanceMetrics,
} from '../lib/partner-logic.js';
import { getSetting } from '../lib/settings.js';
import { parse, runList, type Router } from '../http/router.js';
import { registerApprovalHandler, requestApproval, type Approval } from './approvals.js';
import { PARTNER_GRANTABLE_ROLES } from '../rbac/catalog.js';

const partnerSchema = z.object({
  legal_name: z.string().trim().min(2).max(200),
  trade_name: z.string().trim().max(200).optional().nullable(),
  address: z.string().max(500).optional().nullable(),
  city: z.string().max(100).optional().nullable(),
  state: z.string().max(100).optional().nullable(),
  pin_code: z.string().max(12).optional().nullable(),
  registration_no: z.string().max(100).optional().nullable(),
  gstin: z.string().max(20).optional().nullable(),
  contact_person: z.string().trim().min(2).max(200),
  phone: z.string().trim().min(6).max(30),
  email: z.string().trim().email().max(200),
  install_team_capacity: z.coerce.number().int().min(0).max(1000).optional(),
  service_team_capacity: z.coerce.number().int().min(0).max(1000).optional(),
  max_active_projects: z.coerce.number().int().min(0).max(1000).optional(),
});

const SELF_EDITABLE = ['trade_name', 'address', 'city', 'state', 'pin_code', 'contact_person', 'phone', 'email', 'install_team_capacity', 'service_team_capacity'];

/** Partner context may only touch its own company. */
function assertPartnerAccess(ctx: Ctx, partnerId: string) {
  if (ctx.actor.customerId) throw forbidden();
  if (ctx.actor.partnerId && ctx.actor.partnerId !== partnerId) throw forbidden('You can only access your own company');
  if (!ctx.actor.partnerId && !hasPerm(ctx, 'partners.view')) throw forbidden();
}

export async function recomputeCompliance(ctx: Ctx, partnerId: string): Promise<string> {
  const partner = await one(ctx.db, 'SELECT id, compliance_status FROM partners WHERE id = $1', [partnerId]);
  const licences = await rows(ctx.db, 'SELECT licence_category, state, expiry_date, verification_status FROM partner_licences WHERE partner_id = $1', [partnerId]);
  const areas = await rows(ctx.db, 'SELECT DISTINCT state FROM partner_service_areas WHERE partner_id = $1', [partnerId]);
  const allReqs = await rows(ctx.db, 'SELECT state, lift_category, licence_category, mandatory FROM licence_requirements WHERE active');
  // General (category-agnostic) requirements for every jurisdiction the partner serves.
  const reqs = areas.length
    ? areas.flatMap((a) => applicableRequirements(allReqs.filter((r) => !r.lift_category), a.state, null))
    : applicableRequirements(allReqs.filter((r) => !r.lift_category && !r.state), null, null);
  const status = complianceStatus(licences, reqs, today());
  if (status !== partner.compliance_status) {
    await ctx.db.query('UPDATE partners SET compliance_status = $2 WHERE id = $1', [partnerId, status]);
    await audit(ctx, 'partner.compliance_changed', 'partner', partnerId, { compliance_status: partner.compliance_status }, { compliance_status: status });
  }
  return status;
}

export async function partnerEligibility(ctx: Ctx, partnerId: string, project: any) {
  const partner = await one(ctx.db, 'SELECT * FROM partners WHERE id = $1', [partnerId]);
  const [capabilities, areas, licences, requirements, active] = await Promise.all([
    rows(ctx.db, 'SELECT * FROM partner_capabilities WHERE partner_id = $1', [partnerId]),
    rows(ctx.db, 'SELECT state, city FROM partner_service_areas WHERE partner_id = $1', [partnerId]),
    rows(ctx.db, 'SELECT licence_category, state, expiry_date, verification_status FROM partner_licences WHERE partner_id = $1', [partnerId]),
    rows(ctx.db, 'SELECT state, lift_category, licence_category, mandatory FROM licence_requirements WHERE active'),
    one(ctx.db, `SELECT count(*)::int AS n FROM projects WHERE partner_id = $1 AND status NOT IN ('project_completed','cancelled') AND id <> $2`, [partnerId, project.id]),
  ]);
  const requiredDate = project.target_completion && project.target_completion > today() ? project.target_completion : today();
  const result = evaluateEligibility({
    partner, activeProjects: active.n, capabilities, areas, licences, requirements,
    project: { lift_category: project.lift_category, system_type: project.system_type, floors: project.floors, state: project.state, city: project.city, required_date: requiredDate },
  });
  return { ...result, partner, active_projects: active.n, required_date: requiredDate };
}

async function collectMetrics(ctx: Ctx, partnerId: string): Promise<PerformanceMetrics> {
  const m = await one(ctx.db, `SELECT
      (SELECT count(*)::int FROM inspections i JOIN projects p ON p.id = i.project_id WHERE p.partner_id = $1 AND i.result IN ('passed','failed') AND i.attempt = 1) AS inspections_total,
      (SELECT count(*)::int FROM inspections i JOIN projects p ON p.id = i.project_id WHERE p.partner_id = $1 AND i.result = 'passed' AND i.attempt = 1) AS inspections_first_pass,
      (SELECT count(*)::int FROM projects WHERE partner_id = $1 AND status = 'project_completed') AS projects_completed,
      (SELECT count(*)::int FROM projects WHERE partner_id = $1 AND status = 'project_completed' AND (target_completion IS NULL OR actual_completion <= target_completion)) AS projects_on_time,
      (SELECT avg(customer_rating)::numeric(4,2) FROM projects WHERE partner_id = $1 AND customer_rating IS NOT NULL) AS avg_customer_rating,
      (SELECT count(*)::int FROM defects d JOIN projects p ON p.id = d.project_id WHERE p.partner_id = $1 AND d.classification IN ('critical','safety')) AS critical_defects,
      (SELECT count(*)::int FROM partner_licences WHERE partner_id = $1) AS documents_required,
      (SELECT count(*)::int FROM partner_licences WHERE partner_id = $1 AND verification_status = 'verified') AS documents_verified,
      (SELECT count(*)::int FROM assets WHERE service_partner_id = $1) AS assets_serviced,
      (SELECT count(*)::int FROM service_tickets WHERE assigned_partner_id = $1) AS complaints,
      (SELECT avg(extract(epoch FROM acknowledged_at - reported_at) / 3600)::numeric(8,2) FROM service_tickets WHERE assigned_partner_id = $1 AND acknowledged_at IS NOT NULL) AS avg_response_hours,
      (SELECT count(*)::int FROM partner_assignments WHERE partner_id = $1 AND status IN ('accepted','rejected','reassigned')) AS assignments_offered,
      (SELECT count(*)::int FROM partner_assignments WHERE partner_id = $1 AND status IN ('accepted','reassigned')) AS assignments_accepted`, [partnerId]);
  const sla = await getSetting<Record<string, { response: number }>>(ctx.db, ctx.actor.orgId, 'service.sla_hours');
  return { ...m, avg_customer_rating: m.avg_customer_rating, avg_response_hours: m.avg_response_hours, target_response_hours: sla.medium?.response ?? 8 };
}

/** Recalculates the configurable performance score; tier changes are proposed for human approval only. */
export async function recomputePartnerScore(ctx: Ctx, partnerId: string) {
  const weights = await getSetting<Record<string, number>>(ctx.db, ctx.actor.orgId, 'partners.score_weights');
  const rules = await getSetting<any[]>(ctx.db, ctx.actor.orgId, 'partners.tier_rules');
  const metrics = await collectMetrics(ctx, partnerId);
  const { score, components } = performanceScore(metrics, weights);
  const verified = await maybeOne(ctx.db, `SELECT 1 FROM partner_licences WHERE partner_id = $1 AND verification_status = 'verified' AND expiry_date >= current_date`, [partnerId]);
  const tier = suggestTier(score, metrics.projects_completed, !!verified, rules);
  await ctx.db.query(`INSERT INTO partner_performance (org_id, partner_id, score, metrics, weights, suggested_tier) VALUES ($1,$2,$3,$4,$5,$6)`,
    [ctx.actor.orgId, partnerId, score, JSON.stringify({ metrics, components }), JSON.stringify(weights), tier]);
  const p = await one(ctx.db, `UPDATE partners SET performance_score = $2, score_breakdown = $3, score_computed_at = now() WHERE id = $1 RETURNING tier, number, legal_name`,
    [partnerId, score, JSON.stringify(components)]);
  if (tier !== p.tier && ctx.actor.userId) {
    const open = await maybeOne(ctx.db, `SELECT 1 FROM approvals WHERE entity_type = 'partner' AND entity_id = $1 AND type = 'partner_tier_change' AND status IN ('submitted','under_review')`, [partnerId]);
    if (!open) {
      await requestApproval(ctx, {
        type: 'partner_tier_change', entityType: 'partner', entityId: partnerId, partnerId,
        title: `${p.number} ${p.legal_name}: tier ${p.tier} → ${tier}`, requiredPermission: 'partners.approve',
        requestedChange: { from: p.tier, to: tier, score }, reason: `Performance score ${score} under configured tier rules`,
      });
    }
  }
  return { score, components, metrics, suggested_tier: tier };
}

registerApprovalHandler('partner_tier_change', {
  onApprove: async (ctx, a: Approval) => {
    await ctx.db.query('UPDATE partners SET tier = $2 WHERE id = $1', [a.entity_id, a.requested_change.to]);
    await audit(ctx, 'partner.tier_changed', 'partner', a.entity_id, { tier: a.requested_change.from }, { tier: a.requested_change.to }, { approvalId: a.id });
  },
});

registerApprovalHandler('partner_onboarding', {
  onApprove: async (ctx, a: Approval) => {
    const p = await lockOr404<any>(ctx, 'partners', a.entity_id, 'Partner');
    if (p.stage !== 'commercial_review') throw conflict(`Partner is ${p.stage}`);
    await ctx.db.query(`UPDATE partners SET stage = 'approved', approved_at = now(), approved_by = $2, tier = CASE WHEN tier = 'registered' THEN 'verified' ELSE tier END WHERE id = $1`, [a.entity_id, ctx.actor.userId]);
    await audit(ctx, 'partner.approved', 'partner', a.entity_id, { stage: p.stage }, { stage: 'approved' }, { approvalId: a.id });
    await logActivity(ctx, 'partner', a.entity_id, 'stage_change', 'Onboarding approved', { partnerVisible: true });
    const users = await rows(ctx.db, 'SELECT id FROM users WHERE partner_id = $1', [a.entity_id]);
    await notify(ctx, users.map((u) => u.id), 'partner.approved', 'Your partner onboarding has been approved', { entityType: 'partner', entityId: a.entity_id });
  },
  onReject: async (ctx, a: Approval) => {
    await audit(ctx, 'partner.onboarding_rejected', 'partner', a.entity_id, null, { comment: a.decision_comment }, { approvalId: a.id });
  },
});

registerApprovalHandler('partner_assignment', {
  onApprove: async (ctx, a: Approval) => {
    const pa = await one(ctx.db, `UPDATE partner_assignments SET status = 'requested' WHERE id = $1 AND status = 'pending_approval' RETURNING *`, [a.entity_id]);
    const users = await rows(ctx.db, 'SELECT id FROM users WHERE partner_id = $1 AND status = $2', [pa.partner_id, 'active']);
    await notify(ctx, users.map((u) => u.id), 'partner.assignment', 'New project assignment request', { entityType: 'project', entityId: pa.project_id });
  },
  onReject: async (ctx, a: Approval) => {
    await ctx.db.query(`UPDATE partner_assignments SET status = 'withdrawn', reassignment_reason = $2 WHERE id = $1 AND status = 'pending_approval'`, [a.entity_id, a.decision_comment ?? 'Approval rejected']);
  },
});

export async function assignPartner(ctx: Ctx, projectId: string, partnerId: string, terms: { commission_rate?: number | null; commission_fixed?: number | null; notes?: string | null }) {
  requirePerm(ctx, 'partners.assign');
  const project = await lockOr404<any>(ctx, 'projects', projectId, 'Project');
  if (['project_completed', 'cancelled'].includes(project.status)) throw conflict('Project is closed');
  const open = await maybeOne(ctx.db, `SELECT * FROM partner_assignments WHERE project_id = $1 AND status IN ('pending_approval','requested','accepted')`, [projectId]);
  if (open) throw conflict(`Project already has an ${open.status} assignment — reassign through review`);
  const elig = await partnerEligibility(ctx, partnerId, project);
  if (!elig.eligible) throw ruleViolation('Partner is not eligible for this project', { reasons: elig.reasons });
  const needsApproval = await getSetting<boolean>(ctx.db, ctx.actor.orgId, 'partners.assignment_requires_approval');
  const pa = await one(ctx.db, `INSERT INTO partner_assignments (org_id, project_id, partner_id, status, proposed_terms, eligibility_snapshot, requested_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [ctx.actor.orgId, projectId, partnerId, needsApproval ? 'pending_approval' : 'requested', JSON.stringify(terms),
      JSON.stringify({ checks: elig.checks, required_date: elig.required_date, active_projects: elig.active_projects, score: elig.partner.performance_score }), ctx.actor.userId]);
  await audit(ctx, 'partner.assignment_requested', 'project', projectId, null, { partner_id: partnerId, assignment_id: pa.id, terms });
  await logActivity(ctx, 'project', projectId, 'system', `Assignment requested: ${elig.partner.legal_name}`, { metadata: { assignment_id: pa.id } });
  if (needsApproval) {
    await requestApproval(ctx, {
      type: 'partner_assignment', entityType: 'partner_assignment', entityId: pa.id, partnerId,
      title: `Assign ${project.number} to ${elig.partner.legal_name}`, requiredPermission: 'partners.approve', requestedChange: { project_id: projectId, partner_id: partnerId, terms },
    });
  } else {
    const users = await rows(ctx.db, 'SELECT id FROM users WHERE partner_id = $1 AND status = $2', [partnerId, 'active']);
    await notify(ctx, users.map((u) => u.id), 'partner.assignment', `New project assignment request: ${project.number}`, { entityType: 'project', entityId: projectId });
  }
  await emit(ctx, 'partner.assignment_requested', 'project', projectId, { partner_id: partnerId, assignment_id: pa.id });
  return pa;
}

/** Partner accepts or rejects an assignment request. */
export async function respondToAssignment(ctx: Ctx, assignmentId: string, decision: 'accepted' | 'rejected', input: { reason?: string | null; technical_proposal?: string | null }) {
  const pa = await lockOr404<any>(ctx, 'partner_assignments', assignmentId, 'Assignment');
  if (ctx.actor.partnerId !== pa.partner_id) throw forbidden('Only the assigned partner company can respond');
  requirePerm(ctx, 'partner_portal.access');
  if (pa.status !== 'requested') throw conflict(`Assignment is ${pa.status}`);
  if (decision === 'rejected' && !input.reason) throw badRequest('A rejection reason is required');
  const project = await one(ctx.db, 'SELECT * FROM projects WHERE id = $1', [pa.project_id]);
  if (decision === 'accepted') {
    // Eligibility is re-checked at acceptance time (licences may have expired since the request).
    const elig = await partnerEligibility(ctx, pa.partner_id, project);
    if (!elig.eligible) throw ruleViolation('Your company is no longer eligible for this project', { reasons: elig.reasons });
  }
  await ctx.db.query(`UPDATE partner_assignments SET status = $2, rejection_reason = $3, technical_proposal = $4, responded_by = $5, responded_at = now() WHERE id = $1`,
    [assignmentId, decision, input.reason ?? null, input.technical_proposal ?? null, ctx.actor.userId]);
  if (decision === 'accepted') {
    // The accepted proposed_terms become the project's commercial agreement; the commission
    // rule is materialised by finance (internal context) at first accrual — partners never write rules.
    await ctx.db.query('UPDATE projects SET partner_id = $2 WHERE id = $1', [pa.project_id, pa.partner_id]);
  }
  await audit(ctx, `partner.assignment_${decision}`, 'project', pa.project_id, { status: 'requested' }, { status: decision, reason: input.reason ?? null, assignment_id: assignmentId });
  await logActivity(ctx, 'project', pa.project_id, 'approval', `Partner ${decision} the assignment`, { body: input.reason ?? input.technical_proposal ?? null, partnerVisible: true });
  await notify(ctx, [pa.requested_by, project.project_manager_id], `partner.assignment_${decision}`, `${project.number}: partner ${decision} the assignment`, { entityType: 'project', entityId: pa.project_id, body: input.reason ?? undefined });
  await emit(ctx, `partner.assignment_${decision}`, 'project', pa.project_id, { partner_id: pa.partner_id, assignment_id: assignmentId });
}

export function registerPartnerRoutes(r: Router) {
  r.get('/api/partners', { perm: 'partners.view', internal: true }, async (ctx, req) =>
    runList(ctx, {
      from: 'partners p',
      select: `p.id, p.number, p.legal_name, p.trade_name, p.city, p.state, p.contact_person, p.phone, p.email, p.stage, p.tier, p.agreement_status,
               p.compliance_status, p.performance_score, p.max_active_projects, p.created_at,
               (SELECT count(*)::int FROM projects pr WHERE pr.partner_id = p.id AND pr.status NOT IN ('project_completed','cancelled')) AS active_projects,
               (SELECT count(*)::int FROM projects pr WHERE pr.partner_id = p.id AND pr.status = 'project_completed') AS completed_projects,
               (SELECT min(expiry_date) FROM partner_licences l WHERE l.partner_id = p.id AND l.verification_status = 'verified') AS next_licence_expiry`,
      search: ['p.number', 'p.legal_name', 'p.trade_name', 'p.city', 'p.contact_person', 'p.phone'],
      filters: { stage: 'p.stage', tier: 'p.tier', compliance_status: 'p.compliance_status', state: 'p.state', city: 'p.city' },
      sorts: { created_at: 'p.created_at', legal_name: 'p.legal_name', performance_score: 'p.performance_score', number: 'p.number' },
      defaultSort: 'p.created_at',
    }, req.query as any));

  r.post('/api/partners', { perm: 'partners.manage', internal: true }, async (ctx, req) => {
    const body = parse(partnerSchema.extend({
      admin_user: z.object({ name: z.string().min(2).max(200), email: z.string().email(), password: z.string().max(200) }).optional(),
    }), req.body);
    const number = await nextNumber(ctx, 'partner', 'PTR');
    const p = await one(ctx.db, `INSERT INTO partners (org_id, number, legal_name, trade_name, address, city, state, pin_code, registration_no, gstin, contact_person,
        phone, email, install_team_capacity, service_team_capacity, max_active_projects, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
      [ctx.actor.orgId, number, body.legal_name, body.trade_name ?? null, body.address ?? null, body.city ?? null, body.state ?? null, body.pin_code ?? null,
        body.registration_no ?? null, body.gstin ?? null, body.contact_person, body.phone, body.email, body.install_team_capacity ?? 0,
        body.service_team_capacity ?? 0, body.max_active_projects ?? 5, ctx.actor.userId]);
    if (body.admin_user) {
      requirePerm(ctx, 'users.manage');
      const weak = validatePasswordStrength(body.admin_user.password);
      if (weak) throw badRequest(weak);
      const role = await one(ctx.db, `SELECT id FROM roles WHERE key = 'partner_admin'`);
      const u = await one(ctx.db, `INSERT INTO users (org_id, email, name, phone, password_hash, partner_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [ctx.actor.orgId, body.admin_user.email, body.admin_user.name, body.phone, await hashPassword(body.admin_user.password), p.id]);
      await ctx.db.query('INSERT INTO user_roles (user_id, role_id, org_id) VALUES ($1,$2,$3)', [u.id, role.id, ctx.actor.orgId]);
      await ctx.db.query(`INSERT INTO partner_users (partner_id, user_id, org_id, partner_role) VALUES ($1,$2,$3,'admin')`, [p.id, u.id, ctx.actor.orgId]);
      await audit(ctx, 'user.created', 'user', u.id, null, { email: body.admin_user.email, role: 'partner_admin', partner_id: p.id });
    }
    await audit(ctx, 'partner.created', 'partner', p.id, null, p);
    await logActivity(ctx, 'partner', p.id, 'system', `Partner application ${number} received`);
    await emit(ctx, 'partner.created', 'partner', p.id, {});
    return p;
  });

  r.get('/api/partners/:id', { perm: ['partners.view', 'partner_portal.access'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    assertPartnerAccess(ctx, id);
    const p = await maybeOne<any>(ctx.db, `SELECT p.*, au.name AS approved_by_name FROM partners p LEFT JOIN users au ON au.id = p.approved_by WHERE p.id = $1`, [id]);
    if (!p) throw notFound('Partner');
    const bank = p.bank_details_enc && hasPerm(ctx, 'partners.view_bank') ? JSON.parse(decrypt(p.bank_details_enc)) : null;
    delete p.bank_details_enc;
    const [capabilities, areas, licences, users, assignments, projects, performance] = await Promise.all([
      rows(ctx.db, 'SELECT * FROM partner_capabilities WHERE partner_id = $1 ORDER BY lift_category', [id]),
      rows(ctx.db, 'SELECT * FROM partner_service_areas WHERE partner_id = $1 ORDER BY state, city', [id]),
      rows(ctx.db, `SELECT l.*, vu.name AS verified_by_name, (l.expiry_date < current_date) AS expired FROM partner_licences l
        LEFT JOIN users vu ON vu.id = l.verified_by WHERE l.partner_id = $1 ORDER BY l.expiry_date`, [id]),
      rows(ctx.db, `SELECT u.id, u.name, u.email, u.phone, u.status, pu.partner_role FROM partner_users pu JOIN users u ON u.id = pu.user_id WHERE pu.partner_id = $1 ORDER BY u.name`, [id]),
      rows(ctx.db, `SELECT pa.*, pr.number AS project_number, pr.name AS project_name, pr.city, pr.lift_category FROM partner_assignments pa
        JOIN projects pr ON pr.id = pa.project_id WHERE pa.partner_id = $1 ORDER BY pa.created_at DESC`, [id]),
      rows(ctx.db, `SELECT id, number, name, status, city, target_completion, contract_value FROM projects WHERE partner_id = $1 ORDER BY created_at DESC`, [id]),
      rows(ctx.db, 'SELECT score, suggested_tier, metrics, computed_at FROM partner_performance WHERE partner_id = $1 ORDER BY computed_at DESC LIMIT 12', [id]),
    ]);
    // Partners never see AIEC's contract value with the customer.
    const safeProjects = ctx.actor.partnerId ? projects.map(({ contract_value: _c, ...rest }) => rest) : projects;
    return {
      ...p, bank_details: bank, capabilities, service_areas: areas, licences, users, assignments, projects: safeProjects, performance_history: performance,
      allowed_transitions: PARTNER_STAGE_FLOW[p.stage] ?? [],
    };
  });

  r.patch('/api/partners/:id', { perm: ['partners.manage', 'partner_portal.access'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    assertPartnerAccess(ctx, id);
    const body = parse(partnerSchema.partial().extend({
      agreement_status: z.enum(['not_started', 'draft', 'sent', 'signed', 'expired', 'terminated']).optional(),
      agreement_signed_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
    }), req.body);
    if (ctx.actor.partnerId) {
      for (const k of Object.keys(body)) if (!SELF_EDITABLE.includes(k)) throw forbidden(`Field ${k} can only be changed by AIEC`);
    } else requirePerm(ctx, 'partners.manage');
    const before = await lockOr404<any>(ctx, 'partners', id, 'Partner');
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const [k, v] of Object.entries(body)) {
      params.push(v);
      sets.push(`${k} = $${params.length}`);
    }
    if (!sets.length) return before;
    const after = await one(ctx.db, `UPDATE partners SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params);
    const d = changes(before, after);
    delete d.before.bank_details_enc;
    delete d.after.bank_details_enc;
    await audit(ctx, 'partner.updated', 'partner', id, d.before, d.after);
    return { ok: true };
  });

  r.put('/api/partners/:id/bank-details', { perm: ['partners.manage', 'partner_portal.access'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    assertPartnerAccess(ctx, id);
    const body = parse(z.object({ account_name: z.string().min(2).max(200), account_number: z.string().regex(/^\d{6,20}$/), ifsc: z.string().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/), bank_name: z.string().max(200) }), req.body);
    await ctx.db.query('UPDATE partners SET bank_details_enc = $2, bank_last4 = $3 WHERE id = $1', [id, encrypt(JSON.stringify(body)), body.account_number.slice(-4)]);
    await audit(ctx, 'partner.bank_details_updated', 'partner', id, null, { bank_last4: body.account_number.slice(-4) });
  });

  r.put('/api/partners/:id/capabilities', { perm: ['partners.manage', 'partner_portal.access'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    assertPartnerAccess(ctx, id);
    const body = parse(z.object({
      capabilities: z.array(z.object({ lift_category: z.string().min(2).max(60), system_type: z.string().max(60).optional().nullable(), max_floors: z.coerce.number().int().positive().optional().nullable(), can_install: z.boolean().default(true), can_service: z.boolean().default(true) })).max(50),
      service_areas: z.array(z.object({ state: z.string().min(2).max(100), city: z.string().max(100).optional().nullable() })).max(200),
    }), req.body);
    const before = { capabilities: await rows(ctx.db, 'SELECT lift_category, system_type FROM partner_capabilities WHERE partner_id = $1', [id]), areas: await rows(ctx.db, 'SELECT state, city FROM partner_service_areas WHERE partner_id = $1', [id]) };
    await ctx.db.query('DELETE FROM partner_capabilities WHERE partner_id = $1', [id]);
    await ctx.db.query('DELETE FROM partner_service_areas WHERE partner_id = $1', [id]);
    for (const c of body.capabilities) {
      await ctx.db.query(`INSERT INTO partner_capabilities (org_id, partner_id, lift_category, system_type, max_floors, can_install, can_service) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
        [ctx.actor.orgId, id, c.lift_category, c.system_type ?? null, c.max_floors ?? null, c.can_install, c.can_service]);
    }
    for (const a of body.service_areas) {
      await ctx.db.query(`INSERT INTO partner_service_areas (org_id, partner_id, state, city) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [ctx.actor.orgId, id, a.state, a.city ?? null]);
    }
    await audit(ctx, 'partner.capabilities_updated', 'partner', id, before, body);
    if (!ctx.actor.partnerId) await recomputeCompliance(ctx, id);
  });

  r.post('/api/partners/:id/licences', { perm: ['partners.manage', 'partner_portal.access'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    assertPartnerAccess(ctx, id);
    const body = parse(z.object({
      licence_number: z.string().trim().min(2).max(100), issuing_authority: z.string().trim().min(2).max(200), licence_category: z.string().trim().min(2).max(100),
      state: z.string().max(100).optional().nullable(), issue_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
      expiry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), document_id: z.string().uuid().optional().nullable(),
    }), req.body);
    if (body.document_id) {
      const doc = await maybeOne(ctx.db, 'SELECT id, partner_id FROM documents WHERE id = $1', [body.document_id]);
      if (!doc || doc.partner_id !== id) throw badRequest('Licence document must belong to this partner');
    }
    // A newly submitted licence is always pending — uploading a document never verifies it.
    await ctx.db.query(`INSERT INTO partner_licences (org_id, partner_id, licence_number, issuing_authority, licence_category, state, issue_date, expiry_date, document_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [ctx.actor.orgId, id, body.licence_number, body.issuing_authority, body.licence_category, body.state ?? null, body.issue_date ?? null, body.expiry_date, body.document_id ?? null]);
    const lic = await one(ctx.db, 'SELECT * FROM partner_licences WHERE partner_id = $1 AND licence_number = $2', [id, body.licence_number]);
    await audit(ctx, 'partner.licence_submitted', 'partner', id, null, { licence_id: lic.id, licence_number: body.licence_number, expiry_date: body.expiry_date });
    await logActivity(ctx, 'partner', id, 'document_upload', `Licence ${body.licence_number} submitted for verification`, { partnerVisible: true });
    await notify(ctx, await usersWithPermission(ctx, 'partners.verify'), 'partner.licence_submitted', `Licence submitted for verification`, { entityType: 'partner', entityId: id });
    return lic;
  });

  r.post('/api/partner-licences/:id/verify', { perm: 'partners.verify', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ decision: z.enum(['verified', 'rejected']), notes: z.string().min(3).max(2000) }), req.body);
    const lic = await lockOr404<any>(ctx, 'partner_licences', id, 'Licence');
    if (body.decision === 'verified') {
      if (!lic.document_id) throw ruleViolation('Licence document must be attached before verification');
      if (lic.expiry_date < today()) throw ruleViolation('An expired licence cannot be verified');
    }
    await ctx.db.query(`UPDATE partner_licences SET verification_status = $2, verified_by = $3, verified_at = now(), verification_notes = $4 WHERE id = $1`,
      [id, body.decision, ctx.actor.userId, body.notes]);
    await audit(ctx, `partner.licence_${body.decision}`, 'partner', lic.partner_id, { licence_id: id, verification_status: lic.verification_status }, { verification_status: body.decision, notes: body.notes });
    await logActivity(ctx, 'partner', lic.partner_id, 'approval', `Licence ${lic.licence_number} ${body.decision}`, { body: body.notes, partnerVisible: true });
    await recomputeCompliance(ctx, lic.partner_id);
  });

  r.post('/api/partners/:id/stage', { perm: ['partners.manage', 'partners.approve'], internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ stage: z.string(), reason: z.string().max(2000).optional().nullable() }), req.body);
    const p = await lockOr404<any>(ctx, 'partners', id, 'Partner');
    const allowed = PARTNER_STAGE_FLOW[p.stage] ?? [];
    if (body.stage === 'approved') throw ruleViolation('Partner approval must go through the onboarding approval request');
    if (!allowed.includes(body.stage)) throw ruleViolation(`Cannot move partner from ${p.stage} to ${body.stage}`, { allowed });
    if (['suspended', 'rejected'].includes(body.stage)) {
      requirePerm(ctx, 'partners.approve');
      if (!body.reason) throw badRequest('A reason is required');
    }
    if (body.stage === 'under_verification') {
      const n = await one(ctx.db, 'SELECT count(*)::int AS n FROM partner_licences WHERE partner_id = $1', [id]);
      if (n.n === 0) throw ruleViolation('At least one licence must be submitted before verification');
    }
    if (body.stage === 'commercial_review') {
      const pending = await one(ctx.db, `SELECT count(*)::int AS n FROM partner_licences WHERE partner_id = $1 AND verification_status <> 'verified'`, [id]);
      if (pending.n > 0) throw ruleViolation('All submitted licences must be verified before commercial review', { unverified: pending.n });
      const caps = await one(ctx.db, 'SELECT count(*)::int AS n FROM partner_capabilities WHERE partner_id = $1', [id]);
      if (caps.n === 0) throw ruleViolation('Technical capabilities must be recorded before commercial review');
    }
    if (body.stage === 'active') {
      requirePerm(ctx, 'partners.approve');
      const compliance = await recomputeCompliance(ctx, id);
      const problems: string[] = [];
      if (p.agreement_status !== 'signed') problems.push('Partner agreement is not signed');
      if (compliance !== 'compliant') problems.push(`Compliance status is ${compliance}`);
      if (problems.length) throw ruleViolation('Partner cannot be activated', { problems });
    }
    await ctx.db.query(`UPDATE partners SET stage = $2, suspended_reason = CASE WHEN $2 = 'suspended' THEN $3 ELSE suspended_reason END,
      rejected_reason = CASE WHEN $2 = 'rejected' THEN $3 ELSE rejected_reason END WHERE id = $1`, [id, body.stage, body.reason ?? null]);
    await audit(ctx, 'partner.stage_changed', 'partner', id, { stage: p.stage }, { stage: body.stage }, { reason: body.reason });
    await logActivity(ctx, 'partner', id, 'stage_change', `Stage: ${p.stage} → ${body.stage}`, { body: body.reason ?? null, partnerVisible: true });
    await emit(ctx, 'partner.stage_changed', 'partner', id, { from: p.stage, to: body.stage });
    return { ok: true };
  });

  r.post('/api/partners/:id/request-approval', { perm: 'partners.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { reason } = parse(z.object({ reason: z.string().max(2000).optional().nullable() }), req.body);
    const p = await lockOr404<any>(ctx, 'partners', id, 'Partner');
    if (p.stage !== 'commercial_review') throw ruleViolation('Onboarding approval can only be requested from commercial review');
    return requestApproval(ctx, {
      type: 'partner_onboarding', entityType: 'partner', entityId: id, partnerId: id, title: `Onboard ${p.number} ${p.legal_name}`,
      requiredPermission: 'partners.approve', reason: reason ?? null, requestedChange: { stage: 'approved' },
    });
  });

  r.post('/api/partners/:id/recompute-score', { perm: 'partners.manage', internal: true }, async (ctx, req) => recomputePartnerScore(ctx, (req.params as any).id));

  // Eligibility & allocation -------------------------------------------------
  r.get('/api/projects/:id/eligible-partners', { perm: 'partners.assign', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const project = await getOr404<any>(ctx, 'projects', id, 'Project');
    const partners = await rows(ctx.db, `SELECT id FROM partners WHERE stage IN ('active','approved','suspended') ORDER BY performance_score DESC NULLS LAST`);
    const out = [];
    for (const p of partners) {
      const e = await partnerEligibility(ctx, p.id, project);
      const rule = await maybeOne(ctx.db, `SELECT basis, rate, fixed_amount FROM commission_rules WHERE partner_id = $1 AND project_id IS NULL AND status = 'active' ORDER BY created_at DESC LIMIT 1`, [p.id]);
      out.push({
        id: p.id, number: e.partner.number, legal_name: e.partner.legal_name, city: e.partner.city, state: e.partner.state, tier: e.partner.tier,
        performance_score: e.partner.performance_score, active_projects: e.active_projects, max_active_projects: e.partner.max_active_projects,
        eligible: e.eligible, reasons: e.reasons, checks: e.checks, standard_terms: rule,
      });
    }
    return { project: { id: project.id, number: project.number, lift_category: project.lift_category, state: project.state, city: project.city }, partners: out.sort((a, b) => Number(b.eligible) - Number(a.eligible)) };
  });

  r.post('/api/projects/:id/assign-partner', { perm: 'partners.assign', internal: true }, async (ctx, req) => {
    const body = parse(z.object({
      partner_id: z.string().uuid(), commission_rate: z.coerce.number().min(0).max(100).optional().nullable(),
      commission_fixed: z.coerce.number().min(0).optional().nullable(), notes: z.string().max(2000).optional().nullable(),
    }), req.body);
    return assignPartner(ctx, (req.params as any).id, body.partner_id, { commission_rate: body.commission_rate ?? null, commission_fixed: body.commission_fixed ?? null, notes: body.notes ?? null });
  });

  r.post('/api/partner-assignments/:id/respond', { perm: 'partner_portal.access' }, async (ctx, req) => {
    const body = parse(z.object({ decision: z.enum(['accepted', 'rejected']), reason: z.string().max(2000).optional().nullable(), technical_proposal: z.string().max(10000).optional().nullable() }), req.body);
    await respondToAssignment(ctx, (req.params as any).id, body.decision, body);
  });

  r.post('/api/partner-assignments/:id/withdraw', { perm: 'partners.assign', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { reason } = parse(z.object({ reason: z.string().min(5).max(2000) }), req.body);
    const pa = await lockOr404<any>(ctx, 'partner_assignments', id, 'Assignment');
    if (!['requested', 'accepted', 'pending_approval'].includes(pa.status)) throw conflict(`Assignment is ${pa.status}`);
    if (pa.status === 'accepted') {
      // Reassigning a partner that already accepted needs owner-level authority.
      requirePerm(ctx, 'partners.approve');
      const progressed = await one(ctx.db, `SELECT count(*)::int AS n FROM project_milestones WHERE project_id = $1 AND status IN ('approved','submitted')`, [pa.project_id]);
      await ctx.db.query('UPDATE projects SET partner_id = NULL WHERE id = $1', [pa.project_id]);
      await ctx.db.query(`UPDATE commission_rules SET status = 'inactive', effective_to = current_date WHERE project_id = $1 AND partner_id = $2 AND status = 'active'`, [pa.project_id, pa.partner_id]);
      await logActivity(ctx, 'project', pa.project_id, 'system', `Partner reassignment (${progressed.n} milestones already progressed)`, { body: reason });
    }
    await ctx.db.query(`UPDATE partner_assignments SET status = $2, reassignment_reason = $3 WHERE id = $1`, [id, pa.status === 'accepted' ? 'reassigned' : 'withdrawn', reason]);
    await audit(ctx, 'partner.assignment_withdrawn', 'project', pa.project_id, { status: pa.status, partner_id: pa.partner_id }, { status: 'withdrawn' }, { reason });
  });

  // Partner portal ------------------------------------------------------------
  r.get('/api/partner-portal/summary', { perm: 'partner_portal.access' }, async (ctx) => {
    if (!ctx.actor.partnerId) throw forbidden('Partner accounts only');
    const pid = ctx.actor.partnerId;
    const partner = await one(ctx.db, `SELECT id, number, legal_name, stage, tier, compliance_status, agreement_status, performance_score, score_breakdown FROM partners WHERE id = $1`, [pid]);
    const assignments = await rows(ctx.db, `SELECT pa.id, pa.status, pa.proposed_terms, pa.created_at, pr.id AS project_id, pr.number AS project_number, pr.name AS project_name,
        pr.city, pr.state, pr.lift_category, pr.system_type, pr.floors, pr.lift_count, pr.target_start, pr.target_completion, pr.technical_specs
      FROM partner_assignments pa JOIN projects pr ON pr.id = pa.project_id WHERE pa.partner_id = $1 ORDER BY pa.created_at DESC LIMIT 50`, [pid]);
    const projects = await rows(ctx.db, `SELECT id, number, name, status, city, target_completion,
        (SELECT count(*)::int FROM project_milestones m WHERE m.project_id = p.id) AS milestones,
        (SELECT count(*)::int FROM project_milestones m WHERE m.project_id = p.id AND m.status = 'approved') AS milestones_done
      FROM projects p WHERE partner_id = $1 ORDER BY created_at DESC`, [pid]);
    const licences = await rows(ctx.db, `SELECT id, licence_number, licence_category, expiry_date, verification_status, (expiry_date < current_date + 30) AS expiring FROM partner_licences WHERE partner_id = $1 ORDER BY expiry_date`, [pid]);
    const commissions = await one(ctx.db, `SELECT COALESCE(sum(calculated_amount + adjustments_total),0) AS accrued, COALESCE(sum(paid_amount),0) AS paid FROM commission_entries WHERE partner_id = $1 AND status NOT IN ('reversed','not_eligible')`, [pid]);
    const tickets = await rows(ctx.db, `SELECT id, number, complaint, severity, status, target_resolution_at FROM service_tickets WHERE assigned_partner_id = $1 AND status NOT IN ('closed') ORDER BY reported_at DESC LIMIT 20`, [pid]);
    return { partner, assignments, projects, licences, commissions, tickets };
  });

  r.get('/api/partner-portal/team', { perm: 'partner_portal.manage_team' }, async (ctx) => {
    if (!ctx.actor.partnerId) throw forbidden();
    return rows(ctx.db, `SELECT u.id, u.name, u.email, u.phone, u.status, pu.partner_role, array_agg(r.key) FILTER (WHERE r.key IS NOT NULL) AS roles
      FROM partner_users pu JOIN users u ON u.id = pu.user_id LEFT JOIN user_roles ur ON ur.user_id = u.id LEFT JOIN roles r ON r.id = ur.role_id
      WHERE pu.partner_id = $1 GROUP BY u.id, pu.partner_role ORDER BY u.name`, [ctx.actor.partnerId]);
  });

  r.post('/api/partner-portal/team', { perm: 'partner_portal.manage_team' }, async (ctx, req) => {
    if (!ctx.actor.partnerId) throw forbidden();
    const body = parse(z.object({ name: z.string().min(2).max(200), email: z.string().email(), phone: z.string().max(30).optional().nullable(), password: z.string().max(200), role: z.enum(['technician', 'service_technician']) }), req.body);
    if (!PARTNER_GRANTABLE_ROLES.includes(body.role)) throw forbidden();
    const weak = validatePasswordStrength(body.password);
    if (weak) throw badRequest(weak);
    const role = await one(ctx.db, 'SELECT id FROM roles WHERE key = $1', [body.role]);
    const id = (await one(ctx.db, 'SELECT gen_random_uuid() AS id')).id;
    await ctx.db.query(`INSERT INTO users (id, org_id, email, name, phone, password_hash, partner_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, ctx.actor.orgId, body.email, body.name, body.phone ?? null, await hashPassword(body.password), ctx.actor.partnerId]);
    await ctx.db.query('INSERT INTO user_roles (user_id, role_id, org_id) VALUES ($1,$2,$3)', [id, role.id, ctx.actor.orgId]);
    await ctx.db.query(`INSERT INTO partner_users (partner_id, user_id, org_id, partner_role) VALUES ($1,$2,$3,$4)`, [ctx.actor.partnerId, id, ctx.actor.orgId, body.role === 'technician' ? 'technician' : 'service']);
    await audit(ctx, 'user.created', 'user', id, null, { email: body.email, role: body.role, partner_id: ctx.actor.partnerId });
    return { id };
  });

  void requireInternal;
  void addDays;
}
