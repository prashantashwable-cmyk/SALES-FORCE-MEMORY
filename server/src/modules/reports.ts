import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import { addDays, audit, today } from '../lib/core.js';
import { hasPerm, type Ctx } from '../lib/ctx.js';
import { forbidden, notFound } from '../lib/errors.js';
import { toCsv } from '../lib/lead-logic.js';
import { inr, simplePdf } from '../lib/pdf.js';
import { parse, RawResponse, type Router } from '../http/router.js';

interface Column { key: string; label: string; type?: 'text' | 'number' | 'money' | 'date' | 'percent' }
interface Params { from: string; to: string; city?: string; state?: string; partner_id?: string; owner_id?: string; status?: string }
interface ReportDef {
  key: string;
  name: string;
  module: string;
  description: string;
  perm: string[];
  finance?: boolean;
  columns: Column[];
  query: (p: Params, ctx: Ctx) => { sql: string; params: unknown[] };
}

const money = (key: string, label: string): Column => ({ key, label, type: 'money' });
const num = (key: string, label: string): Column => ({ key, label, type: 'number' });
const pct = (key: string, label: string): Column => ({ key, label, type: 'percent' });
const date = (key: string, label: string): Column => ({ key, label, type: 'date' });
const text = (key: string, label: string): Column => ({ key, label });

/** Optional filter helper: appends `AND expr = $n` when a value is present. */
function opt(params: unknown[], expr: string, value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  params.push(value);
  return ` AND ${expr} = $${params.length}`;
}

