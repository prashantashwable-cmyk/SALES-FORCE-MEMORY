import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import { assertEntityAccess, projectScope } from '../lib/access.js';
import { addDays, audit, changes, emit, getOr404, lockOr404, logActivity, nextNumber, notify, today } from '../lib/core.js';
import { hasPerm, requirePerm, type Ctx } from '../lib/ctx.js';
import { badRequest, conflict, forbidden, notFound, ruleViolation } from '../lib/errors.js';
import { getSetting, type InstallationStageTemplate } from '../lib/settings.js';
import { parse, runList, type Router } from '../http/router.js';
import { registerApprovalHandler, requestApproval, type Approval } from './approvals.js';
import { changeOpportunityStage } from './opportunities.js';
import { createPaymentMilestones, rescalePaymentMilestones, triggerPaymentMilestones } from './finance.js';
import { createAssetsForProject } from './maintenance.js';
import { recomputePartnerScore } from './partners.js';

export const PROJECT_FLOW = [
  'order_confirmed', 'contract_pending', 'advance_payment_pending', 'project_planning', 'technical_approval', 'site_readiness_pending',
  'material_planning', 'material_procurement', 'installation_scheduled', 'installation_in_progress', 'quality_inspection', 'commissioning',
  'customer_handover', 'project_completed',
] as const;

export const PROJECT_STATUS_LABELS: Record<string, string> = {
  order_confirmed: 'Order Confirmed', contract_pending: 'Contract / Documentation Pending', advance_payment_pending: 'Advance Payment Pending',
  project_planning: 'Project Planning', technical_approval: 'Technical Approval', site_readiness_pending: 'Site Readiness Pending',
  material_planning: 'Material Planning', material_procurement: 'Material Procurement', installation_scheduled: 'Installation Scheduled',
  installation_in_progress: 'Installation In Progress', quality_inspection: 'Quality Inspection', rectification: 'Rectification',
  commissioning: 'Commissioning', customer_handover: 'Customer Handover', project_completed: 'Project Completed', cancelled: 'Cancelled',
};

async function templateFor(ctx: Ctx, liftCategory: string | null): Promise<{ key: string; stages: InstallationStageTemplate[] }> {
  const templates = await getSetting<Record<string, InstallationStageTemplate[]>>(ctx.db, ctx.actor.orgId, 'installation.templates');
  const map = await getSetting<Record<string, string>>(ctx.db, ctx.actor.orgId, 'installation.template_by_category');
  const key = (liftCategory && map[liftCategory]) || 'default';
  const stages = templates[key] ?? templates.default;
  if (!stages?.length) throw ruleViolation(`Installation template "${key}" is not configured`);
  return { key: templates[key] ? key : 'default', stages };
}

