import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import { assertEntityAccess } from '../lib/access.js';
import { audit, emit, lockOr404, logActivity, nextNumber, notify, today, usersWithPermission } from '../lib/core.js';
import { hasPerm, requirePerm, type Ctx } from '../lib/ctx.js';
import { badRequest, conflict, forbidden, notFound, ruleViolation } from '../lib/errors.js';
import { inr, simplePdf } from '../lib/pdf.js';
import { computeCommission, round2 } from '../lib/pricing.js';
import { parse, RawResponse, runList, type Router } from '../http/router.js';
import { cancelOpenApprovals, registerApprovalHandler, requestApproval, type Approval } from './approvals.js';

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * Finds the agreement that applies to a collection, most specific first:
 * project rule → partner + category → partner → category → organisation default.
 * If the partner accepted assignment terms but no project rule exists yet, the
 * terms are materialised into a project rule here (internal context only).
 */
async function resolveRule(ctx: Ctx, project: any, onDate: string) {
  const candidates = await rows(ctx.db, `SELECT * FROM commission_rules WHERE status = 'active' AND effective_from <= $3 AND (effective_to IS NULL OR effective_to >= $3)
      AND ((project_id = $1 AND (partner_id = $2 OR partner_id IS NULL)) OR (project_id IS NULL AND (partner_id = $2 OR partner_id IS NULL)))
    ORDER BY (project_id IS NOT NULL) DESC, (partner_id IS NOT NULL) DESC, (product_category IS NOT NULL) DESC, effective_from DESC`,
    [project.id, project.partner_id, onDate]);
  const fit = candidates.find((r) => r.project_id === project.id || !r.product_category || r.product_category === project.lift_category);
  if (fit?.project_id === project.id) return fit;
  const anyProjectRule = await maybeOne(ctx.db, 'SELECT id FROM commission_rules WHERE project_id = $1 AND partner_id = $2 LIMIT 1', [project.id, project.partner_id]);
  const pa = anyProjectRule ? null : await maybeOne(ctx.db, `SELECT * FROM partner_assignments WHERE project_id = $1 AND partner_id = $2 AND status = 'accepted' ORDER BY responded_at DESC LIMIT 1`,
    [project.id, project.partner_id]);
  const terms = pa?.proposed_terms ?? {};
  if (pa && (terms.commission_rate != null || terms.commission_fixed != null)) {
    const basis = terms.commission_rate != null ? 'percentage' : 'fixed';
    const created = new Date(project.created_at).toISOString().slice(0, 10);
    const rule = await one(ctx.db, `INSERT INTO commission_rules (org_id, name, partner_id, project_id, product_category, basis, rate, fixed_amount, effective_from, status, agreement_reference, approved_by, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',$10,$11,$12) RETURNING *`,
      [ctx.actor.orgId, `${project.number} assignment terms`, project.partner_id, project.id, project.lift_category, basis,
        basis === 'percentage' ? terms.commission_rate : null, basis === 'fixed' ? terms.commission_fixed : null, created < onDate ? created : onDate,
        `Partner assignment ${pa.id} (accepted ${new Date(pa.responded_at).toISOString().slice(0, 10)})`, pa.requested_by, ctx.actor.userId]);
    await audit(ctx, 'commission_rule.materialised', 'project', project.id, null, { rule_id: rule.id, basis, terms });
    return rule;
  }
  return fit ?? null;
}