export const REPORTS: ReportDef[] = [
  {
    key: 'lead_source_performance', name: 'Lead source performance', module: 'Sales', perm: ['reports.view'], description: 'Leads, conversions and pipeline value by source',
    columns: [text('source', 'Source'), num('leads', 'Leads'), num('converted', 'Converted'), pct('conversion_rate', 'Conversion %'), num('lost', 'Lost'), money('won_value', 'Won value')],
    query: (p) => { const params: unknown[] = [p.from, p.to]; return { params, sql: `SELECT COALESCE(s.name,'Unknown') AS source, count(l.id)::int AS leads, count(l.converted_at)::int AS converted,
      round(100.0 * count(l.converted_at) / NULLIF(count(l.id),0), 1) AS conversion_rate, count(*) FILTER (WHERE l.stage_key = 'lost')::int AS lost,
      COALESCE(sum(o.expected_value) FILTER (WHERE o.stage_key = 'closed_won'),0) AS won_value
      FROM leads l LEFT JOIN lead_sources s ON s.id = l.source_id LEFT JOIN opportunities o ON o.lead_id = l.id
      WHERE l.created_at >= $1::date AND l.created_at < $2::date + 1${opt(params, 'l.city', p.city)}${opt(params, 'l.state', p.state)} GROUP BY 1 ORDER BY leads DESC` }; },
  },
  {
    key: 'executive_conversion', name: 'Sales executive conversion', module: 'Sales', perm: ['reports.view'], description: 'Lead handling and conversion per owner',
    columns: [text('owner', 'Owner'), num('leads', 'Leads'), num('converted', 'Converted'), pct('conversion_rate', 'Conversion %'), num('overdue_follow_ups', 'Overdue follow-ups'), money('pipeline', 'Open pipeline')],
    query: (p) => ({ params: [p.from, p.to], sql: `SELECT COALESCE(u.name,'Unassigned') AS owner, count(l.id)::int AS leads, count(l.converted_at)::int AS converted,
      round(100.0 * count(l.converted_at) / NULLIF(count(l.id),0), 1) AS conversion_rate,
      (SELECT count(*)::int FROM activities a WHERE a.assigned_to = u.id AND a.status = 'open' AND a.due_at < now()) AS overdue_follow_ups,
      (SELECT COALESCE(sum(expected_value),0) FROM opportunities o WHERE o.owner_id = u.id AND o.closed_at IS NULL) AS pipeline
      FROM leads l LEFT JOIN users u ON u.id = l.owner_id WHERE l.created_at >= $1::date AND l.created_at < $2::date + 1 GROUP BY u.id, u.name ORDER BY leads DESC` }),
  },
  {
    key: 'sales_pipeline', name: 'Sales pipeline by stage', module: 'Sales', perm: ['reports.view'], description: 'Open opportunities, value and probability-weighted value per stage',
    columns: [text('stage', 'Stage'), num('count', 'Opportunities'), money('value', 'Value'), money('weighted', 'Weighted value'), num('avg_age_days', 'Avg age (days)')],
    query: (p) => { const params: unknown[] = []; return { params, sql: `SELECT st.name AS stage, count(o.id)::int AS count, COALESCE(sum(o.expected_value),0) AS value,
      COALESCE(sum(o.expected_value * o.probability / 100.0),0) AS weighted, round(avg(current_date - o.created_at::date)) AS avg_age_days
      FROM opportunity_stages st LEFT JOIN opportunities o ON o.stage_key = st.key${opt(params, 'o.owner_id', p.owner_id)}${opt(params, 'o.city', p.city)}
      GROUP BY st.key, st.name, st.sort ORDER BY st.sort` }; },
  },
  {
    key: 'sales_forecast', name: 'Sales forecast', module: 'Sales', perm: ['reports.view'], description: 'Expected closes by month (weighted by stage probability)',
    columns: [text('month', 'Month'), num('opportunities', 'Opportunities'), money('value', 'Expected value'), money('weighted', 'Weighted forecast')],
    query: () => ({ params: [], sql: `SELECT to_char(date_trunc('month', expected_close_date), 'YYYY-MM') AS month, count(*)::int AS opportunities, COALESCE(sum(expected_value),0) AS value,
      COALESCE(sum(expected_value * probability / 100.0),0) AS weighted FROM opportunities WHERE closed_at IS NULL AND expected_close_date IS NOT NULL GROUP BY 1 ORDER BY 1` }),
  },
  {
    key: 'quotation_register', name: 'Quotation register', module: 'Sales', perm: ['reports.view'], description: 'All quotations in the period with value, discount and status',
    columns: [text('number', 'Quotation'), date('created', 'Created'), text('customer', 'Customer'), num('version', 'Version'), money('total', 'Total'), pct('discount_pct', 'Discount %'), text('status', 'Status'), date('valid_until', 'Valid until'), text('owner', 'Owner')],
    query: (p) => { const params: unknown[] = [p.from, p.to]; return { params, sql: `SELECT q.number, q.created_at::date AS created, c.name AS customer, v.version_no AS version, v.total, v.discount_pct,
      q.status, q.valid_until, u.name AS owner FROM quotations q JOIN customers c ON c.id = q.customer_id LEFT JOIN quotation_versions v ON v.id = q.current_version_id LEFT JOIN users u ON u.id = q.owner_id
      WHERE q.created_at >= $1::date AND q.created_at < $2::date + 1${opt(params, 'q.status', p.status)} ORDER BY q.created_at DESC` }; },
  },
  {
    key: 'quotation_win_loss', name: 'Quotation win/loss', module: 'Sales', perm: ['reports.view'], description: 'Accepted vs rejected quotations by month, with value',
    columns: [text('month', 'Month'), num('issued', 'Issued'), num('accepted', 'Accepted'), num('rejected', 'Rejected'), num('expired', 'Expired'), pct('win_rate', 'Win %'), money('accepted_value', 'Accepted value')],
    query: (p) => ({ params: [p.from, p.to], sql: `SELECT to_char(q.issued_at, 'YYYY-MM') AS month, count(*)::int AS issued, count(*) FILTER (WHERE q.status IN ('accepted','converted'))::int AS accepted,
      count(*) FILTER (WHERE q.status = 'rejected')::int AS rejected, count(*) FILTER (WHERE q.status = 'expired')::int AS expired,
      round(100.0 * count(*) FILTER (WHERE q.status IN ('accepted','converted')) / NULLIF(count(*) FILTER (WHERE q.status IN ('accepted','converted','rejected','expired')),0), 1) AS win_rate,
      COALESCE(sum(v.total) FILTER (WHERE q.status IN ('accepted','converted')),0) AS accepted_value
      FROM quotations q JOIN quotation_versions v ON v.id = q.current_version_id WHERE q.issued_at >= $1::date AND q.issued_at < $2::date + 1 GROUP BY 1 ORDER BY 1` }),
  },
  {
    key: 'discount_analysis', name: 'Discount & approval analysis', module: 'Sales', perm: ['reports.view'], description: 'Discounted quotation versions with the approval level and approver',
    columns: [text('number', 'Quotation'), num('version', 'Version'), money('subtotal', 'Subtotal'), money('discount', 'Discount'), pct('discount_pct', 'Discount %'), text('approval_level', 'Approval level'), text('approved_by', 'Approved by'), text('status', 'Status')],
    query: (p) => ({ params: [p.from, p.to], sql: `SELECT q.number, v.version_no AS version, v.subtotal, v.discount_amount AS discount, v.discount_pct, v.approval_required AS approval_level,
      (SELECT u.name FROM approvals a JOIN users u ON u.id = a.decided_by WHERE a.entity_type = 'quotation' AND a.entity_id = q.id AND a.status = 'approved' ORDER BY a.decided_at DESC LIMIT 1) AS approved_by, v.status
      FROM quotation_versions v JOIN quotations q ON q.id = v.quotation_id WHERE v.discount_amount > 0 AND v.created_at >= $1::date AND v.created_at < $2::date + 1 ORDER BY v.discount_pct DESC` }),
  },
  {
    key: 'project_status', name: 'Project status', module: 'Projects', perm: ['reports.view'], description: 'All projects with stage, completion, partner and schedule',
    columns: [text('number', 'Project'), text('customer', 'Customer'), text('city', 'City'), text('status', 'Status'), text('partner', 'Partner'), pct('completion', 'Completion %'), date('target_completion', 'Target'), num('days_late', 'Days late')],
    query: (p) => { const params: unknown[] = []; return { params, sql: `SELECT p.number, c.name AS customer, p.city, p.status, pa.legal_name AS partner,
      (SELECT round(100.0 * count(*) FILTER (WHERE m.status = 'approved') / NULLIF(count(*),0)) FROM project_milestones m WHERE m.project_id = p.id) AS completion,
      p.target_completion, GREATEST(0, COALESCE(p.actual_completion, current_date) - p.target_completion) AS days_late
      FROM projects p JOIN customers c ON c.id = p.customer_id LEFT JOIN partners pa ON pa.id = p.partner_id WHERE true${opt(params, 'p.status', p.status)}${opt(params, 'p.partner_id', p.partner_id)}${opt(params, 'p.city', p.city)}
      ORDER BY p.created_at DESC` }; },
  },
  {
    key: 'delayed_projects', name: 'Delayed projects', module: 'Projects', perm: ['reports.view'], description: 'Open projects past their target completion, with blockers',
    columns: [text('number', 'Project'), text('customer', 'Customer'), text('status', 'Status'), text('partner', 'Partner'), date('target_completion', 'Target'), num('days_late', 'Days late'), num('open_issues', 'Open issues'), num('open_defects', 'Open defects')],
    query: () => ({ params: [], sql: `SELECT p.number, c.name AS customer, p.status, pa.legal_name AS partner, p.target_completion, current_date - p.target_completion AS days_late,
      (SELECT count(*)::int FROM project_issues i WHERE i.project_id = p.id AND i.status <> 'resolved') AS open_issues,
      (SELECT count(*)::int FROM defects d WHERE d.project_id = p.id AND d.status NOT IN ('verified','closed')) AS open_defects
      FROM projects p JOIN customers c ON c.id = p.customer_id LEFT JOIN partners pa ON pa.id = p.partner_id
      WHERE p.status NOT IN ('project_completed','cancelled') AND p.target_completion < current_date ORDER BY days_late DESC` }),
  },
  {
    key: 'installation_milestones', name: 'Installation milestone tracker', module: 'Projects', perm: ['reports.view'], description: 'Milestone plan vs actual for open projects',
    columns: [text('project', 'Project'), text('milestone', 'Milestone'), text('status', 'Status'), date('planned_end', 'Planned end'), date('approved', 'Approved'), num('days_variance', 'Days variance'), num('photos', 'Photos')],
    query: (p) => { const params: unknown[] = []; return { params, sql: `SELECT p.number AS project, m.name AS milestone, m.status, m.planned_end, m.approved_at::date AS approved,
      COALESCE(m.approved_at::date, current_date) - m.planned_end AS days_variance,
      (SELECT count(*)::int FROM installation_evidence e WHERE e.milestone_id = m.id AND e.removed_at IS NULL) AS photos
      FROM project_milestones m JOIN projects p ON p.id = m.project_id WHERE p.status NOT IN ('cancelled')${opt(params, 'p.partner_id', p.partner_id)}${opt(params, 'm.status', p.status)}
      ORDER BY p.number, m.sequence` }; },
  },
  {
    key: 'inspection_results', name: 'Inspection results & first-pass rate', module: 'Quality', perm: ['reports.view'], description: 'Inspection outcomes by partner',
    columns: [text('partner', 'Partner'), num('inspections', 'Inspections'), num('passed', 'Passed'), num('failed', 'Failed'), pct('first_pass_rate', 'First-pass %'), num('reinspections', 'Re-inspections')],
    query: (p) => ({ params: [p.from, p.to], sql: `SELECT COALESCE(pa.legal_name, 'No partner') AS partner, count(*)::int AS inspections, count(*) FILTER (WHERE i.result = 'passed')::int AS passed,
      count(*) FILTER (WHERE i.result = 'failed')::int AS failed,
      round(100.0 * count(*) FILTER (WHERE i.result = 'passed' AND i.attempt = 1) / NULLIF(count(*) FILTER (WHERE i.attempt = 1),0), 1) AS first_pass_rate,
      count(*) FILTER (WHERE i.attempt > 1)::int AS reinspections
      FROM inspections i JOIN projects p ON p.id = i.project_id LEFT JOIN partners pa ON pa.id = p.partner_id
      WHERE i.result IN ('passed','failed') AND i.inspected_at >= $1::date AND i.inspected_at < $2::date + 1 GROUP BY 1 ORDER BY inspections DESC` }),
  },
  {
    key: 'defect_analysis', name: 'Defect analysis', module: 'Quality', perm: ['reports.view'], description: 'Defects by classification, checkpoint and status',
    columns: [text('checkpoint', 'Checkpoint'), text('classification', 'Classification'), num('raised', 'Raised'), num('open', 'Open'), num('closed', 'Closed'), num('avg_days_to_close', 'Avg days to close')],
    query: (p) => ({ params: [p.from, p.to], sql: `SELECT i.title AS checkpoint, d.classification, count(*)::int AS raised, count(*) FILTER (WHERE d.status NOT IN ('verified','closed'))::int AS open,
      count(*) FILTER (WHERE d.status IN ('verified','closed'))::int AS closed, round(avg(EXTRACT(epoch FROM d.closed_at - d.created_at) / 86400)::numeric, 1) AS avg_days_to_close
      FROM defects d JOIN inspections i ON i.id = d.inspection_id WHERE d.created_at >= $1::date AND d.created_at < $2::date + 1 GROUP BY 1, 2 ORDER BY raised DESC` }),
  },
  {
    key: 'partner_performance', name: 'Partner performance', module: 'Partners', perm: ['reports.view', 'partners.view'], description: 'Scores, tiers, workload and delivery for each partner',
    columns: [text('partner', 'Partner'), text('tier', 'Tier'), text('stage', 'Status'), num('score', 'Score'), num('active_projects', 'Active'), num('completed', 'Completed'), num('on_time', 'On time'), num('avg_rating', 'Avg rating')],
    query: () => ({ params: [], sql: `SELECT pa.legal_name AS partner, pa.tier, pa.stage, pa.performance_score AS score,
      count(p.id) FILTER (WHERE p.status NOT IN ('project_completed','cancelled'))::int AS active_projects, count(p.id) FILTER (WHERE p.status = 'project_completed')::int AS completed,
      count(p.id) FILTER (WHERE p.status = 'project_completed' AND p.actual_completion <= p.target_completion)::int AS on_time, round(avg(p.customer_rating), 2) AS avg_rating
      FROM partners pa LEFT JOIN projects p ON p.partner_id = pa.id GROUP BY pa.id ORDER BY score DESC NULLS LAST` }),
  },
  {
    key: 'partner_compliance', name: 'Partner licence compliance', module: 'Partners', perm: ['reports.view', 'partners.view'], description: 'Licences by verification status and expiry',
    columns: [text('partner', 'Partner'), text('licence', 'Licence'), text('number', 'Number'), text('state', 'Jurisdiction'), date('expiry_date', 'Expiry'), num('days_to_expiry', 'Days to expiry'), text('verification', 'Verification'), text('compliance', 'Partner compliance')],
    query: () => ({ params: [], sql: `SELECT pa.legal_name AS partner, l.licence_category AS licence, l.licence_number AS number, l.state, l.expiry_date, l.expiry_date - current_date AS days_to_expiry,
      l.verification_status AS verification, pa.compliance_status AS compliance FROM partner_licences l JOIN partners pa ON pa.id = l.partner_id ORDER BY l.expiry_date` }),
  },
  {
    key: 'collections', name: 'Collections (verified)', module: 'Finance', perm: ['reports.view_finance'], finance: true, description: 'Verified customer collections in the period',
    columns: [text('number', 'Payment'), date('verified', 'Verified'), text('project', 'Project'), text('customer', 'Customer'), text('milestone', 'Milestone'), text('mode', 'Mode'), text('reference', 'Reference'), money('amount', 'Amount'), money('refunded', 'Refunded'), text('verified_by', 'Verified by')],
    query: (p) => ({ params: [p.from, p.to], sql: `SELECT pay.number, pay.verified_at::date AS verified, p.number AS project, c.name AS customer, m.name AS milestone, pay.mode, pay.reference, pay.amount,
      pay.amount_refunded AS refunded, u.name AS verified_by FROM payments pay JOIN projects p ON p.id = pay.project_id JOIN customers c ON c.id = pay.customer_id
      LEFT JOIN payment_milestones m ON m.id = pay.payment_milestone_id LEFT JOIN users u ON u.id = pay.verified_by
      WHERE pay.status IN ('verified','partially_refunded','refunded') AND pay.verified_at >= $1::date AND pay.verified_at < $2::date + 1 ORDER BY pay.verified_at` }),
  },
  {
    key: 'receivables_aging', name: 'Receivables aging', module: 'Finance', perm: ['reports.view_finance'], finance: true, description: 'Outstanding due amounts per customer by age bucket',
    columns: [text('customer', 'Customer'), money('current', 'Not yet due'), money('d1_30', '1–30'), money('d31_60', '31–60'), money('d61_90', '61–90'), money('d90_plus', '90+'), money('total', 'Total outstanding')],
    query: () => ({ params: [], sql: `SELECT c.name AS customer,
      COALESCE(sum(o.amt) FILTER (WHERE o.age <= 0),0) AS current, COALESCE(sum(o.amt) FILTER (WHERE o.age BETWEEN 1 AND 30),0) AS d1_30,
      COALESCE(sum(o.amt) FILTER (WHERE o.age BETWEEN 31 AND 60),0) AS d31_60, COALESCE(sum(o.amt) FILTER (WHERE o.age BETWEEN 61 AND 90),0) AS d61_90,
      COALESCE(sum(o.amt) FILTER (WHERE o.age > 90),0) AS d90_plus, COALESCE(sum(o.amt),0) AS total
      FROM (SELECT p.customer_id, current_date - m.due_date AS age, m.amount_due - m.amount_verified + m.amount_refunded AS amt FROM payment_milestones m JOIN projects p ON p.id = m.project_id
            WHERE m.due_date IS NOT NULL AND m.status NOT IN ('verified','refunded') AND p.status <> 'cancelled') o JOIN customers c ON c.id = o.customer_id
      GROUP BY c.id, c.name HAVING sum(o.amt) > 0 ORDER BY total DESC` }),
  },
  {
    key: 'overdue_payments', name: 'Overdue payments', module: 'Finance', perm: ['reports.view_finance'], finance: true, description: 'Overdue payment milestones with contact details',
    columns: [text('project', 'Project'), text('customer', 'Customer'), text('phone', 'Phone'), text('milestone', 'Milestone'), date('due_date', 'Due'), num('days_overdue', 'Days overdue'), money('outstanding', 'Outstanding')],
    query: () => ({ params: [], sql: `SELECT p.number AS project, c.name AS customer, c.phone, m.name AS milestone, m.due_date, current_date - m.due_date AS days_overdue,
      m.amount_due - m.amount_verified + m.amount_refunded AS outstanding FROM payment_milestones m JOIN projects p ON p.id = m.project_id JOIN customers c ON c.id = p.customer_id
      WHERE m.status = 'overdue' ORDER BY days_overdue DESC` }),
  },
  {
    key: 'commission_ledger', name: 'Commission ledger', module: 'Commissions', perm: ['reports.view_finance', 'commissions.view'], finance: true, description: 'Commission entries with basis, approval and payment',
    columns: [text('number', 'Entry'), date('date', 'Date'), text('partner', 'Partner'), text('project', 'Project'), text('payment', 'Collection'), text('basis', 'Basis'), money('calculated', 'Calculated'), money('adjustments', 'Adjustments'), money('paid', 'Paid'), text('status', 'Status')],
    query: (p) => { const params: unknown[] = [p.from, p.to]; return { params, sql: `SELECT e.number, e.created_at::date AS date, pa.legal_name AS partner, p.number AS project, pay.number AS payment, e.calculation_basis AS basis,
      e.calculated_amount AS calculated, e.adjustments_total AS adjustments, e.paid_amount AS paid, e.status FROM commission_entries e JOIN partners pa ON pa.id = e.partner_id
      JOIN projects p ON p.id = e.project_id JOIN payments pay ON pay.id = e.payment_id WHERE e.created_at >= $1::date AND e.created_at < $2::date + 1${opt(params, 'e.partner_id', p.partner_id)}${opt(params, 'e.status', p.status)}
      ORDER BY e.created_at` }; },
  },
  {
    key: 'commission_payouts', name: 'Commission payouts', module: 'Commissions', perm: ['reports.view_finance', 'commissions.view'], finance: true, description: 'Payout batches with approval and bank reference',
    columns: [text('number', 'Payout'), date('created', 'Created'), text('partner', 'Partner'), money('amount', 'Amount'), num('entries', 'Entries'), text('status', 'Status'), text('reference', 'Reference'), date('paid_on', 'Paid on')],
    query: (p) => ({ params: [p.from, p.to], sql: `SELECT po.number, po.created_at::date AS created, pa.legal_name AS partner, po.amount, (SELECT count(*)::int FROM commission_payout_items i WHERE i.payout_id = po.id) AS entries,
      po.status, po.payout_reference AS reference, po.paid_at::date AS paid_on FROM commission_payouts po JOIN partners pa ON pa.id = po.partner_id
      WHERE po.created_at >= $1::date AND po.created_at < $2::date + 1 ORDER BY po.created_at` }),
  },
  {
    key: 'amc_renewals', name: 'AMC renewals due', module: 'Maintenance', perm: ['reports.view'], description: 'Contracts expiring within 90 days and renewal status',
    columns: [text('number', 'AMC'), text('customer', 'Customer'), text('asset', 'Asset'), text('type', 'Type'), date('end_date', 'Ends'), num('days_left', 'Days left'), money('value', 'Value'), text('renewal', 'Renewal')],
    query: () => ({ params: [], sql: `SELECT m.number, c.name AS customer, a.number AS asset, m.contract_type AS type, m.end_date, m.end_date - current_date AS days_left, m.contract_value - m.discount_amount AS value,
      COALESCE((SELECT r.number || ' (' || r.status || ')' FROM amc_contracts r WHERE r.renewed_from = m.id AND r.status <> 'cancelled' LIMIT 1), 'Not renewed') AS renewal
      FROM amc_contracts m JOIN customers c ON c.id = m.customer_id JOIN assets a ON a.id = m.asset_id WHERE m.status = 'active' AND m.end_date <= current_date + 90 ORDER BY m.end_date` }),
  },
  {
    key: 'service_sla', name: 'Service tickets & SLA', module: 'Maintenance', perm: ['reports.view'], description: 'Ticket volumes, resolution times and SLA compliance by severity',
    columns: [text('severity', 'Severity'), num('tickets', 'Tickets'), num('resolved', 'Resolved'), num('within_sla', 'Within SLA'), pct('sla_rate', 'SLA %'), num('avg_resolution_hours', 'Avg resolution (h)'), num('reopened', 'Reopened')],
    query: (p) => ({ params: [p.from, p.to], sql: `SELECT t.severity, count(*)::int AS tickets, count(t.resolved_at)::int AS resolved,
      count(*) FILTER (WHERE t.resolved_at IS NOT NULL AND t.resolved_at <= t.target_resolution_at)::int AS within_sla,
      round(100.0 * count(*) FILTER (WHERE t.resolved_at IS NOT NULL AND t.resolved_at <= t.target_resolution_at) / NULLIF(count(t.resolved_at),0), 1) AS sla_rate,
      round(avg(EXTRACT(epoch FROM t.resolved_at - t.reported_at) / 3600)::numeric, 1) AS avg_resolution_hours, count(*) FILTER (WHERE t.reopen_count > 0)::int AS reopened
      FROM service_tickets t WHERE t.reported_at >= $1::date AND t.reported_at < $2::date + 1 GROUP BY t.severity ORDER BY array_position(ARRAY['critical','high','medium','low'], t.severity)` }),
  },
  {
    key: 'pm_compliance', name: 'Preventive maintenance compliance', module: 'Maintenance', perm: ['reports.view'], description: 'Scheduled vs completed preventive visits by month',
    columns: [text('month', 'Month'), num('due', 'Due'), num('completed', 'Completed'), num('overdue', 'Overdue'), pct('compliance', 'Compliance %')],
    query: (p) => ({ params: [p.from, p.to], sql: `SELECT to_char(s.due_date, 'YYYY-MM') AS month, count(*)::int AS due, count(*) FILTER (WHERE s.status = 'completed')::int AS completed,
      count(*) FILTER (WHERE s.status = 'overdue')::int AS overdue, round(100.0 * count(*) FILTER (WHERE s.status = 'completed') / NULLIF(count(*) FILTER (WHERE s.status <> 'cancelled'),0), 1) AS compliance
      FROM preventive_maintenance_schedules s WHERE s.due_date >= $1::date AND s.due_date <= $2::date GROUP BY 1 ORDER BY 1` }),
  },
];

