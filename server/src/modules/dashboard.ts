import { z } from 'zod';
import { one, rows } from '../db/pool.js';
import { addDays, today } from '../lib/core.js';
import { hasPerm, type Ctx } from '../lib/ctx.js';
import { parse, type Router } from '../http/router.js';

const filterSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  city: z.string().max(100).optional(),
  state: z.string().max(100).optional(),
  partner_id: z.string().uuid().optional(),
  owner_id: z.string().uuid().optional(),
  lift_category: z.string().max(60).optional(),
});
type Filters = z.infer<typeof filterSchema> & { from: string; to: string };

/** Small helper building parameterised WHERE fragments. */
class Where {
  parts: string[] = [];
  params: unknown[] = [];
  add(sql: string, ...vals: unknown[]) {
    let s = sql;
    for (const v of vals) {
      this.params.push(v);
      s = s.replace('?', `$${this.params.length}`);
    }
    this.parts.push(s);
    return this;
  }
  get sql() {
    return this.parts.length ? this.parts.join(' AND ') : 'true';
  }
}

async function salesSection(ctx: Ctx, f: Filters) {
  const w = new Where().add('l.created_at >= ?::date', f.from).add('l.created_at < ?::date + 1', f.to).add('l.archived_at IS NULL');
  if (!hasPerm(ctx, 'leads.view_all')) w.add('(l.owner_id = ? OR l.created_by = ?)', ctx.actor.userId, ctx.actor.userId);
  if (f.city) w.add('l.city = ?', f.city);
  if (f.state) w.add('l.state = ?', f.state);
  if (f.owner_id) w.add('l.owner_id = ?', f.owner_id);
  const totals = await one(ctx.db, `SELECT count(*)::int AS leads, count(*) FILTER (WHERE l.converted_at IS NOT NULL)::int AS converted,
      count(*) FILTER (WHERE l.stage_key = 'lost')::int AS lost FROM leads l WHERE ${w.sql}`, w.params);
  const bySource = await rows(ctx.db, `SELECT COALESCE(s.name, 'Unknown') AS label, count(*)::int AS value, count(*) FILTER (WHERE l.converted_at IS NOT NULL)::int AS converted
    FROM leads l LEFT JOIN lead_sources s ON s.id = l.source_id WHERE ${w.sql} GROUP BY 1 ORDER BY 2 DESC`, w.params);
  const byStage = await rows(ctx.db, `SELECT st.name AS label, st.key, count(l.id)::int AS value FROM lead_stages st LEFT JOIN leads l ON l.stage_key = st.key AND ${w.sql}
    GROUP BY st.key, st.name, st.sort ORDER BY st.sort`, w.params);
  const ow = new Where().add('o.closed_at IS NULL');
  if (!hasPerm(ctx, 'opportunities.view_all')) ow.add('(o.owner_id = ? OR o.created_by = ?)', ctx.actor.userId, ctx.actor.userId);
  if (f.city) ow.add('o.city = ?', f.city);
  if (f.owner_id) ow.add('o.owner_id = ?', f.owner_id);
  const pipeline = await one(ctx.db, `SELECT count(*)::int AS open, COALESCE(sum(expected_value),0) AS value, COALESCE(sum(expected_value * probability / 100.0),0) AS weighted
    FROM opportunities o WHERE ${ow.sql}`, ow.params);
  const ww = new Where().add('o.closed_at >= ?::date', f.from).add('o.closed_at < ?::date + 1', f.to).add(`o.stage_key = 'closed_won'`);
  if (!hasPerm(ctx, 'opportunities.view_all')) ww.add('(o.owner_id = ? OR o.created_by = ?)', ctx.actor.userId, ctx.actor.userId);
  const won = await one(ctx.db, `SELECT count(*)::int AS n, COALESCE(sum(expected_value),0) AS value FROM opportunities o WHERE ${ww.sql}`, ww.params);
  const qw = new Where().add('q.issued_at >= ?::date', f.from).add('q.issued_at < ?::date + 1', f.to);
  const quotes = hasPerm(ctx, 'quotations.view') ? await one(ctx.db, `SELECT count(*)::int AS issued, count(*) FILTER (WHERE q.status IN ('accepted','converted'))::int AS accepted,
      COALESCE(sum(v.total),0) AS issued_value FROM quotations q JOIN quotation_versions v ON v.id = q.current_version_id WHERE ${qw.sql}`, qw.params) : null;
  const fw = new Where().add(`a.status = 'open'`).add('a.due_at < now()').add(`a.type IN ('follow_up','task','call','site_visit','meeting')`);
  if (!hasPerm(ctx, 'leads.view_all')) fw.add('a.assigned_to = ?', ctx.actor.userId);
  const overdueFollowUps = await one(ctx.db, `SELECT count(*)::int AS n FROM activities a WHERE ${fw.sql}`, fw.params);
  return {
    leads: totals.leads, converted: totals.converted, lost: totals.lost, conversion_rate: totals.leads ? Math.round((totals.converted / totals.leads) * 1000) / 10 : null,
    by_source: bySource, by_stage: byStage, pipeline, won, quotations: quotes, overdue_follow_ups: overdueFollowUps.n,
  };
}