/** Converts an accepted quotation into a project with milestones, checkpoints and payment schedule. */
export async function createProjectFromQuotation(ctx: Ctx, quotationId: string, input: { project_manager_id?: string | null; target_start?: string | null; target_completion?: string | null; name?: string | null }) {
  requirePerm(ctx, 'projects.create');
  const q = await lockOr404<any>(ctx, 'quotations', quotationId, 'Quotation');
  if (q.status !== 'accepted' || !q.accepted_version_id) throw ruleViolation('A project can only be created from a quotation accepted by the customer', { status: q.status });
  const existing = await maybeOne(ctx.db, `SELECT id FROM projects WHERE quotation_id = $1 AND status <> 'cancelled'`, [quotationId]);
  if (existing) throw conflict('A project already exists for this quotation');
  const v = await one(ctx.db, 'SELECT * FROM quotation_versions WHERE id = $1', [q.accepted_version_id]);
  const opp = await one(ctx.db, 'SELECT * FROM opportunities WHERE id = $1', [q.opportunity_id]);
  const specs = v.specs ?? {};
  const liftCategory = specs.lift_category ?? opp.product_category ?? null;
  const tpl = await templateFor(ctx, liftCategory);
  const duration = await getSetting<number>(ctx.db, ctx.actor.orgId, 'project.default_duration_days');
  const start = input.target_start ?? addDays(today(), 14);
  const end = input.target_completion ?? addDays(start, duration);
  if (end < start) throw badRequest('Target completion must be after target start');
  if (input.project_manager_id) {
    const pm = await maybeOne(ctx.db, 'SELECT id FROM users WHERE id = $1 AND partner_id IS NULL AND customer_id IS NULL AND status = $2', [input.project_manager_id, 'active']);
    if (!pm) throw badRequest('Project manager must be an active AIEC employee');
  }
  const number = await nextNumber(ctx, 'project', 'PRJ');
  const snapshot = { installation_template: tpl.key, stages: tpl.stages.map((s) => s.key), payment_schedule: v.payment_schedule, quotation_version: v.version_no, created_at: new Date().toISOString() };
  const p = await one(ctx.db, `INSERT INTO projects (org_id, number, name, customer_id, opportunity_id, quotation_id, quotation_version_id, contract_value, lift_category,
      system_type, lift_count, floors, technical_specs, site_address, city, state, project_manager_id, status, target_start, target_completion, warranty_months,
      installation_template, config_snapshot, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'order_confirmed',$18,$19,$20,$21,$22,$23) RETURNING *`,
    [ctx.actor.orgId, number, input.name ?? opp.name, q.customer_id, opp.id, q.id, v.id, v.total, liftCategory, specs.system_type ?? null, v.lift_count,
      specs.floors ? Number(specs.floors) : null, JSON.stringify(specs), opp.site_address, opp.city, opp.state, input.project_manager_id ?? ctx.actor.userId,
      start, end, v.warranty_months ?? 12, tpl.key, JSON.stringify(snapshot), ctx.actor.userId]);

  // Installation milestones, checklists and inspection checkpoints from the template.
  const span = Math.max(1, Math.round((new Date(end).getTime() - new Date(start).getTime()) / 86400000));
  const per = span / tpl.stages.length;
  for (const [i, st] of tpl.stages.entries()) {
    const ms = await one(ctx.db, `INSERT INTO project_milestones (org_id, project_id, key, name, sequence, phase, planned_start, planned_end, min_photos, requires_inspection)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [ctx.actor.orgId, p.id, st.key, st.name, i + 1, st.phase, addDays(start, Math.floor(i * per)), addDays(start, Math.floor((i + 1) * per)), st.min_photos, st.inspections.length > 0]);
    for (const [j, item] of st.checklist.entries()) {
      await ctx.db.query(`INSERT INTO installation_checklists (org_id, project_id, milestone_id, item, required, sort) VALUES ($1,$2,$3,$4,true,$5)`, [ctx.actor.orgId, p.id, ms.id, item, j]);
    }
    for (const insp of st.inspections) {
      await ctx.db.query(`INSERT INTO inspections (org_id, project_id, milestone_id, checkpoint_key, title, expected_condition, is_mandatory, is_handover, due_date)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [ctx.actor.orgId, p.id, ms.id, insp.key, insp.title, insp.expected, insp.mandatory, !!insp.handover, addDays(start, Math.floor((i + 1) * per))]);
    }
  }
  await createPaymentMilestones(ctx, p, v.payment_schedule);
  await ctx.db.query(`INSERT INTO project_team (project_id, user_id, org_id, team_role, added_by) VALUES ($1,$2,$3,'project_manager',$4)`,
    [p.id, p.project_manager_id, ctx.actor.orgId, ctx.actor.userId]);
  await ctx.db.query(`UPDATE quotations SET status = 'converted' WHERE id = $1`, [quotationId]);
  await changeOpportunityStage(ctx, opp.id, 'closed_won', { system: true });
  await audit(ctx, 'project.created', 'project', p.id, null, { number, quotation_id: quotationId, contract_value: v.total, template: tpl.key });
  await logActivity(ctx, 'project', p.id, 'system', `Project ${number} created from ${q.number} v${v.version_no}`, { partnerVisible: true });
  await logActivity(ctx, 'quotation', quotationId, 'stage_change', `Converted to project ${number}`);
  await notify(ctx, [p.project_manager_id], 'project.created', `Project ${number} created`, { entityType: 'project', entityId: p.id });
  await emit(ctx, 'project.created', 'project', p.id, { number, contract_value: v.total, lift_category: liftCategory, city: p.city });
  // Order confirmed → contract stage immediately.
  await setProjectStatus(ctx, p.id, 'contract_pending', 'Order confirmed');
  return getProjectDetail(ctx, p.id);
}

async function hasDoc(ctx: Ctx, projectId: string, category: string, approvedOnly = false) {
  const d = await maybeOne(ctx.db, `SELECT 1 FROM documents WHERE project_id = $1 AND category = $2 AND status NOT IN ('rejected','archived') ${approvedOnly ? "AND status = 'approved'" : ''} LIMIT 1`, [projectId, category]);
  return !!d;
}

