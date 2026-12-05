import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import { assertEntityAccess } from '../lib/access.js';
import { addDays, audit, emit, getOr404, lockOr404, logActivity, nextNumber, notify, today, usersWithPermission } from '../lib/core.js';
import { elevated, hasPerm, requirePerm, type Ctx } from '../lib/ctx.js';
import { badRequest, conflict, forbidden, notFound, ruleViolation } from '../lib/errors.js';
import { inr, simplePdf } from '../lib/pdf.js';
import { allocate, round2 } from '../lib/pricing.js';
import { getSetting } from '../lib/settings.js';
import { parse, RawResponse, runList, type Router } from '../http/router.js';
import { registerApprovalHandler, requestApproval, type Approval } from './approvals.js';
import { accrueCommissionForPayment, reverseCommissionForRefund } from './commissions.js';

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const PAYMENT_MODES = ['bank_transfer', 'upi', 'cheque', 'cash', 'card', 'gateway', 'other'] as const;

interface ScheduleRow { key: string; name: string; percentage: number; trigger_type?: string; trigger_ref?: string | null; amount?: number }

/** Creates the project's payment milestones from the accepted quotation's schedule (amounts sum exactly to the contract value). */
export async function createPaymentMilestones(ctx: Ctx, project: any, schedule: ScheduleRow[]) {
  if (!Array.isArray(schedule) || !schedule.length) throw ruleViolation('Accepted quotation has no payment schedule');
  const amounts = allocate(Number(project.contract_value), schedule.map((s) => Number(s.percentage)));
  const msKeys = new Set((await rows(ctx.db, 'SELECT key FROM project_milestones WHERE project_id = $1', [project.id])).map((m) => m.key));
  const dueDays = await getSetting<number>(ctx.db, ctx.actor.orgId, 'finance.invoice_due_days');
  for (const [i, s] of schedule.entries()) {
    let triggerType = s.trigger_type ?? 'manual';
    let triggerRef = s.trigger_ref ?? null;
    // A milestone trigger that does not exist in this project's installation template becomes a manual trigger.
    if (triggerType === 'installation_milestone' && (!triggerRef || !msKeys.has(triggerRef))) {
      triggerType = 'manual';
      triggerRef = null;
    }
    const m = await one(ctx.db, `INSERT INTO payment_milestones (org_id, project_id, key, name, sequence, percentage, amount_due, trigger_type, trigger_ref, template_key)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [ctx.actor.orgId, project.id, s.key, s.name, i + 1, s.percentage, amounts[i], triggerType, triggerRef, s.key]);
    if (triggerType === 'on_order') await makeDue(ctx, m, addDays(today(), dueDays), 'Payable on order confirmation');
  }
}

/** Marks a milestone due, raises its invoice and notifies the customer and finance. */
async function makeDue(ctx: Ctx, m: any, dueDate: string, reason: string) {
  if (m.status !== 'not_due') return;
  await ctx.db.query(`UPDATE payment_milestones SET status = 'due', due_date = $2 WHERE id = $1`, [m.id, dueDate]);
  const p = await one(ctx.db, 'SELECT id, number, customer_id FROM projects WHERE id = $1', [m.project_id]);
  const outstanding = round2(Number(m.amount_due) - (Number(m.amount_verified) - Number(m.amount_refunded)));
  if (outstanding > 0) {
    const number = await nextNumber(ctx, 'invoice', 'INV');
    await ctx.db.query(`INSERT INTO invoices (org_id, number, project_id, customer_id, payment_milestone_id, issue_date, due_date, amount, status, notes, created_by)
      VALUES ($1,$2,$3,$4,$5,current_date,$6,$7,'issued',$8,$9)`,
      [ctx.actor.orgId, number, p.id, p.customer_id, m.id, dueDate, outstanding, `${m.name} — ${reason}`, ctx.actor.userId]);
  }
  await audit(ctx, 'payment_milestone.due', 'project', p.id, { milestone: m.key, status: 'not_due' }, { status: 'due', due_date: dueDate, reason });
  await logActivity(ctx, 'project', p.id, 'payment_update', `Payment milestone due: ${m.name} (${inr(outstanding)}) by ${dueDate}`);
  const customerUsers = await rows(ctx.db, `SELECT id FROM users WHERE customer_id = $1 AND status = 'active'`, [p.customer_id]);
  await notify(ctx, [...customerUsers.map((u) => u.id), ...(await usersWithPermission(ctx, 'finance.record_payment'))], 'payment_milestone.due',
    `${p.number}: ${m.name} is due (${inr(outstanding)})`, { entityType: 'project', entityId: p.id, dedupeKey: `pm-due-${m.id}` });
  await emit(ctx, 'payment_milestone.due', 'payment_milestone', m.id, { project_id: p.id, project_number: p.number, name: m.name, amount: outstanding, due_date: dueDate });
}

/** Fires milestones whose trigger matches a project event (status reached / installation milestone approved). */
export async function triggerPaymentMilestones(ctx: Ctx, projectId: string, type: 'project_status' | 'installation_milestone', ref: string) {
  await elevated(ctx, async (e) => {
    const list = await rows(e.db, `SELECT * FROM payment_milestones WHERE project_id = $1 AND trigger_type = $2 AND trigger_ref = $3 AND status = 'not_due' FOR UPDATE`, [projectId, type, ref]);
    if (!list.length) return;
    const dueDays = await getSetting<number>(e.db, e.actor.orgId, 'finance.invoice_due_days');
    for (const m of list) await makeDue(e, m, addDays(today(), dueDays), type === 'project_status' ? `Project reached ${ref.replace(/_/g, ' ')}` : `Installation stage ${ref.replace(/_/g, ' ')} approved`);
  });
}

/** Derives a milestone's status from verified money and outstanding proofs (never from an uploaded screenshot alone). */
export async function recomputeMilestone(ctx: Ctx, milestoneId: string) {
  const m = await one(ctx.db, 'SELECT * FROM payment_milestones WHERE id = $1 FOR UPDATE', [milestoneId]);
  const pays = await rows(ctx.db, `SELECT status FROM payments WHERE payment_milestone_id = $1`, [milestoneId]);
  const grace = await getSetting<number>(ctx.db, ctx.actor.orgId, 'finance.overdue_grace_days');
  const net = round2(Number(m.amount_verified) - Number(m.amount_refunded));
  const due = Number(m.amount_due);
  let status: string;
  if (net >= due && (Number(m.amount_verified) > 0 || due === 0)) status = 'verified';
  else if (Number(m.amount_refunded) > 0 && net <= 0) status = 'refunded';
  else if (pays.some((p) => p.status === 'disputed')) status = 'disputed';
  else if (pays.some((p) => p.status === 'under_verification')) status = 'under_verification';
  else if (pays.some((p) => p.status === 'proof_submitted')) status = 'proof_submitted';
  else if (!m.due_date) status = net > 0 ? 'partially_paid' : 'not_due';
  else if (addDays(m.due_date, grace) < today()) status = 'overdue';
  else status = net > 0 ? 'partially_paid' : 'due';
  if (status !== m.status) await ctx.db.query('UPDATE payment_milestones SET status = $2 WHERE id = $1', [milestoneId, status]);
  // Keep the linked invoice in step with verified collections.
  const inv = await rows(ctx.db, `SELECT id FROM invoices WHERE payment_milestone_id = $1 AND status IN ('issued','partially_paid','paid')`, [milestoneId]);
  for (const i of inv) {
    await ctx.db.query(`UPDATE invoices SET status = $2 WHERE id = $1`, [i.id, status === 'verified' ? 'paid' : net > 0 ? 'partially_paid' : 'issued']);
  }
  return status;
}

export async function markMilestoneDue(ctx: Ctx, milestoneId: string, reason: string) {
  requirePerm(ctx, 'finance.invoice');
  const m = await lockOr404<any>(ctx, 'payment_milestones', milestoneId, 'Payment milestone');
  if (m.status !== 'not_due') throw conflict(`Milestone is already ${m.status}`);
  const dueDays = await getSetting<number>(ctx.db, ctx.actor.orgId, 'finance.invoice_due_days');
  await makeDue(ctx, m, addDays(today(), dueDays), reason);
}

/** Re-scales unpaid milestones after an approved contract value change. */
export async function rescalePaymentMilestones(ctx: Ctx, projectId: string, newValue: number) {
  const ms = await rows(ctx.db, 'SELECT * FROM payment_milestones WHERE project_id = $1 ORDER BY sequence FOR UPDATE', [projectId]);
  const fixed = ms.filter((m) => Number(m.amount_verified) > 0 || ['proof_submitted', 'under_verification', 'disputed'].includes(m.status));
  const open = ms.filter((m) => !fixed.includes(m));
  const fixedTotal = fixed.reduce((a, m) => a + Number(m.amount_due), 0);
  const remaining = round2(newValue - fixedTotal);
  if (remaining < 0) throw ruleViolation('New contract value is below amounts already collected or under verification');
  if (!open.length) {
    if (Math.abs(remaining) > 0.009) throw ruleViolation('No unpaid milestone remains to absorb the change; raise a credit note or new milestone');
    return;
  }
  const amounts = allocate(remaining, open.map((m) => Number(m.percentage) || 1));
  for (const [i, m] of open.entries()) {
    await ctx.db.query('UPDATE payment_milestones SET amount_due = $2, percentage = $3 WHERE id = $1', [m.id, amounts[i], newValue > 0 ? round2((amounts[i] / newValue) * 100) : 0]);
    await ctx.db.query(`UPDATE invoices SET status = 'cancelled', notes = COALESCE(notes,'') || ' (superseded by scope change)' WHERE payment_milestone_id = $1 AND status = 'issued'`, [m.id]);
    if (m.due_date && amounts[i] > 0) {
      const number = await nextNumber(ctx, 'invoice', 'INV');
      const p = await one(ctx.db, 'SELECT customer_id FROM projects WHERE id = $1', [projectId]);
      await ctx.db.query(`INSERT INTO invoices (org_id, number, project_id, customer_id, payment_milestone_id, issue_date, due_date, amount, status, notes, created_by)
        VALUES ($1,$2,$3,$4,$5,current_date,$6,$7,'issued',$8,$9)`, [ctx.actor.orgId, number, projectId, p.customer_id, m.id, m.due_date, amounts[i], `${m.name} — revised after scope change`, ctx.actor.userId]);
    }
  }
}

export const paymentSchema = z.object({
  project_id: z.string().uuid(),
  payment_milestone_id: z.string().uuid(),
  amount: z.coerce.number().positive().max(1e11),
  payment_date: DATE,
  mode: z.enum(PAYMENT_MODES),
  reference: z.string().trim().max(100).optional().nullable(),
  bank_account: z.string().max(100).optional().nullable(),
  receipt_file_id: z.string().uuid().optional().nullable(),
  notes: z.string().max(2000).optional().nullable(),
});

/** Records a collection as proof only; it never counts as received until finance verifies it. */
export async function recordPayment(ctx: Ctx, input: z.infer<typeof paymentSchema>, source: 'finance' | 'customer_portal') {
  const p = await maybeOne<any>(ctx.db, 'SELECT * FROM projects WHERE id = $1', [input.project_id]);
  if (!p) throw notFound('Project');
  if (p.status === 'cancelled') throw conflict('Project is cancelled');
  if (source === 'customer_portal' && p.customer_id !== ctx.actor.customerId) throw notFound('Project');
  const m = await maybeOne<any>(ctx.db, 'SELECT * FROM payment_milestones WHERE id = $1 AND project_id = $2', [input.payment_milestone_id, p.id]);
  if (!m) throw badRequest('Payment milestone does not belong to this project');
  if (m.status === 'verified') throw conflict('This milestone is already fully paid');
  const outstanding = round2(Number(m.amount_due) - Number(m.amount_verified) + Number(m.amount_refunded));
  if (input.amount > outstanding + 0.009) throw ruleViolation(`Amount exceeds the milestone's outstanding balance (${inr(outstanding)})`);
  if (input.payment_date > today()) throw badRequest('Payment date cannot be in the future');
  if (input.mode !== 'cash' && !input.reference) throw badRequest('Transaction reference (UTR / cheque no / transaction id) is required');
  if (source === 'customer_portal' && !input.receipt_file_id) throw badRequest('Upload the payment receipt or screenshot as proof');
  if (input.receipt_file_id && !(await maybeOne(ctx.db, 'SELECT 1 FROM files WHERE id = $1', [input.receipt_file_id]))) throw badRequest('Receipt file not found');
  const number = await nextNumber(ctx, 'payment', 'PAY');
  const id = (await one(ctx.db, 'SELECT gen_random_uuid() AS id')).id;
  await ctx.db.query(`INSERT INTO payments (id, org_id, number, project_id, customer_id, payment_milestone_id, amount, payment_date, mode, reference, bank_account,
      receipt_file_id, status, source, recorded_by, verification_notes)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'proof_submitted',$13,$14,$15)`,
    [id, ctx.actor.orgId, number, p.id, p.customer_id, m.id, input.amount, input.payment_date, input.mode, input.reference || null, input.bank_account ?? null,
      input.receipt_file_id ?? null, source, ctx.actor.userId, input.notes ?? null]);
  await elevated(ctx, async (e) => {
    await recomputeMilestone(e, m.id);
    await audit(e, 'payment.recorded', 'payment', id, null, { number, amount: input.amount, mode: input.mode, reference: input.reference ?? null, source, milestone: m.key });
    await logActivity(e, 'project', p.id, 'payment_update', `Payment proof ${number} received: ${inr(input.amount)} via ${input.mode.replace('_', ' ')} — pending verification`);
    const verifiers = (await usersWithPermission(e, 'finance.verify_payment')).filter((u) => u !== ctx.actor.userId);
    await notify(e, verifiers, 'payment.proof_submitted', `Verify payment ${number} (${inr(input.amount)}) for ${p.number}`, { entityType: 'payment', entityId: id });
    await emit(e, 'payment.proof_submitted', 'payment', id, { number, amount: input.amount, project_id: p.id, project_number: p.number, source });
  });
  return elevated(ctx, (e) => one(e.db, 'SELECT * FROM payments WHERE id = $1', [id]));
}

export async function verifyPayment(ctx: Ctx, id: string, input: { bank_statement_ref?: string | null; notes?: string | null }) {
  requirePerm(ctx, 'finance.verify_payment');
  if (ctx.actor.partnerId || ctx.actor.customerId) throw forbidden();
  const pay = await lockOr404<any>(ctx, 'payments', id, 'Payment');
  if (!['proof_submitted', 'under_verification'].includes(pay.status)) throw conflict(`Payment is ${pay.status}`);
  const independent = await getSetting<boolean>(ctx.db, ctx.actor.orgId, 'finance.require_independent_verification');
  if (independent && pay.recorded_by === ctx.actor.userId) throw forbidden('A payment must be verified by someone other than the person who recorded it');
  if (pay.mode !== 'cash' && !input.bank_statement_ref) throw badRequest('Bank statement / settlement reference is required to verify a non-cash payment');
  if (pay.mode === 'cash' && !input.notes) throw badRequest('Cash receipt details are required to verify a cash payment');
  const m = await one(ctx.db, 'SELECT * FROM payment_milestones WHERE id = $1 FOR UPDATE', [pay.payment_milestone_id]);
  const outstanding = round2(Number(m.amount_due) - Number(m.amount_verified) + Number(m.amount_refunded));
  if (Number(pay.amount) > outstanding + 0.009) throw ruleViolation(`Verifying would exceed the milestone balance (${inr(outstanding)} outstanding) — reject and record the correct amount`);
  await ctx.db.query(`UPDATE payments SET status = 'verified', verified_by = $2, verified_at = now(), bank_statement_ref = $3,
      verification_notes = COALESCE($4, verification_notes) WHERE id = $1`, [id, ctx.actor.userId, input.bank_statement_ref ?? null, input.notes ?? null]);
  await ctx.db.query(`INSERT INTO payment_verifications (org_id, payment_id, action, actor_id, notes, bank_statement_ref) VALUES ($1,$2,'verify',$3,$4,$5)`,
    [ctx.actor.orgId, id, ctx.actor.userId, input.notes ?? null, input.bank_statement_ref ?? null]);
  await ctx.db.query('UPDATE payment_milestones SET amount_verified = amount_verified + $2 WHERE id = $1', [m.id, pay.amount]);
  const status = await recomputeMilestone(ctx, m.id);
  const p = await one(ctx.db, 'SELECT * FROM projects WHERE id = $1', [pay.project_id]);
  await audit(ctx, 'payment.verified', 'payment', id, { status: pay.status }, { status: 'verified', amount: pay.amount, bank_statement_ref: input.bank_statement_ref ?? null, milestone_status: status });
  await logActivity(ctx, 'project', p.id, 'payment_update', `Payment ${pay.number} verified: ${inr(pay.amount)} (${m.name} → ${status.replace('_', ' ')})`);
  const commission = await accrueCommissionForPayment(ctx, id);
  const customerUsers = await rows(ctx.db, `SELECT id FROM users WHERE customer_id = $1 AND status = 'active'`, [p.customer_id]);
  await notify(ctx, [...customerUsers.map((u) => u.id), p.project_manager_id, pay.recorded_by], 'payment.verified', `Payment ${pay.number} of ${inr(pay.amount)} verified for ${p.number}`, { entityType: 'project', entityId: p.id });
  await emit(ctx, 'payment.verified', 'payment', id, { number: pay.number, amount: pay.amount, project_id: p.id, project_number: p.number, milestone: m.key, milestone_status: status });
  return { payment: await one(ctx.db, 'SELECT * FROM payments WHERE id = $1', [id]), milestone_status: status, commission };
}

registerApprovalHandler('refund', {
  onApprove: async (ctx, a: Approval) => {
    const r = await lockOr404<any>(ctx, 'refunds', a.entity_id, 'Refund');
    if (r.status !== 'pending_approval') throw conflict(`Refund is ${r.status}`);
    await ctx.db.query(`UPDATE refunds SET status = 'approved', approval_id = $2 WHERE id = $1`, [r.id, a.id]);
    await audit(ctx, 'refund.approved', 'payment', r.payment_id, { refund: r.number, status: 'pending_approval' }, { status: 'approved' }, { approvalId: a.id });
    await notify(ctx, [r.requested_by], 'refund.approved', `Refund ${r.number} approved — process and record the bank reference`, { entityType: 'payment', entityId: r.payment_id });
  },
  onReject: async (ctx, a: Approval) => {
    await ctx.db.query(`UPDATE refunds SET status = 'rejected', approval_id = $2 WHERE id = $1 AND status = 'pending_approval'`, [a.entity_id, a.id]);
  },
});

registerApprovalHandler('payment_adjustment', {
  onApprove: async (ctx, a: Approval) => {
    if (a.entity_type === 'commission_entry') {
      const { applyCommissionAdjustment } = await import('./commissions.js');
      await applyCommissionAdjustment(ctx, a);
      return;
    }
    const cn = await lockOr404<any>(ctx, 'credit_notes', a.entity_id, 'Credit note');
    if (cn.status !== 'pending_approval') throw conflict(`Credit note is ${cn.status}`);
    const inv = await one(ctx.db, 'SELECT * FROM invoices WHERE id = $1', [cn.invoice_id]);
    const m = await one(ctx.db, 'SELECT * FROM payment_milestones WHERE id = $1 FOR UPDATE', [inv.payment_milestone_id]);
    const net = Number(m.amount_verified) - Number(m.amount_refunded);
    if (Number(m.amount_due) - Number(cn.amount) < net - 0.009) throw ruleViolation('Credit note would reduce the milestone below the amount already collected; process a refund instead');
    await ctx.db.query(`UPDATE credit_notes SET status = 'approved', approval_id = $2 WHERE id = $1`, [cn.id, a.id]);
    await ctx.db.query('UPDATE payment_milestones SET amount_due = amount_due - $2 WHERE id = $1', [m.id, cn.amount]);
    await recomputeMilestone(ctx, m.id);
    await audit(ctx, 'credit_note.approved', 'project', cn.project_id, { milestone_amount_due: m.amount_due }, { credit_note: cn.number, amount: cn.amount }, { approvalId: a.id });
    await logActivity(ctx, 'project', cn.project_id, 'payment_update', `Credit note ${cn.number} approved: ${inr(cn.amount)} against ${inv.number}`);
  },
  onReject: async (ctx, a: Approval) => {
    if (a.entity_type === 'credit_note') await ctx.db.query(`UPDATE credit_notes SET status = 'rejected', approval_id = $2 WHERE id = $1 AND status = 'pending_approval'`, [a.entity_id, a.id]);
  },
});

async function receiptPdf(ctx: Ctx, paymentId: string) {
  const pay = await one(ctx.db, `SELECT pay.*, p.number AS project_number, p.name AS project_name, c.name AS customer_name, c.address, c.city, c.gstin,
      m.name AS milestone_name, v.name AS verified_by_name FROM payments pay JOIN projects p ON p.id = pay.project_id JOIN customers c ON c.id = pay.customer_id
      LEFT JOIN payment_milestones m ON m.id = pay.payment_milestone_id LEFT JOIN users v ON v.id = pay.verified_by WHERE pay.id = $1`, [paymentId]);
  if (!['verified', 'partially_refunded', 'refunded'].includes(pay.status)) throw ruleViolation('Receipts are issued only for verified payments');
  const org = await one(ctx.db, 'SELECT name, is_demo FROM organizations WHERE id = $1', [ctx.actor.orgId]);
  return simplePdf({
    orgName: org.name, isDemo: org.is_demo, title: 'Payment Receipt', subtitle: `${pay.number} · ${pay.payment_date}`,
    sections: [
      { heading: 'Received from', pairs: [['Customer', pay.customer_name], ['Address', [pay.address, pay.city].filter(Boolean).join(', ') || '—'], ['GSTIN', pay.gstin ?? '—']] },
      { heading: 'Payment', pairs: [['Project', `${pay.project_number} · ${pay.project_name}`], ['Milestone', pay.milestone_name ?? '—'], ['Amount', inr(pay.amount)],
        ['Mode', pay.mode.replace('_', ' ')], ['Reference', pay.reference ?? '—'], ['Verified', `${String(pay.verified_at).slice(0, 10)} by ${pay.verified_by_name ?? '—'}`],
        ...(Number(pay.amount_refunded) > 0 ? [['Refunded', inr(pay.amount_refunded)] as [string, string]] : [])] },
    ],
    footer: 'This receipt confirms funds verified against the bank statement by AIEC finance. It is system generated.',
  });
}

export function registerFinanceRoutes(r: Router) {
  r.get('/api/payments', { perm: 'finance.view' }, async (ctx, req) => runList(ctx, {
    from: `payments pay JOIN projects p ON p.id = pay.project_id JOIN customers c ON c.id = pay.customer_id LEFT JOIN payment_milestones m ON m.id = pay.payment_milestone_id
           LEFT JOIN users rb ON rb.id = pay.recorded_by LEFT JOIN users vb ON vb.id = pay.verified_by`,
    select: `pay.id, pay.number, pay.amount, pay.payment_date, pay.mode, pay.reference, pay.status, pay.source, pay.created_at, pay.verified_at, pay.amount_refunded,
             p.id AS project_id, p.number AS project_number, c.name AS customer_name, m.name AS milestone_name, rb.name AS recorded_by_name, vb.name AS verified_by_name`,
    search: ['pay.number', 'pay.reference', 'p.number', 'c.name'],
    filters: { status: 'pay.status', mode: 'pay.mode', project_id: 'pay.project_id', customer_id: 'pay.customer_id', source: 'pay.source' },
    sorts: { created_at: 'pay.created_at', payment_date: 'pay.payment_date', amount: 'pay.amount' },
    ranges: { payment: 'pay.payment_date' },
    defaultSort: 'pay.created_at',
  }, req.query as any));

  r.get('/api/payments/:id', { perm: 'finance.view' }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    await assertEntityAccess(ctx, 'payment', id);
    const pay = await one(ctx.db, `SELECT pay.*, p.number AS project_number, p.name AS project_name, c.name AS customer_name, m.name AS milestone_name, m.amount_due,
        rb.name AS recorded_by_name, vb.name AS verified_by_name FROM payments pay JOIN projects p ON p.id = pay.project_id JOIN customers c ON c.id = pay.customer_id
        LEFT JOIN payment_milestones m ON m.id = pay.payment_milestone_id LEFT JOIN users rb ON rb.id = pay.recorded_by LEFT JOIN users vb ON vb.id = pay.verified_by WHERE pay.id = $1`, [id]);
    const internal = !ctx.actor.partnerId;
    const [verifications, refunds, commissions] = await Promise.all([
      internal ? rows(ctx.db, `SELECT v.*, u.name AS actor_name FROM payment_verifications v JOIN users u ON u.id = v.actor_id WHERE v.payment_id = $1 ORDER BY v.created_at`, [id]) : [],
      internal ? rows(ctx.db, 'SELECT * FROM refunds WHERE payment_id = $1 ORDER BY created_at', [id]) : [],
      rows(ctx.db, 'SELECT id, number, status, calculated_amount, adjustments_total, calculation_basis FROM commission_entries WHERE payment_id = $1', [id]),
    ]);
    let receipt_url: string | null = null;
    let receipt_mime: string | null = null;
    if (pay.receipt_file_id) {
      const f = await maybeOne(ctx.db, 'SELECT id, storage_key, filename, mime_type FROM files WHERE id = $1', [pay.receipt_file_id]);
      if (f) { receipt_url = (await import('./documents.js')).signedFileUrl(ctx, f); receipt_mime = f.mime_type; }
    }
    return { ...pay, verifications, refunds, commissions, receipt_url, receipt_mime, can_verify: hasPerm(ctx, 'finance.verify_payment') && pay.recorded_by !== ctx.actor.userId };
  });

  r.post('/api/payments', { perm: 'finance.record_payment', internal: true }, async (ctx, req) => recordPayment(ctx, parse(paymentSchema, req.body), 'finance'));

  r.post('/api/payments/:id/start-review', { perm: 'finance.verify_payment', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const pay = await lockOr404<any>(ctx, 'payments', id, 'Payment');
    if (pay.status !== 'proof_submitted') throw conflict(`Payment is ${pay.status}`);
    await ctx.db.query(`UPDATE payments SET status = 'under_verification' WHERE id = $1`, [id]);
    await ctx.db.query(`INSERT INTO payment_verifications (org_id, payment_id, action, actor_id) VALUES ($1,$2,'start_review',$3)`, [ctx.actor.orgId, id, ctx.actor.userId]);
    await recomputeMilestone(ctx, pay.payment_milestone_id);
    await audit(ctx, 'payment.review_started', 'payment', id, { status: pay.status }, { status: 'under_verification' });
  });

  r.post('/api/payments/:id/verify', { perm: 'finance.verify_payment', internal: true }, async (ctx, req) => {
    const body = parse(z.object({ bank_statement_ref: z.string().trim().max(200).optional().nullable(), notes: z.string().max(2000).optional().nullable() }), req.body);
    return verifyPayment(ctx, (req.params as any).id, body);
  });

  r.post('/api/payments/:id/reject', { perm: 'finance.verify_payment', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { reason } = parse(z.object({ reason: z.string().min(5).max(2000) }), req.body);
    const pay = await lockOr404<any>(ctx, 'payments', id, 'Payment');
    if (!['proof_submitted', 'under_verification', 'disputed'].includes(pay.status)) throw conflict(`Payment is ${pay.status}`);
    await ctx.db.query(`UPDATE payments SET status = 'rejected', verification_notes = $2 WHERE id = $1`, [id, reason]);
    await ctx.db.query(`INSERT INTO payment_verifications (org_id, payment_id, action, actor_id, notes) VALUES ($1,$2,'reject',$3,$4)`, [ctx.actor.orgId, id, ctx.actor.userId, reason]);
    await recomputeMilestone(ctx, pay.payment_milestone_id);
    const p = await one(ctx.db, 'SELECT id, number, customer_id FROM projects WHERE id = $1', [pay.project_id]);
    await audit(ctx, 'payment.rejected', 'payment', id, { status: pay.status }, { status: 'rejected', reason });
    await logActivity(ctx, 'project', p.id, 'payment_update', `Payment proof ${pay.number} rejected: ${reason}`);
    const customerUsers = await rows(ctx.db, `SELECT id FROM users WHERE customer_id = $1 AND status = 'active'`, [p.customer_id]);
    await notify(ctx, [pay.recorded_by, ...customerUsers.map((u) => u.id)], 'payment.rejected', `Payment ${pay.number} could not be verified`, { entityType: 'project', entityId: p.id, body: reason });
    await emit(ctx, 'payment.rejected', 'payment', id, { number: pay.number, reason, project_number: p.number });
  });

  r.post('/api/payments/:id/dispute', { perm: 'finance.verify_payment', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { reason } = parse(z.object({ reason: z.string().min(5).max(2000) }), req.body);
    const pay = await lockOr404<any>(ctx, 'payments', id, 'Payment');
    if (!['proof_submitted', 'under_verification'].includes(pay.status)) throw conflict(`Only unverified payments can be disputed (current: ${pay.status})`);
    await ctx.db.query(`UPDATE payments SET status = 'disputed', verification_notes = $2 WHERE id = $1`, [id, reason]);
    await ctx.db.query(`INSERT INTO payment_verifications (org_id, payment_id, action, actor_id, notes) VALUES ($1,$2,'dispute',$3,$4)`, [ctx.actor.orgId, id, ctx.actor.userId, reason]);
    await recomputeMilestone(ctx, pay.payment_milestone_id);
    await audit(ctx, 'payment.disputed', 'payment', id, { status: pay.status }, { status: 'disputed', reason });
    await logActivity(ctx, 'project', pay.project_id, 'payment_update', `Payment ${pay.number} disputed: ${reason}`);
  });

  r.get('/api/payments/:id/receipt', { perm: ['finance.view', 'portal.customer'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const pay = await maybeOne(ctx.db, 'SELECT number FROM payments WHERE id = $1', [id]);
    if (!pay) throw notFound('Payment');
    if (ctx.actor.partnerId) throw forbidden();
    const pdf = await elevated(ctx, (e) => receiptPdf(e, id));
    return new RawResponse(pdf, 'application/pdf', `${pay.number}-receipt.pdf`, true);
  });

  // Refunds --------------------------------------------------------------------
  r.post('/api/payments/:id/refunds', { perm: 'finance.request_adjustment', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ amount: z.coerce.number().positive(), reason: z.string().min(10).max(2000) }), req.body);
    const pay = await lockOr404<any>(ctx, 'payments', id, 'Payment');
    if (!['verified', 'partially_refunded'].includes(pay.status)) throw ruleViolation('Only verified payments can be refunded');
    const pending = await one(ctx.db, `SELECT COALESCE(sum(amount),0) AS s FROM refunds WHERE payment_id = $1 AND status IN ('pending_approval','approved')`, [id]);
    const available = round2(Number(pay.amount) - Number(pay.amount_refunded) - Number(pending.s));
    if (body.amount > available + 0.009) throw ruleViolation(`Refundable balance is ${inr(available)}`);
    const number = await nextNumber(ctx, 'refund', 'RFD');
    const refund = await one(ctx.db, `INSERT INTO refunds (org_id, number, payment_id, amount, reason, requested_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [ctx.actor.orgId, number, id, body.amount, body.reason, ctx.actor.userId]);
    await audit(ctx, 'refund.requested', 'payment', id, null, { refund: number, amount: body.amount, reason: body.reason });
    const approval = await requestApproval(ctx, { type: 'refund', entityType: 'refund', entityId: refund.id, title: `Refund ${inr(body.amount)} on ${pay.number}`,
      requiredPermission: 'finance.approve_adjustment', reason: body.reason, requestedChange: { amount: body.amount, payment: pay.number } });
    return { refund, approval };
  });

  r.post('/api/refunds/:id/process', { perm: 'finance.verify_payment', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { processed_reference } = parse(z.object({ processed_reference: z.string().min(3).max(100) }), req.body);
    const rf = await lockOr404<any>(ctx, 'refunds', id, 'Refund');
    if (rf.status !== 'approved') throw ruleViolation('Refund must be approved before it is processed');
    const pay = await lockOr404<any>(ctx, 'payments', rf.payment_id, 'Payment');
    const newRefunded = round2(Number(pay.amount_refunded) + Number(rf.amount));
    if (newRefunded > Number(pay.amount) + 0.009) throw ruleViolation('Refund exceeds the payment amount');
    await ctx.db.query(`UPDATE refunds SET status = 'processed', processed_reference = $2, processed_at = now() WHERE id = $1`, [id, processed_reference]);
    await ctx.db.query(`UPDATE payments SET amount_refunded = $2, status = $3 WHERE id = $1`, [pay.id, newRefunded, newRefunded >= Number(pay.amount) ? 'refunded' : 'partially_refunded']);
    await ctx.db.query('UPDATE payment_milestones SET amount_refunded = amount_refunded + $2 WHERE id = $1', [pay.payment_milestone_id, rf.amount]);
    await recomputeMilestone(ctx, pay.payment_milestone_id);
    await reverseCommissionForRefund(ctx, pay.id, Number(rf.amount), `Refund ${rf.number}: ${rf.reason}`, rf.approval_id);
    await audit(ctx, 'refund.processed', 'payment', pay.id, { amount_refunded: pay.amount_refunded }, { amount_refunded: newRefunded, refund: rf.number, processed_reference });
    await logActivity(ctx, 'project', pay.project_id, 'payment_update', `Refund ${rf.number} of ${inr(rf.amount)} processed (ref ${processed_reference})`);
    await emit(ctx, 'payment.refunded', 'payment', pay.id, { refund: rf.number, amount: rf.amount });
  });

  r.get('/api/refunds', { perm: 'finance.view', internal: true }, async (ctx, req) => runList(ctx, {
    from: 'refunds rf JOIN payments pay ON pay.id = rf.payment_id JOIN projects p ON p.id = pay.project_id LEFT JOIN users u ON u.id = rf.requested_by',
    select: 'rf.*, pay.number AS payment_number, p.number AS project_number, p.id AS project_id, u.name AS requested_by_name',
    search: ['rf.number', 'pay.number', 'p.number'], filters: { status: 'rf.status' }, sorts: { created_at: 'rf.created_at', amount: 'rf.amount' }, defaultSort: 'rf.created_at',
  }, req.query as any));

  // Credit notes -------------------------------------------------------------------
  r.post('/api/invoices/:id/credit-notes', { perm: 'finance.request_adjustment', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ amount: z.coerce.number().positive(), reason: z.string().min(10).max(2000) }), req.body);
    const inv = await getOr404<any>(ctx, 'invoices', id, 'Invoice');
    if (inv.status === 'cancelled') throw conflict('Invoice is cancelled');
    if (body.amount > Number(inv.amount)) throw ruleViolation('Credit note cannot exceed the invoice amount');
    const number = await nextNumber(ctx, 'credit_note', 'CRN');
    const cn = await one(ctx.db, `INSERT INTO credit_notes (org_id, number, project_id, invoice_id, amount, reason, requested_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [ctx.actor.orgId, number, inv.project_id, id, body.amount, body.reason, ctx.actor.userId]);
    const approval = await requestApproval(ctx, { type: 'payment_adjustment', entityType: 'credit_note', entityId: cn.id, title: `Credit note ${inr(body.amount)} on ${inv.number}`,
      requiredPermission: 'finance.approve_adjustment', reason: body.reason, requestedChange: { amount: body.amount, invoice: inv.number } });
    return { credit_note: cn, approval };
  });

  // Receivables & invoices ----------------------------------------------------------
  r.get('/api/payment-milestones', { perm: 'finance.view' }, async (ctx, req) => runList(ctx, {
    from: 'payment_milestones m JOIN projects p ON p.id = m.project_id JOIN customers c ON c.id = p.customer_id',
    select: `m.*, (m.amount_due - m.amount_verified + m.amount_refunded) AS outstanding, p.number AS project_number, p.name AS project_name, c.name AS customer_name,
             CASE WHEN m.due_date IS NOT NULL AND m.status NOT IN ('verified','refunded') THEN current_date - m.due_date END AS days_past_due`,
    search: ['p.number', 'c.name', 'm.name'],
    filters: { status: 'm.status', project_id: 'm.project_id', customer_id: 'p.customer_id' },
    sorts: { due_date: 'm.due_date', amount_due: 'm.amount_due', created_at: 'm.created_at' },
    ranges: { due: 'm.due_date' },
    defaultSort: 'm.due_date',
  }, req.query as any));

  r.post('/api/payment-milestones/:id/mark-due', { perm: 'finance.invoice', internal: true }, async (ctx, req) => {
    const { reason } = parse(z.object({ reason: z.string().min(3).max(500) }), req.body);
    await markMilestoneDue(ctx, (req.params as any).id, reason);
  });

  r.get('/api/invoices', { perm: 'finance.view' }, async (ctx, req) => runList(ctx, {
    from: 'invoices i JOIN projects p ON p.id = i.project_id JOIN customers c ON c.id = i.customer_id LEFT JOIN payment_milestones m ON m.id = i.payment_milestone_id',
    select: `i.*, p.number AS project_number, c.name AS customer_name, m.name AS milestone_name,
             (SELECT COALESCE(sum(amount),0) FROM credit_notes cn WHERE cn.invoice_id = i.id AND cn.status = 'approved') AS credited`,
    search: ['i.number', 'p.number', 'c.name'], filters: { status: 'i.status', project_id: 'i.project_id' },
    sorts: { issue_date: 'i.issue_date', due_date: 'i.due_date', amount: 'i.amount' }, ranges: { issue: 'i.issue_date' }, defaultSort: 'i.issue_date',
  }, req.query as any));

  r.get('/api/invoices/:id/pdf', { perm: ['finance.view', 'portal.customer'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    if (ctx.actor.partnerId) throw forbidden();
    const inv = await maybeOne(ctx.db, `SELECT i.*, p.number AS project_number, p.name AS project_name, c.name AS customer_name, c.address, c.city, c.state, c.gstin, m.name AS milestone_name
      FROM invoices i JOIN projects p ON p.id = i.project_id JOIN customers c ON c.id = i.customer_id LEFT JOIN payment_milestones m ON m.id = i.payment_milestone_id WHERE i.id = $1`, [id]);
    if (!inv) throw notFound('Invoice');
    const org = await one(ctx.db, 'SELECT name, is_demo FROM organizations WHERE id = $1', [ctx.actor.orgId]);
    const pdf = await simplePdf({
      orgName: org.name, isDemo: org.is_demo, title: 'Invoice / Payment Demand', subtitle: `${inv.number} · issued ${inv.issue_date} · due ${inv.due_date}`,
      sections: [
        { heading: 'Bill to', pairs: [['Customer', inv.customer_name], ['Address', [inv.address, inv.city, inv.state].filter(Boolean).join(', ') || '—'], ['GSTIN', inv.gstin ?? '—']] },
        { heading: 'Details', columns: [{ label: 'Description', width: 360 }, { label: 'Amount', width: 155, align: 'right' }], rows: [[`${inv.project_number} · ${inv.milestone_name ?? inv.notes ?? ''}`, inr(inv.amount)]] },
        { heading: 'Status', pairs: [['Status', inv.status.replace('_', ' ')]] },
      ],
      footer: 'Amounts are inclusive of applicable taxes as per the accepted quotation. Payment is acknowledged only after verification by AIEC finance.',
    });
    return new RawResponse(pdf, 'application/pdf', `${inv.number}.pdf`, true);
  });

  r.get('/api/finance/summary', { perm: 'finance.view', internal: true }, async (ctx) => {
    const totals = await one(ctx.db, `SELECT
        COALESCE(sum(m.amount_due),0) AS billed_total,
        COALESCE(sum(m.amount_verified - m.amount_refunded),0) AS collected,
        COALESCE(sum(m.amount_due - m.amount_verified + m.amount_refunded) FILTER (WHERE m.due_date IS NOT NULL AND m.status NOT IN ('verified','refunded')),0) AS receivable,
        COALESCE(sum(m.amount_due - m.amount_verified + m.amount_refunded) FILTER (WHERE m.status = 'overdue'),0) AS overdue
      FROM payment_milestones m JOIN projects p ON p.id = m.project_id WHERE p.status <> 'cancelled'`);
    const pending = await one(ctx.db, `SELECT count(*)::int AS n, COALESCE(sum(amount),0) AS amount FROM payments WHERE status IN ('proof_submitted','under_verification')`);
    const aging = await rows(ctx.db, `SELECT CASE WHEN current_date - due_date <= 0 THEN 'current' WHEN current_date - due_date <= 30 THEN '1-30'
        WHEN current_date - due_date <= 60 THEN '31-60' WHEN current_date - due_date <= 90 THEN '61-90' ELSE '90+' END AS bucket,
        COALESCE(sum(amount_due - amount_verified + amount_refunded),0) AS amount, count(*)::int AS n
      FROM payment_milestones WHERE due_date IS NOT NULL AND status NOT IN ('verified','refunded') GROUP BY 1`);
    return { ...totals, pending_verification: pending, aging };
  });

  // Financial closure -----------------------------------------------------------------
  r.post('/api/projects/:id/financial-close', { perm: 'finance.close_project', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const p = await lockOr404<any>(ctx, 'projects', id, 'Project');
    if (p.financially_closed_at) throw conflict('Project is already financially closed');
    const unmet: string[] = [];
    if (p.status !== 'project_completed') unmet.push('Project must be completed');
    const ms = await one(ctx.db, `SELECT count(*) FILTER (WHERE status <> 'verified')::int AS open FROM payment_milestones WHERE project_id = $1`, [id]);
    if (ms.open) unmet.push(`${ms.open} payment milestone(s) not fully verified`);
    const pend = await one(ctx.db, `SELECT count(*)::int AS n FROM payments WHERE project_id = $1 AND status IN ('proof_submitted','under_verification','disputed')`, [id]);
    if (pend.n) unmet.push(`${pend.n} payment proof(s) awaiting verification`);
    const rf = await one(ctx.db, `SELECT count(*)::int AS n FROM refunds r JOIN payments pay ON pay.id = r.payment_id WHERE pay.project_id = $1 AND r.status IN ('pending_approval','approved')`, [id]);
    if (rf.n) unmet.push(`${rf.n} refund(s) not processed`);
    const com = await one(ctx.db, `SELECT count(*)::int AS n FROM commission_entries WHERE project_id = $1 AND status NOT IN ('paid','reversed','not_eligible')`, [id]);
    if (com.n) unmet.push(`${com.n} commission entr(y/ies) not settled`);
    if (unmet.length) throw ruleViolation('Project cannot be financially closed', { unmet });
    await ctx.db.query('UPDATE projects SET financially_closed_at = now() WHERE id = $1', [id]);
    await audit(ctx, 'project.financially_closed', 'project', id, null, { closed_by: ctx.actor.userId });
    await logActivity(ctx, 'project', id, 'payment_update', 'Project financially closed');
    await emit(ctx, 'project.financially_closed', 'project', id, { number: p.number });
  });
}