async function projectSection(ctx: Ctx, f: Filters) {
  const w = new Where().add(`p.status <> 'cancelled'`);
  if (f.city) w.add('p.city = ?', f.city);
  if (f.state) w.add('p.state = ?', f.state);
  if (f.partner_id) w.add('p.partner_id = ?', f.partner_id);
  if (f.lift_category) w.add('p.lift_category = ?', f.lift_category);
  if (!hasPerm(ctx, 'projects.view_all') && !hasPerm(ctx, 'partner_portal.access')) w.add('(p.project_manager_id = ? OR p.id IN (SELECT project_id FROM project_team WHERE user_id = ?))', ctx.actor.userId, ctx.actor.userId);
  const byStatus = await rows(ctx.db, `SELECT p.status AS key, count(*)::int AS value FROM projects p WHERE ${w.sql} GROUP BY p.status`, w.params);
  const kpi = await one(ctx.db, `SELECT count(*) FILTER (WHERE p.status NOT IN ('project_completed'))::int AS active,
      count(*) FILTER (WHERE p.status NOT IN ('project_completed') AND p.target_completion < current_date)::int AS delayed,
      count(*) FILTER (WHERE p.status = 'rectification')::int AS in_rectification,
      count(*) FILTER (WHERE p.status = 'project_completed' AND p.completed_at >= $${w.params.length + 1}::date AND p.completed_at < $${w.params.length + 2}::date + 1)::int AS completed_in_period,
      count(*) FILTER (WHERE p.status NOT IN ('project_completed') AND p.partner_id IS NULL)::int AS awaiting_partner
    FROM projects p WHERE ${w.sql}`, [...w.params, f.from, f.to]);
  const pendingApprovals = await one(ctx.db, `SELECT count(*)::int AS n FROM project_milestones m JOIN projects p ON p.id = m.project_id WHERE m.status = 'submitted' AND ${w.sql}`, w.params);
  const openInspections = await one(ctx.db, `SELECT count(*)::int AS n FROM inspections i JOIN projects p ON p.id = i.project_id JOIN project_milestones m ON m.id = i.milestone_id
    WHERE i.result = 'pending' AND m.status IN ('in_progress','submitted') AND ${w.sql}`, w.params);
  const openDefects = await one(ctx.db, `SELECT count(*)::int AS n, count(*) FILTER (WHERE d.classification IN ('critical','safety'))::int AS critical FROM defects d JOIN projects p ON p.id = d.project_id
    WHERE d.status NOT IN ('verified','closed') AND ${w.sql}`, w.params);
  return { by_status: byStatus, ...kpi, milestones_awaiting_approval: pendingApprovals.n, inspections_due: openInspections.n, open_defects: openDefects.n, critical_defects: openDefects.critical };
}

async function partnerSection(ctx: Ctx, f: Filters) {
  const w = new Where();
  if (f.state) w.add('p.state = ?', f.state);
  const kpi = await one(ctx.db, `SELECT count(*) FILTER (WHERE p.stage = 'active')::int AS active,
      count(*) FILTER (WHERE p.stage IN ('application_received','documents_pending','under_verification','technical_assessment','commercial_review'))::int AS onboarding,
      count(*) FILTER (WHERE p.stage = 'active' AND p.compliance_status <> 'compliant')::int AS non_compliant_active,
      count(*) FILTER (WHERE p.stage = 'suspended')::int AS suspended FROM partners p WHERE ${w.sql}`, w.params);
  const expiring = await one(ctx.db, `SELECT count(*)::int AS n FROM partner_licences l WHERE l.verification_status = 'verified' AND l.expiry_date BETWEEN current_date AND current_date + 30`);
  const pendingLicences = await one(ctx.db, `SELECT count(*)::int AS n FROM partner_licences WHERE verification_status = 'pending'`);
  const top = await rows(ctx.db, `SELECT p.id, p.legal_name AS label, p.performance_score AS value, p.tier,
      (SELECT count(*)::int FROM projects pr WHERE pr.partner_id = p.id AND pr.status NOT IN ('project_completed','cancelled')) AS active_projects
    FROM partners p WHERE p.stage = 'active' AND ${w.sql} ORDER BY p.performance_score DESC NULLS LAST LIMIT 8`, w.params);
  return { ...kpi, licences_expiring_30d: expiring.n, licences_pending_verification: pendingLicences.n, top_partners: top };
}