/** Returns the unmet requirements for moving a project into `target`. Empty = allowed. */
export async function projectGuards(ctx: Ctx, project: any, target: string): Promise<string[]> {
  const unmet: string[] = [];
  const pid = project.id;
  const ms = await rows(ctx.db, 'SELECT key, phase, status FROM project_milestones WHERE project_id = $1', [pid]);
  const msApproved = (pred: (m: any) => boolean) => ms.filter(pred).every((m) => m.status === 'approved');
  switch (target) {
    case 'advance_payment_pending': {
      if (!project.contract_signed_at || !project.contract_reference) unmet.push('Customer contract reference and signing date must be recorded');
      if ((await getSetting<boolean>(ctx.db, ctx.actor.orgId, 'project.require_contract_document')) && !(await hasDoc(ctx, pid, 'agreement'))) unmet.push('Signed customer agreement document must be uploaded');
      break;
    }
    case 'project_planning': {
      if (await getSetting<boolean>(ctx.db, ctx.actor.orgId, 'project.require_advance_before_planning')) {
        const adv = await rows(ctx.db, `SELECT status FROM payment_milestones WHERE project_id = $1 AND trigger_type = 'on_order'`, [pid]);
        if (adv.some((a) => a.status !== 'verified')) unmet.push('Booking advance must be collected and verified by finance');
      }
      break;
    }
    case 'technical_approval': {
      if (!project.partner_id) unmet.push('A licensed partner must accept the project assignment');
      if (!project.project_manager_id) unmet.push('A project manager must be assigned');
      break;
    }
    case 'site_readiness_pending':
      if (!(await hasDoc(ctx, pid, 'technical_drawing', true))) unmet.push('An approved technical drawing is required (technical approval)');
      break;
    case 'material_planning':
      if (ms.some((m) => m.key === 'site_readiness') && !msApproved((m) => m.key === 'site_readiness')) unmet.push('Site readiness milestone must be approved');
      break;
    case 'installation_scheduled': {
      const tech = await one(ctx.db, `SELECT count(*)::int AS n FROM project_team WHERE project_id = $1 AND team_role IN ('technician','supervisor')`, [pid]);
      if (tech.n === 0) unmet.push('Assign at least one technician to the installation team');
      break;
    }
    case 'quality_inspection':
      if (!msApproved((m) => m.phase === 'installation')) unmet.push('All installation milestones must be approved');
      break;
    case 'commissioning': {
      if (!msApproved((m) => m.phase === 'installation' || m.phase === 'qa')) unmet.push('All installation and testing/QA milestones must be approved');
      const insp = await one(ctx.db, `SELECT count(*)::int AS n FROM inspections i JOIN project_milestones m ON m.id = i.milestone_id
        WHERE i.project_id = $1 AND i.is_mandatory AND m.phase IN ('installation','qa') AND i.result <> 'passed'
        AND NOT EXISTS (SELECT 1 FROM inspections r WHERE r.reinspection_of = i.id)`, [pid]);
      if (insp.n > 0) unmet.push(`${insp.n} mandatory inspection checkpoint(s) not passed`);
      const defects = await one(ctx.db, `SELECT count(*)::int AS n FROM defects WHERE project_id = $1 AND status NOT IN ('verified','closed') AND classification IN ('major','critical','safety')`, [pid]);
      if (defects.n > 0) unmet.push(`${defects.n} open major/critical/safety defect(s)`);
      break;
    }
    case 'customer_handover':
      if (!msApproved((m) => m.phase === 'commissioning')) unmet.push('Commissioning milestone must be approved');
      if (!(await hasDoc(ctx, pid, 'commissioning'))) unmet.push('Commissioning document must be uploaded');
      break;
    case 'project_completed': {
      const handover = await maybeOne(ctx.db, 'SELECT 1 FROM handover_records WHERE project_id = $1', [pid]);
      if (!handover) unmet.push('Customer handover record is required');
      if (!msApproved(() => true)) unmet.push('All milestones (including handover) must be approved');
      const insp = await one(ctx.db, `SELECT count(*)::int AS n FROM inspections i WHERE i.project_id = $1 AND i.is_mandatory AND i.result <> 'passed'
        AND NOT EXISTS (SELECT 1 FROM inspections r WHERE r.reinspection_of = i.id)`, [pid]);
      if (insp.n > 0) unmet.push(`${insp.n} mandatory inspection checkpoint(s) not passed`);
      if (!(await hasDoc(ctx, pid, 'handover_certificate'))) unmet.push('Handover certificate document must be uploaded');
      break;
    }
    case 'rectification':
      unmet.push('Rectification is entered automatically when an inspection fails');
      break;
    default:
      break;
  }
  return unmet;
}