function canRun(ctx: Ctx, def: ReportDef): boolean {
  if (ctx.actor.partnerId || ctx.actor.customerId) return false;
  return def.perm.some((p) => hasPerm(ctx, p));
}

const paramsSchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), city: z.string().max(100).optional(),
  state: z.string().max(100).optional(), partner_id: z.string().uuid().optional(), owner_id: z.string().uuid().optional(), status: z.string().max(40).optional(),
  format: z.enum(['json', 'csv', 'xls', 'pdf']).default('json'),
});

function fmt(v: unknown, c: Column): string {
  if (v === null || v === undefined) return '';
  if (c.type === 'money') return inr(Number(v));
  if (c.type === 'percent') return `${v}%`;
  if (c.type === 'date') return String(v instanceof Date ? v.toISOString() : v).slice(0, 10);
  return String(v);
}

function xmlEscape(s: string) {
  return s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
}

/** Excel 2003 XML spreadsheet (opens natively in Excel / LibreOffice) — numbers stay numeric. */
function toSpreadsheetXml(title: string, columns: Column[], data: Record<string, unknown>[]): string {
  const cell = (v: unknown, c?: Column) => {
    if (v === null || v === undefined || v === '') return '<Cell/>';
    const numeric = c && ['number', 'money', 'percent'].includes(c.type ?? '') && Number.isFinite(Number(v));
    return numeric ? `<Cell><Data ss:Type="Number">${Number(v)}</Data></Cell>` : `<Cell><Data ss:Type="String">${xmlEscape(fmt(v, c ?? { key: '', label: '' }).replace(/^[=+\-@]/, "'$&"))}</Data></Cell>`;
  };
  const head = `<Row>${columns.map((c) => `<Cell ss:StyleID="h"><Data ss:Type="String">${xmlEscape(c.label)}</Data></Cell>`).join('')}</Row>`;
  const body = data.map((r) => `<Row>${columns.map((c) => cell(r[c.key], c)).join('')}</Row>`).join('');
  return `<?xml version="1.0"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
<Styles><Style ss:ID="h"><Font ss:Bold="1"/></Style></Styles><Worksheet ss:Name="${xmlEscape(title.slice(0, 30))}"><Table>${head}${body}</Table></Worksheet></Workbook>`;
}