async function financeSection(ctx: Ctx, f: Filters) {
  const pw = new Where().add(`p.status <> 'cancelled'`);
  if (f.city) pw.add('p.city = ?', f.city);
  if (f.partner_id) pw.add('p.partner_id = ?', f.partner_id);
  const n = pw.params.length;
  const collected = await one(ctx.db, `SELECT COALESCE(sum(pay.amount - pay.amount_refunded),0) AS amount, count(*)::int AS n FROM payments pay JOIN projects p ON p.id = pay.project_id
    WHERE pay.status IN ('verified','partially_refunded') AND pay.verified_at >= $${n + 1}::date AND pay.verified_at < $${n + 2}::date + 1 AND ${pw.sql}`, [...pw.params, f.from, f.to]);
  const recv = await one(ctx.db, `SELECT COALESCE(sum(m.amount_due - m.amount_verified + m.amount_refunded) FILTER (WHERE m.due_date IS NOT NULL AND m.status NOT IN ('verified','refunded')),0) AS receivable,
      COALESCE(sum(m.amount_due - m.amount_verified + m.amount_refunded) FILTER (WHERE m.status = 'overdue'),0) AS overdue,
      count(*) FILTER (WHERE m.status = 'overdue')::int AS overdue_count FROM payment_milestones m JOIN projects p ON p.id = m.project_id WHERE ${pw.sql}`, pw.params);
  const pending = await one(ctx.db, `SELECT count(*)::int AS n, COALESCE(sum(pay.amount),0) AS amount FROM payments pay JOIN projects p ON p.id = pay.project_id
    WHERE pay.status IN ('proof_submitted','under_verification') AND ${pw.sql}`, pw.params);
  const contract = await one(ctx.db, `SELECT COALESCE(sum(p.contract_value),0) AS value FROM projects p WHERE p.created_at >= $${n + 1}::date AND p.created_at < $${n + 2}::date + 1 AND ${pw.sql}`, [...pw.params, f.from, f.to]);
  return { collected_in_period: collected.amount, collections_count: collected.n, receivable: recv.receivable, overdue: recv.overdue, overdue_count: recv.overdue_count,
    pending_verification: pending, booked_contract_value: contract.value };
}

async function commissionSection(ctx: Ctx) {
  return one(ctx.db, `SELECT COALESCE(sum(calculated_amount + adjustments_total) FILTER (WHERE status IN ('accrued','under_review')),0) AS awaiting_approval,
      COALESCE(sum(approved_amount - paid_amount) FILTER (WHERE status IN ('approved','partially_paid')),0) AS payable,
      COALESCE(sum(paid_amount),0) AS paid FROM commission_entries WHERE direction = 'payable_to_partner'`);
}

async function maintenanceSection(ctx: Ctx, f: Filters) {
  const w = new Where();
  if (f.city) w.add('a.city = ?', f.city);
  if (f.partner_id) w.add('a.service_partner_id = ?', f.partner_id);
  const amc = await one(ctx.db, `SELECT count(*) FILTER (WHERE m.status = 'active')::int AS active, count(*) FILTER (WHERE m.status = 'active' AND m.contract_type <> 'warranty')::int AS paid_active,
      count(*) FILTER (WHERE m.status = 'active' AND m.end_date BETWEEN current_date AND current_date + 60)::int AS expiring_60d,
      COALESCE(sum(m.contract_value - m.discount_amount) FILTER (WHERE m.status = 'active'),0) AS active_value
    FROM amc_contracts m JOIN assets a ON a.id = m.asset_id WHERE ${w.sql}`, w.params);
  const tickets = await one(ctx.db, `SELECT count(*) FILTER (WHERE t.status NOT IN ('closed'))::int AS open,
      count(*) FILTER (WHERE t.status NOT IN ('resolved','customer_confirmation','closed') AND t.target_resolution_at < now())::int AS sla_breached,
      count(*) FILTER (WHERE t.severity = 'critical' AND t.status NOT IN ('closed','resolved','customer_confirmation'))::int AS critical_open
    FROM service_tickets t JOIN assets a ON a.id = t.asset_id WHERE ${w.sql}`, w.params);
  const pm = await one(ctx.db, `SELECT count(*) FILTER (WHERE s.status IN ('planned','scheduled') AND s.due_date <= current_date + 7)::int AS due_7d,
      count(*) FILTER (WHERE s.status = 'overdue')::int AS overdue FROM preventive_maintenance_schedules s JOIN assets a ON a.id = s.asset_id WHERE ${w.sql}`, w.params);
  const assets = await one(ctx.db, `SELECT count(*)::int AS n, count(*) FILTER (WHERE a.warranty_end >= current_date)::int AS under_warranty FROM assets a WHERE a.status <> 'decommissioned' AND ${w.sql}`, w.params);
  return { amc, tickets, pm, assets };
}