export function nextStatus(current: string, resume?: string | null): string | null {
  if (current === 'rectification') return resume ?? 'quality_inspection';
  const i = PROJECT_FLOW.indexOf(current as any);
  return i >= 0 && i < PROJECT_FLOW.length - 1 ? PROJECT_FLOW[i + 1] : null;
}

/** Low-level status change (guards must already be satisfied). Fires payment triggers and lifecycle side effects. */
export async function setProjectStatus(ctx: Ctx, projectId: string, status: string, note?: string | null) {
  const p = await lockOr404<any>(ctx, 'projects', projectId, 'Project');
  if (p.status === status) return p;
  const extra = status === 'installation_in_progress' && !p.actual_start ? ', actual_start = current_date' : '';
  const updated = await one(ctx.db, `UPDATE projects SET status = $2 ${extra} WHERE id = $1 RETURNING *`, [projectId, status]);
  await audit(ctx, 'project.status_changed', 'project', projectId, { status: p.status }, { status }, { reason: note ?? null });
  await logActivity(ctx, 'project', projectId, 'stage_change', `${PROJECT_STATUS_LABELS[p.status] ?? p.status} → ${PROJECT_STATUS_LABELS[status] ?? status}`, { body: note ?? null, partnerVisible: true });
  await triggerPaymentMilestones(ctx, projectId, 'project_status', status);
  await emit(ctx, 'project.status_changed', 'project', projectId, { from: p.status, to: status, number: p.number });
  if (status === 'project_completed') {
    await ctx.db.query(`UPDATE projects SET completed_at = now(), actual_completion = current_date WHERE id = $1`, [projectId]);
    await createAssetsForProject(ctx, projectId);
    if (p.partner_id) await recomputePartnerScore(ctx, p.partner_id);
    await emit(ctx, 'project.completed', 'project', projectId, { number: p.number });
  }
  return updated;
}

export async function advanceProject(ctx: Ctx, projectId: string, note?: string | null) {
  requirePerm(ctx, 'projects.manage');
  const p = await lockOr404<any>(ctx, 'projects', projectId, 'Project');
  if (['project_completed', 'cancelled'].includes(p.status)) throw conflict(`Project is ${p.status}`);
  const target = nextStatus(p.status, p.resume_status);
  if (!target) throw conflict('No further stage');
  if (p.status === 'rectification') {
    const open = await one(ctx.db, `SELECT count(*)::int AS n FROM defects WHERE project_id = $1 AND status NOT IN ('verified','closed')`, [projectId]);
    if (open.n) throw ruleViolation('Close all defects before leaving rectification', { open_defects: open.n });
  }
  const unmet = await projectGuards(ctx, p, target);
  if (unmet.length) throw ruleViolation(`Cannot move to ${PROJECT_STATUS_LABELS[target]}`, { unmet });
  if (p.status === 'rectification') await ctx.db.query('UPDATE projects SET resume_status = NULL WHERE id = $1', [projectId]);
  return setProjectStatus(ctx, projectId, target, note);
}

export function computeRisk(input: { overdueMilestones: number; daysLate: number; criticalIssues: number; overduePayments: number; openDefects: number }): 'low' | 'medium' | 'high' {
  const pts = input.overdueMilestones * 2 + Math.min(input.daysLate, 60) / 10 + input.criticalIssues * 3 + input.overduePayments * 2 + input.openDefects;
  return pts >= 8 ? 'high' : pts >= 3 ? 'medium' : 'low';
}