/** Accrues commission for a verified collection. Idempotent per (payment, rule). */
export async function accrueCommissionForPayment(ctx: Ctx, paymentId: string) {
  const pay = await one(ctx.db, 'SELECT * FROM payments WHERE id = $1', [paymentId]);
  const project = await one(ctx.db, 'SELECT * FROM projects WHERE id = $1', [pay.project_id]);
  if (!project.partner_id) return null; // no partner on the project → no commission
  const existing = await maybeOne(ctx.db, 'SELECT * FROM commission_entries WHERE payment_id = $1', [paymentId]);
  if (existing) return existing;
  const ms = pay.payment_milestone_id ? await one(ctx.db, 'SELECT key FROM payment_milestones WHERE id = $1', [pay.payment_milestone_id]) : null;
  const rule = await resolveRule(ctx, project, pay.payment_date);
  const qv = await one(ctx.db, 'SELECT tax_rate FROM quotation_versions WHERE id = $1', [project.quotation_version_id]);
  const number = await nextNumber(ctx, 'commission', 'COM');
  let status = 'accrued';
  let calc = { eligible: Number(pay.amount), amount: 0, basis: 'No commission agreement applies to this project' };
  if (!rule) status = 'not_eligible';
  else if (rule.milestone_keys?.length && (!ms || !rule.milestone_keys.includes(ms.key))) {
    status = 'not_eligible';
    calc = { eligible: Number(pay.amount), amount: 0, basis: `Milestone ${ms?.key ?? '—'} is not commission-eligible under ${rule.name}` };
  } else {
    calc = computeCommission(rule, Number(pay.amount), Number(project.contract_value), Number(qv.tax_rate));
  }
  const entry = await one(ctx.db, `INSERT INTO commission_entries (org_id, number, project_id, partner_id, payment_id, payment_milestone_id, rule_id, rule_snapshot, calculation_basis,
      eligible_amount, rate, calculated_amount, direction, status)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT DO NOTHING RETURNING *`,
    [ctx.actor.orgId, number, project.id, project.partner_id, paymentId, pay.payment_milestone_id, rule?.id ?? null,
      JSON.stringify(rule ? { id: rule.id, name: rule.name, basis: rule.basis, rate: rule.rate, fixed_amount: rule.fixed_amount, amount_basis: rule.amount_basis,
        milestone_keys: rule.milestone_keys, direction: rule.direction, effective_from: rule.effective_from, agreement_reference: rule.agreement_reference,
        contract_value: project.contract_value, tax_rate: qv.tax_rate } : { none: true }),
      calc.basis, calc.eligible, rule?.basis === 'percentage' ? rule.rate : null, calc.amount, rule?.direction ?? 'payable_to_partner', status]);
  if (!entry) return maybeOne(ctx.db, 'SELECT * FROM commission_entries WHERE payment_id = $1', [paymentId]);
  await audit(ctx, 'commission.accrued', 'commission_entry', entry.id, null, { number, amount: calc.amount, basis: calc.basis, status, payment: pay.number });
  if (status === 'accrued') {
    const partnerUsers = await rows(ctx.db, `SELECT id FROM users WHERE partner_id = $1 AND status = 'active'`, [project.partner_id]);
    await notify(ctx, [...partnerUsers.map((u) => u.id), ...(await usersWithPermission(ctx, 'commissions.manage'))], 'commission.accrued',
      `Commission ${number} accrued: ${inr(calc.amount)} (${project.number})`, { entityType: 'commission_entry', entityId: entry.id });
    await emit(ctx, 'commission.accrued', 'commission_entry', entry.id, { number, amount: calc.amount, partner_id: project.partner_id, project_number: project.number });
  }
  return entry;
}

/** Proportionally reverses commission when a verified collection is refunded (posted as an adjustment, never an edit). */
export async function reverseCommissionForRefund(ctx: Ctx, paymentId: string, refundAmount: number, reason: string, approvalId: string | null) {
  const pay = await one(ctx.db, 'SELECT amount FROM payments WHERE id = $1', [paymentId]);
  const entries = await rows(ctx.db, `SELECT * FROM commission_entries WHERE payment_id = $1 AND status NOT IN ('not_eligible','reversed') FOR UPDATE`, [paymentId]);
  for (const e of entries) {
    const share = Number(pay.amount) > 0 ? refundAmount / Number(pay.amount) : 0;
    const amount = -round2(Number(e.calculated_amount) * share);
    if (amount === 0) continue;
    await postAdjustment(ctx, e, 'refund_reversal', amount, reason, approvalId);
  }
}