export async function runReport(ctx: Ctx, key: string, query: Record<string, unknown>) {
  const def = REPORTS.find((r) => r.key === key);
  if (!def) throw notFound('Report');
  if (!canRun(ctx, def)) throw forbidden('You do not have access to this report');
  const q = parse(paramsSchema, query);
  const p: Params = { ...q, from: q.from ?? addDays(today(), -89), to: q.to ?? today() };
  const { sql, params } = def.query(p, ctx);
  const data = await rows(ctx.db, `${sql} LIMIT 10000`, params);
  return { def, params: p, format: q.format, data };
}

export function registerReportRoutes(r: Router) {
  r.get('/api/reports', { perm: ['reports.view', 'reports.view_finance'], internal: true }, async (ctx) =>
    REPORTS.filter((d) => canRun(ctx, d)).map(({ query: _q, ...d }) => d));

  r.get('/api/reports/:key', { perm: ['reports.view', 'reports.view_finance'], internal: true }, async (ctx, req) => {
    const { key } = req.params as { key: string };
    const { def, params, format, data } = await runReport(ctx, key, req.query as Record<string, unknown>);
    if (format !== 'json' && !hasPerm(ctx, 'reports.export')) throw forbidden('You do not have permission to export reports');
    const stamp = `${def.key}-${params.from}-to-${params.to}`;
    if (format === 'csv') {
      await audit(ctx, 'report.exported', 'report', null, null, { key, format, rows: data.length, params });
      return new RawResponse(toCsv(def.columns.map((c) => c.label), data.map((row) => Object.fromEntries(def.columns.map((c) => [c.label, row[c.key] == null ? '' : c.type === 'date' ? fmt(row[c.key], c) : row[c.key]])))), 'text/csv; charset=utf-8', `${stamp}.csv`);
    }
    if (format === 'xls') {
      await audit(ctx, 'report.exported', 'report', null, null, { key, format, rows: data.length, params });
      return new RawResponse(toSpreadsheetXml(def.name, def.columns, data), 'application/vnd.ms-excel', `${stamp}.xls`);
    }
    if (format === 'pdf') {
      await audit(ctx, 'report.exported', 'report', null, null, { key, format, rows: data.length, params });
      const org = await one(ctx.db, 'SELECT name, is_demo FROM organizations WHERE id = $1', [ctx.actor.orgId]);
      const cols = def.columns.slice(0, 8);
      const width = Math.floor(515 / cols.length);
      const pdf = await simplePdf({
        orgName: org.name, isDemo: org.is_demo, title: def.name, subtitle: `${params.from} to ${params.to} · ${data.length} row(s)`,
        sections: [{ heading: def.description, columns: cols.map((c) => ({ label: c.label, width, align: ['number', 'money', 'percent'].includes(c.type ?? '') ? 'right' as const : 'left' as const })),
          rows: data.slice(0, 500).map((row) => cols.map((c) => fmt(row[c.key], c))) }],
        footer: data.length > 500 ? `Showing first 500 of ${data.length} rows — export CSV/Excel for the full data.` : `Generated ${new Date().toISOString()} by ${ctx.actor.name}`,
      });
      return new RawResponse(pdf, 'application/pdf', `${stamp}.pdf`, true);
    }
    const { query: _q, ...meta } = def;
    return { report: meta, params, rows: data };
  });

  r.get('/api/saved-reports', { perm: ['reports.view', 'reports.view_finance'], internal: true }, async (ctx) =>
    rows(ctx.db, 'SELECT * FROM saved_reports WHERE user_id = $1 ORDER BY name', [ctx.actor.userId]));

  r.post('/api/saved-reports', { perm: ['reports.view', 'reports.view_finance'], internal: true }, async (ctx, req) => {
    const b = parse(z.object({ report_key: z.string(), name: z.string().min(2).max(100), params: z.record(z.string().max(100)).default({}) }), req.body);
    const def = REPORTS.find((d) => d.key === b.report_key);
    if (!def || !canRun(ctx, def)) throw notFound('Report');
    return one(ctx.db, `INSERT INTO saved_reports (org_id, user_id, report_key, name, params) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (user_id, name) DO UPDATE SET report_key = EXCLUDED.report_key, params = EXCLUDED.params RETURNING *`, [ctx.actor.orgId, ctx.actor.userId, b.report_key, b.name, JSON.stringify(b.params)]);
  });

  r.delete('/api/saved-reports/:id', { perm: ['reports.view', 'reports.view_finance'], internal: true }, async (ctx, req) => {
    const res = await maybeOne(ctx.db, 'DELETE FROM saved_reports WHERE id = $1 AND user_id = $2 RETURNING id', [(req.params as any).id, ctx.actor.userId]);
    if (!res) throw notFound('Saved report');
  });
}