async function trend(ctx: Ctx) {
  const start = addDays(today().slice(0, 8) + '01', 0);
  const months = await rows(ctx.db, `SELECT to_char(m, 'YYYY-MM') AS month FROM generate_series(date_trunc('month', $1::date) - interval '11 months', date_trunc('month', $1::date), interval '1 month') m`, [start]);
  const out: Record<string, any>[] = months.map((m) => ({ month: m.month }));
  if (hasPerm(ctx, 'leads.view_all')) {
    const leads = await rows(ctx.db, `SELECT to_char(created_at, 'YYYY-MM') AS month, count(*)::int AS n FROM leads WHERE created_at >= date_trunc('month', current_date) - interval '11 months' GROUP BY 1`);
    for (const o of out) o.leads = leads.find((l) => l.month === o.month)?.n ?? 0;
  }
  if (hasPerm(ctx, 'dashboard.view_finance')) {
    const col = await rows(ctx.db, `SELECT to_char(verified_at, 'YYYY-MM') AS month, COALESCE(sum(amount - amount_refunded),0) AS amount FROM payments
      WHERE status IN ('verified','partially_refunded') AND verified_at >= date_trunc('month', current_date) - interval '11 months' GROUP BY 1`);
    for (const o of out) o.collections = Number(col.find((c) => c.month === o.month)?.amount ?? 0);
  }
  return out;
}

export function registerDashboardRoutes(r: Router) {
  r.get('/api/dashboard', { perm: 'dashboard.view', internal: true }, async (ctx, req) => {
    const q = parse(filterSchema, req.query);
    const f: Filters = { ...q, from: q.from ?? addDays(today(), -29), to: q.to ?? today() };
    const out: Record<string, unknown> = { filters: f, generated_at: new Date().toISOString() };
    if (hasPerm(ctx, 'leads.view_all') || hasPerm(ctx, 'leads.view_own')) out.sales = await salesSection(ctx, f);
    if (hasPerm(ctx, 'projects.view_all') || hasPerm(ctx, 'projects.view_assigned')) out.projects = await projectSection(ctx, f);
    if (hasPerm(ctx, 'partners.view')) out.partners = await partnerSection(ctx, f);
    if (hasPerm(ctx, 'dashboard.view_finance')) out.finance = await financeSection(ctx, f);
    if (hasPerm(ctx, 'commissions.view') && hasPerm(ctx, 'dashboard.view_finance')) out.commissions = await commissionSection(ctx);
    if (hasPerm(ctx, 'maintenance.view')) out.maintenance = await maintenanceSection(ctx, f);
    const perms = [...ctx.actor.permissions];
    out.approvals_waiting = (await one(ctx.db, `SELECT count(*)::int AS n FROM approvals WHERE status IN ('submitted','under_review') AND required_permission = ANY($1) AND requested_by <> $2`,
      [perms, ctx.actor.userId])).n;
    out.my_open_tasks = (await one(ctx.db, `SELECT count(*)::int AS n, count(*) FILTER (WHERE due_at < now())::int AS overdue FROM activities WHERE status = 'open' AND assigned_to = $1`, [ctx.actor.userId]));
    out.trend = await trend(ctx);
    return out;
  });

  r.get('/api/dashboard/filters', { perm: 'dashboard.view', internal: true }, async (ctx) => ({
    cities: (await rows(ctx.db, `SELECT DISTINCT city FROM (SELECT city FROM leads UNION SELECT city FROM projects) c WHERE city IS NOT NULL ORDER BY city LIMIT 200`)).map((c) => c.city),
    states: (await rows(ctx.db, `SELECT DISTINCT state FROM (SELECT state FROM leads UNION SELECT state FROM projects) s WHERE state IS NOT NULL ORDER BY state LIMIT 100`)).map((s) => s.state),
    partners: hasPerm(ctx, 'partners.view') ? await rows(ctx.db, `SELECT id, legal_name FROM partners WHERE stage IN ('active','approved','suspended') ORDER BY legal_name`) : [],
    owners: hasPerm(ctx, 'leads.view_all') ? await rows(ctx.db, `SELECT DISTINCT u.id, u.name FROM users u JOIN leads l ON l.owner_id = u.id ORDER BY u.name`) : [],
  }));
}