async function postAdjustment(ctx: Ctx, e: any, kind: string, amount: number, reason: string, approvalId: string | null) {
  await ctx.db.query(`INSERT INTO commission_adjustments (org_id, entry_id, kind, amount, reason, approval_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [ctx.actor.orgId, e.id, kind, amount, reason, approvalId, ctx.actor.userId]);
  const newAdj = round2(Number(e.adjustments_total) + amount);
  const net = round2(Number(e.calculated_amount) + newAdj);
  let status = e.status;
  let approved = Number(e.approved_amount);
  if (['approved', 'partially_paid', 'paid'].includes(e.status)) {
    // Approved amount follows the net, but never below what has already been paid; any excess paid becomes a recovery.
    approved = Math.max(Number(e.paid_amount), Math.max(0, net));
    status = Number(e.paid_amount) >= approved && approved > 0 ? 'paid' : Number(e.paid_amount) > 0 ? 'partially_paid' : approved > 0 ? 'approved' : 'reversed';
  } else if (net <= 0) status = 'reversed';
  await ctx.db.query('UPDATE commission_entries SET adjustments_total = $2, approved_amount = $3, status = $4 WHERE id = $1', [e.id, newAdj, approved, status]);
  await audit(ctx, `commission.${kind}`, 'commission_entry', e.id, { adjustments_total: e.adjustments_total, status: e.status }, { adjustments_total: newAdj, status, amount, reason }, { approvalId });
}

export async function applyCommissionAdjustment(ctx: Ctx, a: Approval) {
  const e = await lockOr404<any>(ctx, 'commission_entries', a.entity_id, 'Commission entry');
  const ch = a.requested_change;
  await postAdjustment(ctx, e, ch.kind, Number(ch.amount), a.reason ?? ch.reason, a.id);
}

registerApprovalHandler('commission_approval', {
  onApprove: async (ctx, a: Approval) => {
    const e = await lockOr404<any>(ctx, 'commission_entries', a.entity_id, 'Commission entry');
    if (e.status !== 'under_review') throw conflict(`Entry is ${e.status}`);
    const amount = Math.max(0, round2(Number(e.calculated_amount) + Number(e.adjustments_total)));
    await ctx.db.query(`UPDATE commission_entries SET status = $2, approved_amount = $3, approved_by = $4, approved_at = now(), approval_id = $5 WHERE id = $1`,
      [e.id, amount > 0 ? 'approved' : 'reversed', amount, ctx.actor.userId, a.id]);
    await audit(ctx, 'commission.approved', 'commission_entry', e.id, { status: 'under_review' }, { status: 'approved', approved_amount: amount }, { approvalId: a.id });
    const partnerUsers = await rows(ctx.db, `SELECT id FROM users WHERE partner_id = $1 AND status = 'active'`, [e.partner_id]);
    await notify(ctx, partnerUsers.map((u) => u.id), 'commission.approved', `Commission ${e.number} approved: ${inr(amount)}`, { entityType: 'commission_entry', entityId: e.id });
  },
  onReject: async (ctx, a: Approval) => {
    await ctx.db.query(`UPDATE commission_entries SET status = 'accrued' WHERE id = $1 AND status = 'under_review'`, [a.entity_id]);
  },
});

registerApprovalHandler('commission_payout', {
  onApprove: async (ctx, a: Approval) => {
    const po = await lockOr404<any>(ctx, 'commission_payouts', a.entity_id, 'Payout');
    if (po.status !== 'pending_approval') throw conflict(`Payout is ${po.status}`);
    await ctx.db.query(`UPDATE commission_payouts SET status = 'approved', approval_id = $2 WHERE id = $1`, [po.id, a.id]);
    await audit(ctx, 'payout.approved', 'commission_payout', po.id, { status: 'pending_approval' }, { status: 'approved' }, { approvalId: a.id });
    await notify(ctx, [po.requested_by], 'payout.approved', `Payout ${po.number} approved — record the bank transfer reference once paid`, { entityType: 'commission_payout', entityId: po.id });
  },
  onReject: async (ctx, a: Approval) => {
    await ctx.db.query(`UPDATE commission_payouts SET status = 'rejected', approval_id = $2 WHERE id = $1 AND status = 'pending_approval'`, [a.entity_id, a.id]);
  },
});

const ruleSchema = z.object({
  name: z.string().min(3).max(200), partner_id: z.string().uuid().optional().nullable(), project_id: z.string().uuid().optional().nullable(),
  product_category: z.string().max(60).optional().nullable(), basis: z.enum(['percentage', 'fixed']), rate: z.coerce.number().min(0).max(100).optional().nullable(),
  fixed_amount: z.coerce.number().min(0).optional().nullable(), milestone_keys: z.array(z.string().max(60)).max(20).optional().nullable(),
  amount_basis: z.enum(['gross', 'net_of_tax']).default('gross'), direction: z.enum(['payable_to_partner', 'receivable_from_partner']).default('payable_to_partner'),
  effective_from: DATE, effective_to: DATE.optional().nullable(), agreement_reference: z.string().max(200).optional().nullable(),
});

async function partnerStatement(ctx: Ctx, partnerId: string, from: string, to: string) {
  const partner = await one(ctx.db, 'SELECT id, number, legal_name, bank_last4, gstin FROM partners WHERE id = $1', [partnerId]);
  const entries = await rows(ctx.db, `SELECT e.number, e.created_at::date AS date, p.number AS project_number, pay.number AS payment_number, e.calculation_basis, e.calculated_amount,
      e.adjustments_total, e.approved_amount, e.paid_amount, e.status FROM commission_entries e JOIN projects p ON p.id = e.project_id JOIN payments pay ON pay.id = e.payment_id
    WHERE e.partner_id = $1 AND e.created_at::date BETWEEN $2 AND $3 ORDER BY e.created_at`, [partnerId, from, to]);
  const payouts = await rows(ctx.db, `SELECT number, amount, status, payout_reference, paid_at::date AS paid_on FROM commission_payouts WHERE partner_id = $1 AND created_at::date BETWEEN $2 AND $3 ORDER BY created_at`, [partnerId, from, to]);
  const bal = await one(ctx.db, `SELECT COALESCE(sum(calculated_amount + adjustments_total) FILTER (WHERE status NOT IN ('not_eligible')),0) AS earned,
      COALESCE(sum(approved_amount - paid_amount) FILTER (WHERE status IN ('approved','partially_paid')),0) AS payable,
      COALESCE(sum(paid_amount),0) AS paid,
      COALESCE(sum(LEAST(0, calculated_amount + adjustments_total - paid_amount)),0) AS recoverable
    FROM commission_entries WHERE partner_id = $1 AND direction = 'payable_to_partner'`, [partnerId]);
  return { partner, entries, payouts, balance: bal, from, to };
}

export function registerCommissionRoutes(r: Router) {
  r.get('/api/commission-rules', { perm: ['commissions.rules', 'commissions.view'] }, async (ctx, req) => runList(ctx, {
    from: 'commission_rules cr LEFT JOIN partners pa ON pa.id = cr.partner_id LEFT JOIN projects p ON p.id = cr.project_id',
    select: `cr.*, pa.legal_name AS partner_name, p.number AS project_number, (SELECT count(*)::int FROM commission_entries e WHERE e.rule_id = cr.id) AS usage_count`,
    search: ['cr.name', 'pa.legal_name', 'p.number'], filters: { status: 'cr.status', partner_id: 'cr.partner_id', project_id: 'cr.project_id' },
    sorts: { created_at: 'cr.created_at', effective_from: 'cr.effective_from' }, defaultSort: 'cr.created_at',
  }, req.query as any));

  r.post('/api/commission-rules', { perm: 'commissions.rules', internal: true }, async (ctx, req) => {
    const b = parse(ruleSchema, req.body);
    if (b.basis === 'percentage' && b.rate == null) throw badRequest('Rate is required for a percentage rule');
    if (b.basis === 'fixed' && b.fixed_amount == null) throw badRequest('Fixed amount is required for a fixed rule');
    if (b.effective_to && b.effective_to < b.effective_from) throw badRequest('Effective-to must be after effective-from');
    const rule = await one(ctx.db, `INSERT INTO commission_rules (org_id, name, partner_id, project_id, product_category, basis, rate, fixed_amount, milestone_keys, amount_basis,
        direction, effective_from, effective_to, agreement_reference, approved_by, created_by, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,'active') RETURNING *`,
      [ctx.actor.orgId, b.name, b.partner_id ?? null, b.project_id ?? null, b.product_category ?? null, b.basis, b.basis === 'percentage' ? b.rate : null,
        b.basis === 'fixed' ? b.fixed_amount : null, b.milestone_keys?.length ? b.milestone_keys : null, b.amount_basis, b.direction, b.effective_from, b.effective_to ?? null,
        b.agreement_reference ?? null, ctx.actor.userId]);
    await audit(ctx, 'commission_rule.created', 'commission_rule', rule.id, null, b);
    return rule;
  });

  // Terms of a rule that has been used are frozen; only its end date / status can change.
  r.patch('/api/commission-rules/:id', { perm: 'commissions.rules', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ status: z.enum(['active', 'inactive']).optional(), effective_to: DATE.optional().nullable(), name: z.string().min(3).max(200).optional() }), req.body);
    const rule = await lockOr404<any>(ctx, 'commission_rules', id, 'Commission rule');
    if (b.effective_to && b.effective_to < rule.effective_from) throw badRequest('Effective-to must be after effective-from');
    await ctx.db.query('UPDATE commission_rules SET status = COALESCE($2, status), effective_to = CASE WHEN $3::boolean THEN $4::date ELSE effective_to END, name = COALESCE($5, name) WHERE id = $1',
      [id, b.status ?? null, 'effective_to' in b, b.effective_to ?? null, b.name ?? null]);
    await audit(ctx, 'commission_rule.updated', 'commission_rule', id, { status: rule.status, effective_to: rule.effective_to }, b);
    return one(ctx.db, 'SELECT * FROM commission_rules WHERE id = $1', [id]);
  });

  r.get('/api/commission-entries', { perm: 'commissions.view' }, async (ctx, req) => runList(ctx, {
    from: 'commission_entries e JOIN projects p ON p.id = e.project_id JOIN partners pa ON pa.id = e.partner_id JOIN payments pay ON pay.id = e.payment_id',
    select: `e.id, e.number, e.status, e.calculated_amount, e.adjustments_total, e.approved_amount, e.paid_amount, e.calculation_basis, e.direction, e.created_at,
             (e.calculated_amount + e.adjustments_total) AS net_amount, p.id AS project_id, p.number AS project_number, pa.id AS partner_id, pa.legal_name AS partner_name,
             pay.number AS payment_number, pay.amount AS payment_amount`,
    search: ['e.number', 'p.number', 'pa.legal_name', 'pay.number'],
    filters: { status: 'e.status', partner_id: 'e.partner_id', project_id: 'e.project_id' },
    sorts: { created_at: 'e.created_at', calculated_amount: 'e.calculated_amount' }, ranges: { created: 'e.created_at' }, defaultSort: 'e.created_at',
  }, req.query as any));

  r.get('/api/commission-entries/:id', { perm: 'commissions.view' }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    await assertEntityAccess(ctx, 'commission_entry', id);
    const e = await one(ctx.db, `SELECT e.*, p.number AS project_number, pa.legal_name AS partner_name, pay.number AS payment_number, pay.amount AS payment_amount, pay.payment_date,
        ab.name AS approved_by_name FROM commission_entries e JOIN projects p ON p.id = e.project_id JOIN partners pa ON pa.id = e.partner_id JOIN payments pay ON pay.id = e.payment_id
        LEFT JOIN users ab ON ab.id = e.approved_by WHERE e.id = $1`, [id]);
    const adjustments = await rows(ctx.db, 'SELECT a.*, u.name AS created_by_name FROM commission_adjustments a LEFT JOIN users u ON u.id = a.created_by WHERE entry_id = $1 ORDER BY created_at', [id]);
    const payouts = await rows(ctx.db, 'SELECT po.number, po.status, i.amount, po.paid_at FROM commission_payout_items i JOIN commission_payouts po ON po.id = i.payout_id WHERE i.entry_id = $1', [id]);
    return { ...e, adjustments, payouts };
  });

  r.post('/api/commission-entries/submit', { perm: 'commissions.manage', internal: true }, async (ctx, req) => {
    const { ids } = parse(z.object({ ids: z.array(z.string().uuid()).min(1).max(200) }), req.body);
    const results: { id: string; ok: boolean; error?: string }[] = [];
    for (const id of ids) {
      const e = await lockOr404<any>(ctx, 'commission_entries', id, 'Commission entry');
      if (e.status !== 'accrued') { results.push({ id, ok: false, error: `Entry is ${e.status}` }); continue; }
      await ctx.db.query(`UPDATE commission_entries SET status = 'under_review', submitted_by = $2, submitted_at = now() WHERE id = $1`, [id, ctx.actor.userId]);
      await requestApproval(ctx, { type: 'commission_approval', entityType: 'commission_entry', entityId: id, partnerId: e.partner_id,
        title: `Approve commission ${e.number}: ${inr(Number(e.calculated_amount) + Number(e.adjustments_total))}`, requiredPermission: 'commissions.approve',
        requestedChange: { amount: round2(Number(e.calculated_amount) + Number(e.adjustments_total)), basis: e.calculation_basis } });
      results.push({ id, ok: true });
    }
    return { results };
  });

  r.post('/api/commission-entries/:id/adjustments', { perm: 'commissions.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ kind: z.enum(['correction', 'reversal', 'dispute_resolution']), amount: z.coerce.number().refine((n) => n !== 0, 'Amount cannot be zero'), reason: z.string().min(10).max(2000) }), req.body);
    const e = await lockOr404<any>(ctx, 'commission_entries', id, 'Commission entry');
    if (e.status === 'not_eligible') throw ruleViolation('Entry is not eligible for commission');
    if (b.kind === 'reversal' && round2(Number(e.calculated_amount) + Number(e.adjustments_total) + b.amount) < 0) throw ruleViolation('A reversal cannot take the entry below zero');
    return requestApproval(ctx, { type: 'payment_adjustment', entityType: 'commission_entry', entityId: id, partnerId: e.partner_id,
      title: `Commission ${b.kind} ${inr(b.amount)} on ${e.number}`, requiredPermission: 'commissions.approve', reason: b.reason, requestedChange: b });
  });

  // Partners can raise a dispute; it is routed to finance on the internal timeline.
  r.post('/api/commission-entries/:id/dispute', { perm: ['commissions.view'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { reason } = parse(z.object({ reason: z.string().min(10).max(2000) }), req.body);
    const e = await maybeOne(ctx.db, 'SELECT id, number, partner_id, project_id FROM commission_entries WHERE id = $1', [id]);
    if (!e) throw notFound('Commission entry');
    if (ctx.actor.partnerId && ctx.actor.partnerId !== e.partner_id) throw forbidden();
    await logActivity(ctx, 'partner', e.partner_id, 'note', `Commission ${e.number} disputed`, { body: reason, partnerVisible: true, metadata: { commission_entry_id: id } });
    await audit(ctx, 'commission.dispute_raised', 'commission_entry', id, null, { reason });
    await notify(ctx, await usersWithPermission(ctx, 'commissions.manage'), 'commission.disputed', `Partner disputed commission ${e.number}`, { entityType: 'commission_entry', entityId: id, body: reason });
    await emit(ctx, 'commission.disputed', 'commission_entry', id, { number: e.number, reason });
  });

  r.get('/api/commission-payouts', { perm: 'commissions.view' }, async (ctx, req) => runList(ctx, {
    from: 'commission_payouts po JOIN partners pa ON pa.id = po.partner_id LEFT JOIN users u ON u.id = po.requested_by',
    select: 'po.*, pa.legal_name AS partner_name, u.name AS requested_by_name, (SELECT count(*)::int FROM commission_payout_items i WHERE i.payout_id = po.id) AS entry_count',
    search: ['po.number', 'pa.legal_name', 'po.payout_reference'], filters: { status: 'po.status', partner_id: 'po.partner_id' },
    sorts: { created_at: 'po.created_at', amount: 'po.amount' }, defaultSort: 'po.created_at',
  }, req.query as any));

  r.get('/api/commission-payouts/:id', { perm: 'commissions.view' }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    await assertEntityAccess(ctx, 'commission_payout', id);
    const po = await one(ctx.db, 'SELECT po.*, pa.legal_name AS partner_name, pa.bank_last4 FROM commission_payouts po JOIN partners pa ON pa.id = po.partner_id WHERE po.id = $1', [id]);
    const items = await rows(ctx.db, `SELECT i.amount, e.id AS entry_id, e.number, p.number AS project_number FROM commission_payout_items i JOIN commission_entries e ON e.id = i.entry_id
      JOIN projects p ON p.id = e.project_id WHERE i.payout_id = $1`, [id]);
    return { ...po, items };
  });

  r.post('/api/commission-payouts', { perm: 'commissions.manage', internal: true }, async (ctx, req) => {
    const b = parse(z.object({ partner_id: z.string().uuid(), entry_ids: z.array(z.string().uuid()).max(500).optional(), notes: z.string().max(2000).optional().nullable() }), req.body);
    const partner = await lockOr404<any>(ctx, 'partners', b.partner_id, 'Partner');
    if (!partner.bank_last4) throw ruleViolation('Partner bank details must be recorded before a payout');
    const entries = await rows(ctx.db, `SELECT e.* FROM commission_entries e WHERE e.partner_id = $1 AND e.direction = 'payable_to_partner'
        AND e.status IN ('approved','partially_paid') AND e.approved_amount > e.paid_amount AND ($2::uuid[] IS NULL OR e.id = ANY($2))
        AND NOT EXISTS (SELECT 1 FROM commission_payout_items i JOIN commission_payouts po ON po.id = i.payout_id WHERE i.entry_id = e.id AND po.status IN ('pending_approval','approved'))
      FOR UPDATE`, [b.partner_id, b.entry_ids?.length ? b.entry_ids : null]);
    if (!entries.length) throw ruleViolation('No approved, unpaid commission entries available for payout');
    const amount = round2(entries.reduce((s, e) => s + Number(e.approved_amount) - Number(e.paid_amount), 0));
    const number = await nextNumber(ctx, 'payout', 'PYT');
    const po = await one(ctx.db, `INSERT INTO commission_payouts (org_id, number, partner_id, amount, requested_by, notes) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [ctx.actor.orgId, number, b.partner_id, amount, ctx.actor.userId, b.notes ?? null]);
    for (const e of entries) {
      await ctx.db.query('INSERT INTO commission_payout_items (payout_id, entry_id, org_id, amount) VALUES ($1,$2,$3,$4)', [po.id, e.id, ctx.actor.orgId, round2(Number(e.approved_amount) - Number(e.paid_amount))]);
    }
    await audit(ctx, 'payout.requested', 'commission_payout', po.id, null, { number, amount, entries: entries.length });
    const approval = await requestApproval(ctx, { type: 'commission_payout', entityType: 'commission_payout', entityId: po.id, partnerId: b.partner_id,
      title: `Payout ${number}: ${inr(amount)} to ${partner.legal_name}`, requiredPermission: 'commissions.approve', requestedChange: { amount, entries: entries.length } });
    return { payout: po, approval };
  });

  r.post('/api/commission-payouts/:id/mark-paid', { perm: 'commissions.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ payout_reference: z.string().min(3).max(100), payout_mode: z.enum(['bank_transfer', 'upi', 'cheque']), paid_at: DATE }), req.body);
    const po = await lockOr404<any>(ctx, 'commission_payouts', id, 'Payout');
    if (po.status !== 'approved') throw ruleViolation('Only approved payouts can be marked paid');
    if (b.paid_at > today()) throw badRequest('Paid date cannot be in the future');
    await ctx.db.query(`UPDATE commission_payouts SET status = 'paid', payout_reference = $2, payout_mode = $3, paid_at = $4, recorded_by = $5 WHERE id = $1`,
      [id, b.payout_reference, b.payout_mode, b.paid_at, ctx.actor.userId]);
    const items = await rows(ctx.db, 'SELECT * FROM commission_payout_items WHERE payout_id = $1', [id]);
    for (const i of items) {
      const e = await lockOr404<any>(ctx, 'commission_entries', i.entry_id, 'Commission entry');
      const paid = Math.min(Number(e.approved_amount), round2(Number(e.paid_amount) + Number(i.amount)));
      await ctx.db.query('UPDATE commission_entries SET paid_amount = $2, status = $3 WHERE id = $1', [e.id, paid, paid >= Number(e.approved_amount) ? 'paid' : 'partially_paid']);
    }
    await audit(ctx, 'payout.paid', 'commission_payout', id, { status: 'approved' }, { status: 'paid', ...b });
    await logActivity(ctx, 'partner', po.partner_id, 'payment_update', `Commission payout ${po.number} of ${inr(po.amount)} paid (ref ${b.payout_reference})`, { partnerVisible: true });
    const partnerUsers = await rows(ctx.db, `SELECT id FROM users WHERE partner_id = $1 AND status = 'active'`, [po.partner_id]);
    await notify(ctx, partnerUsers.map((u) => u.id), 'payout.paid', `Commission payout ${po.number} of ${inr(po.amount)} has been paid`, { entityType: 'commission_payout', entityId: id });
    await emit(ctx, 'payout.paid', 'commission_payout', id, { number: po.number, amount: po.amount, partner_id: po.partner_id });
  });

  r.post('/api/commission-payouts/:id/cancel', { perm: 'commissions.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { reason } = parse(z.object({ reason: z.string().min(5).max(1000) }), req.body);
    const po = await lockOr404<any>(ctx, 'commission_payouts', id, 'Payout');
    if (!['pending_approval', 'approved'].includes(po.status)) throw conflict(`Payout is ${po.status}`);
    await ctx.db.query(`UPDATE commission_payouts SET status = 'cancelled', notes = COALESCE(notes || E'\\n', '') || $2 WHERE id = $1`, [id, `Cancelled: ${reason}`]);
    await cancelOpenApprovals(ctx, 'commission_payout', id, `Payout cancelled: ${reason}`);
    await audit(ctx, 'payout.cancelled', 'commission_payout', id, { status: po.status }, { status: 'cancelled' }, { reason });
  });

  r.get('/api/commissions/summary', { perm: 'commissions.view' }, async (ctx) => {
    const byStatus = await rows(ctx.db, `SELECT status, count(*)::int AS n, COALESCE(sum(calculated_amount + adjustments_total),0) AS amount FROM commission_entries GROUP BY status`);
    const byPartner = await rows(ctx.db, `SELECT pa.id, pa.legal_name, COALESCE(sum(e.calculated_amount + e.adjustments_total) FILTER (WHERE e.status <> 'not_eligible'),0) AS earned,
        COALESCE(sum(e.approved_amount - e.paid_amount) FILTER (WHERE e.status IN ('approved','partially_paid')),0) AS payable, COALESCE(sum(e.paid_amount),0) AS paid
      FROM commission_entries e JOIN partners pa ON pa.id = e.partner_id GROUP BY pa.id ORDER BY earned DESC LIMIT 50`);
    return { by_status: byStatus, by_partner: byPartner };
  });

  r.get('/api/partners/:id/commission-statement', { perm: 'commissions.view' }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    if (ctx.actor.partnerId && ctx.actor.partnerId !== id) throw forbidden();
    const q = req.query as { from?: string; to?: string; format?: string };
    const from = q.from && /^\d{4}-\d{2}-\d{2}$/.test(q.from) ? q.from : `${today().slice(0, 4)}-01-01`;
    const to = q.to && /^\d{4}-\d{2}-\d{2}$/.test(q.to) ? q.to : today();
    const st = await partnerStatement(ctx, id, from, to);
    if (q.format !== 'pdf') return st;
    const org = await one(ctx.db, 'SELECT name, is_demo FROM organizations WHERE id = $1', [ctx.actor.orgId]);
    const pdf = await simplePdf({
      orgName: org.name, isDemo: org.is_demo, title: 'Commission Statement', subtitle: `${st.partner.legal_name} (${st.partner.number}) · ${from} to ${to}`,
      sections: [
        { heading: 'Balance (all time)', pairs: [['Earned (net of adjustments)', inr(st.balance.earned)], ['Approved, unpaid', inr(st.balance.payable)], ['Paid', inr(st.balance.paid)],
          ['Recoverable from partner', inr(Math.abs(Number(st.balance.recoverable)))]] },
        { heading: 'Entries', columns: [{ label: 'Entry', width: 70 }, { label: 'Date', width: 60 }, { label: 'Project', width: 75 }, { label: 'Payment', width: 70 },
          { label: 'Net', width: 80, align: 'right' }, { label: 'Paid', width: 80, align: 'right' }, { label: 'Status', width: 80 }],
          rows: st.entries.map((e) => [e.number, String(e.date).slice(0, 10), e.project_number, e.payment_number, inr(Number(e.calculated_amount) + Number(e.adjustments_total)), inr(e.paid_amount), e.status.replace('_', ' ')]) },
        { heading: 'Payouts', columns: [{ label: 'Payout', width: 90 }, { label: 'Amount', width: 100, align: 'right' }, { label: 'Status', width: 90 }, { label: 'Reference', width: 140 }, { label: 'Paid on', width: 95 }],
          rows: st.payouts.map((p) => [p.number, inr(p.amount), p.status, p.payout_reference ?? '—', p.paid_on ? String(p.paid_on).slice(0, 10) : '—']) },
      ],
      footer: 'Commission accrues only on collections verified by AIEC finance, under the agreement snapshot recorded on each entry.',
    });
    return new RawResponse(pdf, 'application/pdf', `commission-statement-${st.partner.number}.pdf`, true);
  });

  // Accrues any verified collections of the project that have no ledger entry yet
  // (e.g. the booking advance verified before a partner accepted the project).
  r.post('/api/projects/:id/accrue-commissions', { perm: 'commissions.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const p = await lockOr404<any>(ctx, 'projects', id, 'Project');
    if (!p.partner_id) throw ruleViolation('Project has no partner');
    const missing = await rows(ctx.db, `SELECT id FROM payments pay WHERE project_id = $1 AND status IN ('verified','partially_refunded')
      AND NOT EXISTS (SELECT 1 FROM commission_entries e WHERE e.payment_id = pay.id) ORDER BY payment_date`, [id]);
    const created = [];
    for (const m of missing) created.push(await accrueCommissionForPayment(ctx, m.id));
    return { accrued: created.filter(Boolean).length };
  });
  void hasPerm;
  void requirePerm;
}