export async function getProjectDetail(ctx: Ctx, id: string) {
  const p = await maybeOne<any>(ctx.db, `SELECT p.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email, pm.name AS project_manager_name,
      pa.legal_name AS partner_name, pa.number AS partner_number, q.number AS quotation_number, o.number AS opportunity_number
    FROM projects p LEFT JOIN customers c ON c.id = p.customer_id LEFT JOIN users pm ON pm.id = p.project_manager_id
    LEFT JOIN partners pa ON pa.id = p.partner_id LEFT JOIN quotations q ON q.id = p.quotation_id LEFT JOIN opportunities o ON o.id = p.opportunity_id
    WHERE p.id = $1`, [id]);
  if (!p) throw notFound('Project');
  const isPartner = !!ctx.actor.partnerId;
  const [milestones, team, issues, inspections, photos, assignments, checklists] = await Promise.all([
    rows(ctx.db, `SELECT m.*, (SELECT count(*)::int FROM installation_evidence e WHERE e.milestone_id = m.id AND e.removed_at IS NULL AND e.kind = 'photo') AS photo_count,
        (SELECT count(*)::int FROM installation_checklists c WHERE c.milestone_id = m.id AND c.required AND NOT c.checked) AS open_checklist,
        (m.status NOT IN ('approved') AND m.planned_end < current_date) AS overdue
      FROM project_milestones m WHERE m.project_id = $1 ORDER BY m.sequence`, [id]),
    rows(ctx.db, `SELECT t.*, u.name, u.email, u.phone, u.partner_id FROM project_team t JOIN users u ON u.id = t.user_id WHERE t.project_id = $1 ORDER BY t.team_role, u.name`, [id]),
    rows(ctx.db, `SELECT i.*, u.name AS raised_by_name FROM project_issues i LEFT JOIN users u ON u.id = i.raised_by WHERE i.project_id = $1 ORDER BY i.status, i.created_at DESC`, [id]),
    rows(ctx.db, `SELECT i.*, u.name AS inspector_name, m.name AS milestone_name, m.phase FROM inspections i LEFT JOIN users u ON u.id = i.inspector_id
      LEFT JOIN project_milestones m ON m.id = i.milestone_id WHERE i.project_id = $1 ORDER BY m.sequence, i.attempt`, [id]),
    rows(ctx.db, `SELECT e.id, e.file_id, e.caption, e.captured_at, e.created_at, e.milestone_id, e.purpose, u.name AS uploaded_by_name FROM installation_evidence e
      LEFT JOIN users u ON u.id = e.uploaded_by WHERE e.project_id = $1 AND e.kind = 'photo' AND e.removed_at IS NULL ORDER BY e.created_at DESC LIMIT 12`, [id]),
    isPartner ? [] : rows(ctx.db, `SELECT pa.*, pt.legal_name AS partner_name FROM partner_assignments pa JOIN partners pt ON pt.id = pa.partner_id WHERE pa.project_id = $1 ORDER BY pa.created_at DESC`, [id]),
    rows(ctx.db, 'SELECT * FROM installation_checklists WHERE project_id = $1 ORDER BY sort', [id]),
  ]);
  const finance = isPartner && !hasPerm(ctx, 'finance.view') ? null : await one(ctx.db, `SELECT COALESCE(sum(amount_due),0) AS total_due, COALESCE(sum(amount_verified - amount_refunded),0) AS verified,
      COALESCE(sum(amount_due) FILTER (WHERE status = 'overdue'),0) AS overdue_amount, count(*) FILTER (WHERE status = 'overdue')::int AS overdue_count
    FROM payment_milestones WHERE project_id = $1`, [id]);
  const paymentMilestones = await rows(ctx.db, 'SELECT * FROM payment_milestones WHERE project_id = $1 ORDER BY sequence', [id]);
  const handover = await maybeOne(ctx.db, 'SELECT * FROM handover_records WHERE project_id = $1', [id]);
  const defects = await rows(ctx.db, `SELECT d.*, (SELECT json_agg(ca ORDER BY ca.created_at) FROM corrective_actions ca WHERE ca.defect_id = d.id) AS corrective_actions FROM defects d WHERE d.project_id = $1 ORDER BY d.created_at DESC`, [id]);
  const approvedCount = milestones.filter((m) => m.status === 'approved').length;
  const daysLate = p.target_completion && p.status !== 'project_completed' && p.target_completion < today()
    ? Math.round((Date.now() - new Date(p.target_completion).getTime()) / 86400000) : 0;
  const risk = computeRisk({
    overdueMilestones: milestones.filter((m) => m.overdue).length, daysLate,
    criticalIssues: issues.filter((i) => i.status !== 'resolved' && ['high', 'critical'].includes(i.severity)).length,
    overduePayments: finance?.overdue_count ?? 0, openDefects: defects.filter((d) => !['verified', 'closed'].includes(d.status)).length,
  });
  const next = nextStatus(p.status, p.resume_status);
  const nextUnmet = next && !['project_completed', 'cancelled'].includes(p.status) ? await projectGuards(ctx, p, next) : [];
  const nextAction = next ? (nextUnmet.length ? nextUnmet[0] : `Ready to move to ${PROJECT_STATUS_LABELS[next]}`) : 'Project complete';
  const result: any = {
    ...p, status_label: PROJECT_STATUS_LABELS[p.status], milestones: milestones.map((m) => ({ ...m, checklist: checklists.filter((c) => c.milestone_id === m.id) })),
    team, issues, inspections, defects, latest_photos: photos, assignments, finance, payment_milestones: paymentMilestones, handover,
    completion_pct: milestones.length ? Math.round((approvedCount / milestones.length) * 100) : 0,
    risk, days_late: daysLate, next_status: next, next_status_label: next ? PROJECT_STATUS_LABELS[next] : null, next_unmet: nextUnmet, next_action: nextAction,
    flow: PROJECT_FLOW.map((s) => ({ key: s, label: PROJECT_STATUS_LABELS[s] })),
  };
  if (isPartner) {
    delete result.contract_value;
    result.payment_milestones = paymentMilestones.map((m) => ({ name: m.name, status: m.status, sequence: m.sequence, due_date: m.due_date }));
  }
  return result;
}

registerApprovalHandler('project_scope_change', {
  onApprove: async (ctx, a: Approval) => {
    const p = await lockOr404<any>(ctx, 'projects', a.entity_id, 'Project');
    const change = a.requested_change;
    const verified = await one(ctx.db, `SELECT COALESCE(sum(amount - amount_refunded),0) AS v FROM payments WHERE project_id = $1 AND status IN ('verified','partially_refunded','refunded')`, [p.id]);
    if (Number(change.new_contract_value) < Number(verified.v)) throw ruleViolation('New contract value cannot be below verified collections');
    await ctx.db.query('UPDATE projects SET contract_value = $2 WHERE id = $1', [p.id, change.new_contract_value]);
    // Unpaid milestones are re-scaled proportionally to absorb the change.
    await rescalePaymentMilestones(ctx, p.id, Number(change.new_contract_value));
    await audit(ctx, 'project.scope_changed', 'project', p.id, { contract_value: p.contract_value }, { contract_value: change.new_contract_value, scope: change.description }, { approvalId: a.id });
  },
});

export function registerProjectRoutes(r: Router) {
  r.get('/api/projects', { perm: ['projects.view_all', 'projects.view_assigned'] }, async (ctx, req) => {
    const isPartner = !!ctx.actor.partnerId;
    return runList(ctx, {
      from: `projects p JOIN customers c ON c.id = p.customer_id LEFT JOIN partners pa ON pa.id = p.partner_id LEFT JOIN users pm ON pm.id = p.project_manager_id`,
      select: `p.id, p.number, p.name, p.status, p.city, p.state, p.lift_category, p.target_start, p.target_completion, p.created_at, p.partner_id,
               ${isPartner ? 'NULL::numeric' : 'p.contract_value'} AS contract_value, c.name AS customer_name, pa.legal_name AS partner_name, pm.name AS project_manager_name,
               (SELECT round(100.0 * count(*) FILTER (WHERE m.status = 'approved') / NULLIF(count(*),0)) FROM project_milestones m WHERE m.project_id = p.id) AS completion_pct,
               (p.target_completion < current_date AND p.status NOT IN ('project_completed','cancelled')) AS delayed`,
      search: ['p.number', 'p.name', 'c.name', 'p.city', 'pa.legal_name'],
      filters: { status: 'p.status', partner_id: 'p.partner_id', city: 'p.city', state: 'p.state', project_manager_id: 'p.project_manager_id', customer_id: 'p.customer_id', lift_category: 'p.lift_category' },
      sorts: { created_at: 'p.created_at', number: 'p.number', target_completion: 'p.target_completion', contract_value: 'p.contract_value', status: 'p.status' },
      ranges: { created: 'p.created_at', target: 'p.target_completion' },
      defaultSort: 'p.created_at',
      where: [projectScope(ctx), ...((req.query as any).delayed === 'true' ? [{ sql: `p.target_completion < current_date AND p.status NOT IN ('project_completed','cancelled')`, params: [] }] : [])],
    }, req.query as any);
  });

  r.post('/api/projects', { perm: 'projects.create', internal: true }, async (ctx, req) => {
    const body = parse(z.object({
      quotation_id: z.string().uuid(), name: z.string().max(200).optional().nullable(), project_manager_id: z.string().uuid().optional().nullable(),
      target_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(), target_completion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
    }), req.body);
    return createProjectFromQuotation(ctx, body.quotation_id, body);
  });

  r.get('/api/projects/:id', { perm: ['projects.view_all', 'projects.view_assigned'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    await assertEntityAccess(ctx, 'project', id);
    return getProjectDetail(ctx, id);
  });

  r.patch('/api/projects/:id', { perm: 'projects.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({
      name: z.string().min(2).max(200).optional(), project_manager_id: z.string().uuid().optional(),
      target_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), target_completion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      site_address: z.string().max(500).optional(), customer_rating: z.coerce.number().int().min(1).max(5).optional(), customer_feedback: z.string().max(4000).optional(),
    }), req.body);
    const before = await lockOr404<any>(ctx, 'projects', id, 'Project');
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const [k, v] of Object.entries(body)) {
      params.push(v);
      sets.push(`${k} = $${params.length}`);
    }
    if (!sets.length) return before;
    const after = await one(ctx.db, `UPDATE projects SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params);
    if (body.project_manager_id && body.project_manager_id !== before.project_manager_id) {
      await ctx.db.query(`INSERT INTO project_team (project_id, user_id, org_id, team_role, added_by) VALUES ($1,$2,$3,'project_manager',$4) ON CONFLICT DO NOTHING`, [id, body.project_manager_id, ctx.actor.orgId, ctx.actor.userId]);
    }
    const d = changes(before, after);
    await audit(ctx, 'project.updated', 'project', id, d.before, d.after);
    return after;
  });

  r.post('/api/projects/:id/contract', { perm: 'projects.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ contract_reference: z.string().min(2).max(100), contract_signed_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }), req.body);
    const p = await lockOr404<any>(ctx, 'projects', id, 'Project');
    if (body.contract_signed_at > today()) throw badRequest('Signing date cannot be in the future');
    await ctx.db.query('UPDATE projects SET contract_reference = $2, contract_signed_at = $3 WHERE id = $1', [id, body.contract_reference, body.contract_signed_at]);
    await audit(ctx, 'project.contract_recorded', 'project', id, { contract_reference: p.contract_reference }, body);
    await logActivity(ctx, 'project', id, 'system', `Customer contract ${body.contract_reference} recorded (signed ${body.contract_signed_at})`);
  });

  r.post('/api/projects/:id/advance', { perm: 'projects.manage', internal: true }, async (ctx, req) => {
    const { note } = parse(z.object({ note: z.string().max(1000).optional().nullable() }), req.body);
    await advanceProject(ctx, (req.params as any).id, note);
    return getProjectDetail(ctx, (req.params as any).id);
  });

  r.post('/api/projects/:id/team', { perm: ['projects.manage', 'partner_portal.manage_team'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ user_id: z.string().uuid(), team_role: z.enum(['technician', 'inspector', 'supervisor', 'project_manager']) }), req.body);
    await assertEntityAccess(ctx, 'project', id);
    const u = await maybeOne(ctx.db, 'SELECT id, name, partner_id, customer_id, status FROM users WHERE id = $1', [body.user_id]);
    if (!u || u.status !== 'active' || u.customer_id) throw badRequest('User must be an active staff or partner user');
    if (ctx.actor.partnerId) {
      // Partner admins staff their own technicians only.
      if (u.partner_id !== ctx.actor.partnerId || !['technician', 'supervisor'].includes(body.team_role)) throw forbidden('Partners can only allocate their own technicians');
    } else {
      const p = await one(ctx.db, 'SELECT partner_id FROM projects WHERE id = $1', [id]);
      if (u.partner_id && u.partner_id !== p.partner_id) throw forbidden('Technicians of another partner cannot be added');
    }
    await ctx.db.query(`INSERT INTO project_team (project_id, user_id, org_id, team_role, added_by) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (project_id, user_id) DO UPDATE SET team_role = EXCLUDED.team_role`,
      [id, body.user_id, ctx.actor.orgId, body.team_role, ctx.actor.userId]);
    await audit(ctx, 'project.team_added', 'project', id, null, body);
    await logActivity(ctx, 'project', id, 'system', `${u.name} added as ${body.team_role}`, { partnerVisible: true });
    await notify(ctx, [body.user_id], 'project.team', `You were added to a project team`, { entityType: 'project', entityId: id });
  });

  r.delete('/api/projects/:id/team/:userId', { perm: ['projects.manage', 'partner_portal.manage_team'] }, async (ctx, req) => {
    const { id, userId } = req.params as { id: string; userId: string };
    await assertEntityAccess(ctx, 'project', id);
    if (ctx.actor.partnerId) {
      const u = await maybeOne(ctx.db, 'SELECT partner_id FROM users WHERE id = $1', [userId]);
      if (u?.partner_id !== ctx.actor.partnerId) throw forbidden();
    }
    await ctx.db.query('DELETE FROM project_team WHERE project_id = $1 AND user_id = $2', [id, userId]);
    await audit(ctx, 'project.team_removed', 'project', id, { user_id: userId }, null);
  });

  r.post('/api/projects/:id/scope-change', { perm: 'projects.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ new_contract_value: z.coerce.number().positive(), description: z.string().min(5).max(4000) }), req.body);
    const p = await getOr404<any>(ctx, 'projects', id, 'Project');
    return requestApproval(ctx, {
      type: 'project_scope_change', entityType: 'project', entityId: id, title: `${p.number} scope change: ₹${p.contract_value} → ₹${body.new_contract_value}`,
      requiredPermission: 'quotations.approve_exception', requestedChange: { ...body, previous_contract_value: p.contract_value }, reason: body.description,
    });
  });

  // Project tasks (work breakdown with dependencies) ----------------------------
  r.post('/api/projects/:id/tasks', { perm: ['projects.manage', 'installation.execute'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    await assertEntityAccess(ctx, 'project', id);
    const body = parse(z.object({
      title: z.string().min(2).max(300), description: z.string().max(4000).optional().nullable(), milestone_id: z.string().uuid().optional().nullable(),
      assigned_to: z.string().uuid().optional().nullable(), due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
      depends_on: z.array(z.string().uuid()).max(20).default([]), client_ref: z.string().max(80).optional().nullable(),
    }), req.body);
    if (body.client_ref) {
      const dup = await maybeOne(ctx.db, 'SELECT * FROM project_tasks WHERE project_id = $1 AND client_ref = $2', [id, body.client_ref]);
      if (dup) return dup; // idempotent offline sync
    }
    const tid = (await one(ctx.db, 'SELECT gen_random_uuid() AS id')).id;
    await ctx.db.query(`INSERT INTO project_tasks (id, org_id, project_id, milestone_id, title, description, assigned_to, due_date, depends_on, created_by, client_ref)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [tid, ctx.actor.orgId, id, body.milestone_id ?? null, body.title, body.description ?? null, body.assigned_to ?? null, body.due_date ?? null, body.depends_on, ctx.actor.userId, body.client_ref ?? null]);
    if (body.assigned_to) await notify(ctx, [body.assigned_to], 'task.assigned', `Task: ${body.title}`, { entityType: 'project', entityId: id });
    return one(ctx.db, 'SELECT * FROM project_tasks WHERE id = $1', [tid]);
  });

  r.get('/api/projects/:id/tasks', { perm: ['projects.view_all', 'projects.view_assigned'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    await assertEntityAccess(ctx, 'project', id);
    return rows(ctx.db, `SELECT t.*, u.name AS assigned_to_name, m.name AS milestone_name FROM project_tasks t LEFT JOIN users u ON u.id = t.assigned_to
      LEFT JOIN project_milestones m ON m.id = t.milestone_id WHERE t.project_id = $1 ORDER BY t.status = 'done', t.due_date NULLS LAST`, [id]);
  });

  r.patch('/api/project-tasks/:id', { perm: ['projects.manage', 'installation.execute'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ status: z.enum(['open', 'in_progress', 'blocked', 'done', 'cancelled']) }), req.body);
    const t = await lockOr404<any>(ctx, 'project_tasks', id, 'Task');
    await assertEntityAccess(ctx, 'project', t.project_id);
    if (body.status === 'done' && t.depends_on?.length) {
      const pending = await one(ctx.db, `SELECT count(*)::int AS n FROM project_tasks WHERE id = ANY($1) AND status NOT IN ('done','cancelled')`, [t.depends_on]);
      if (pending.n) throw ruleViolation('Dependent tasks must be completed first', { pending: pending.n });
    }
    await ctx.db.query(`UPDATE project_tasks SET status = $2, completed_at = CASE WHEN $2 = 'done' THEN now() ELSE NULL END WHERE id = $1`, [id, body.status]);
    await audit(ctx, 'project_task.status_changed', 'project', t.project_id, { task: id, status: t.status }, { status: body.status });
  });

  r.get('/api/project-meta', { perm: ['projects.view_all', 'projects.view_assigned'] }, async (ctx) => ({
    statuses: Object.entries(PROJECT_STATUS_LABELS).map(([key, label]) => ({ key, label })),
    managers: ctx.actor.partnerId ? [] : await rows(ctx.db, `SELECT DISTINCT u.id, u.name FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN role_permissions rp ON rp.role_id = ur.role_id
      WHERE rp.permission_key = 'projects.manage' AND u.status = 'active' AND u.partner_id IS NULL ORDER BY u.name`),
    staff: await rows(ctx.db, `SELECT u.id, u.name, u.partner_id, array_agg(DISTINCT r.key) AS roles FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
      WHERE u.status = 'active' AND u.customer_id IS NULL AND r.key IN ('technician','quality_inspector','operations_manager','service_technician') GROUP BY u.id ORDER BY u.name`),
  }));
}
