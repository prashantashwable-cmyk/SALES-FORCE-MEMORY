import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import { elevated, type Ctx } from '../lib/ctx.js';
import { forbidden, notFound } from '../lib/errors.js';
import { parse, RawResponse, type Router } from '../http/router.js';
import { signedFileUrl } from './documents.js';
import { paymentSchema, recordPayment } from './finance.js';
import { getQuotation, recordQuotationDecision } from './quotations.js';

/**
 * Customer self-service portal. Every query runs under the customer's RLS scope
 * (app.customer_id), so only the customer's own records are ever returned; the
 * explicit customer_id filters are a second line of defence.
 */
function customerId(ctx: Ctx): string {
  if (!ctx.actor.customerId) throw forbidden('Customer portal only');
  return ctx.actor.customerId;
}

async function portalDocuments(ctx: Ctx, where: string, params: unknown[]) {
  const docs = await rows(ctx.db, `SELECT d.id, d.number, d.title, d.category, d.status, d.created_at, d.project_id, f.id AS file_id, f.storage_key, f.filename, f.mime_type
    FROM documents d JOIN document_versions v ON v.document_id = d.id AND v.version_no = d.current_version JOIN files f ON f.id = v.file_id
    WHERE d.access_policy IN ('customer','partner_and_customer') AND d.status <> 'archived' AND ${where} ORDER BY d.created_at DESC`, params);
  return docs.map(({ storage_key, file_id, filename, mime_type, ...d }) => ({
    ...d, filename, url: signedFileUrl(ctx, { id: file_id, storage_key, filename, mime_type }),
  }));
}

async function projectPortalView(ctx: Ctx, id: string) {
  const cid = customerId(ctx);
  const p = await maybeOne(ctx.db, `SELECT id, number, name, status, site_address, city, state, lift_category, lift_count, floors, contract_value,
    target_start, target_completion, actual_completion, completed_at, warranty_months FROM projects WHERE id = $1 AND customer_id = $2`, [id, cid]);
  if (!p) throw notFound('Project');
  const milestones = await rows(ctx.db, `SELECT name, phase, status, planned_end, approved_at FROM project_milestones WHERE project_id = $1 ORDER BY sequence`, [id]);
  const payment_milestones = await rows(ctx.db, `SELECT id, name, percentage, amount_due, amount_verified, amount_refunded, due_date, status,
    amount_due - amount_verified + amount_refunded AS outstanding FROM payment_milestones WHERE project_id = $1 ORDER BY sequence`, [id]);
  const invoices = await rows(ctx.db, `SELECT id, number, issue_date, due_date, amount, status FROM invoices WHERE project_id = $1 ORDER BY issue_date`, [id]);
  const payments = await rows(ctx.db, `SELECT id, number, amount, payment_date, mode, reference, status, verified_at, payment_milestone_id FROM payments
    WHERE project_id = $1 ORDER BY created_at DESC`, [id]);
  const handover = await maybeOne(ctx.db, 'SELECT handover_date, customer_signatory FROM handover_records WHERE project_id = $1', [id]);
  const documents = await portalDocuments(ctx, 'd.project_id = $1', [id]);
  const approved = milestones.filter((m) => m.status === 'approved').length;
  return { ...p, completion_pct: milestones.length ? Math.round((100 * approved) / milestones.length) : 0, milestones, payment_milestones, invoices, payments, handover, documents };
}

/** Confirms (under the customer's own RLS scope) that the quotation is theirs and issued to them. */
async function ownQuotation(ctx: Ctx, id: string) {
  const q = await maybeOne(ctx.db, 'SELECT id, current_version_id, accepted_version_id, status FROM quotations WHERE id = $1 AND customer_id = $2', [id, customerId(ctx)]);
  if (!q) throw notFound('Quotation');
  return q;
}

function quotationForCustomer(q: any) {
  const visible = q.versions.filter((v: any) => ['issued', 'accepted', 'declined'].includes(v.status));
  return {
    id: q.id, number: q.number, title: q.title, status: q.status, valid_until: q.valid_until, issued_at: q.issued_at, accepted_at: q.accepted_at,
    accepted_by_name: q.accepted_by_name, rejection_reason: q.rejection_reason, site_address: q.site_address, product_name: q.product_name,
    can_decide: q.status === 'issued' && (!q.valid_until || q.valid_until >= new Date().toISOString().slice(0, 10)),
    versions: visible.map((v: any) => ({
      id: v.id, version_no: v.version_no, status: v.status, lift_count: v.lift_count, specs: v.specs, subtotal: v.subtotal, discount_amount: v.discount_amount,
      taxable_amount: v.taxable_amount, tax_rate: v.tax_rate, tax_amount: v.tax_amount, total: v.total, advance_amount: v.advance_amount,
      payment_schedule: v.payment_schedule, delivery_weeks: v.delivery_weeks, installation_weeks: v.installation_weeks, warranty_months: v.warranty_months,
      exclusions: v.exclusions, terms: v.terms, special_conditions: v.special_conditions, items: v.items,
    })),
  };
}

export function registerPortalRoutes(r: Router) {
  r.get('/api/portal/summary', { perm: 'portal.customer' }, async (ctx) => {
    const cid = customerId(ctx);
    const customer = await one(ctx.db, 'SELECT id, number, name, phone, email, address, city, state FROM customers WHERE id = $1', [cid]);
    const quotations = await rows(ctx.db, `SELECT q.id, q.number, q.title, q.status, q.valid_until, q.issued_at, v.total FROM quotations q
      LEFT JOIN quotation_versions v ON v.id = q.current_version_id WHERE q.customer_id = $1 ORDER BY q.issued_at DESC NULLS LAST`, [cid]);
    const projects = await rows(ctx.db, `SELECT p.id, p.number, p.name, p.status, p.target_completion, p.contract_value,
      (SELECT round(100.0 * count(*) FILTER (WHERE m.status = 'approved') / NULLIF(count(*),0)) FROM project_milestones m WHERE m.project_id = p.id) AS completion_pct,
      (SELECT COALESCE(sum(pm.amount_due - pm.amount_verified + pm.amount_refunded),0) FROM payment_milestones pm WHERE pm.project_id = p.id AND pm.status IN ('due','partially_paid','overdue','proof_submitted','under_verification')) AS amount_due_now
      FROM projects p WHERE p.customer_id = $1 AND p.status <> 'cancelled' ORDER BY p.created_at DESC`, [cid]);
    const payments = await rows(ctx.db, `SELECT p.id, p.number, p.amount, p.payment_date, p.status, pr.number AS project_number FROM payments p
      JOIN projects pr ON pr.id = p.project_id WHERE p.customer_id = $1 ORDER BY p.created_at DESC LIMIT 20`, [cid]);
    const assets = await rows(ctx.db, `SELECT a.id, a.number, a.lift_category, a.site_address, a.warranty_end, a.status,
      (SELECT json_build_object('id', m.id, 'number', m.number, 'contract_type', m.contract_type, 'end_date', m.end_date, 'status', m.status)
         FROM amc_contracts m WHERE m.asset_id = a.id AND m.status = 'active' ORDER BY m.end_date DESC LIMIT 1) AS active_amc,
      (SELECT min(v.scheduled_date) FROM service_visits v WHERE v.asset_id = a.id AND v.status = 'scheduled') AS next_visit
      FROM assets a WHERE a.customer_id = $1 ORDER BY a.number`, [cid]);
    const tickets = await rows(ctx.db, `SELECT t.id, t.number, t.complaint, t.severity, t.status, t.reported_at, t.resolved_at, a.number AS asset_number
      FROM service_tickets t JOIN assets a ON a.id = t.asset_id WHERE t.customer_id = $1 ORDER BY t.reported_at DESC LIMIT 20`, [cid]);
    const documents = await portalDocuments(ctx, '(d.customer_id = $1 OR d.project_id IN (SELECT id FROM projects WHERE customer_id = $1))', [cid]);
    return { customer, quotations, projects, payments, assets, tickets, documents };
  });

  r.get('/api/portal/quotations/:id', { perm: 'portal.customer' }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    await ownQuotation(ctx, id);
    // Ownership verified in the customer's scope; the full record joins internal tables.
    const q = await elevated(ctx, (e) => getQuotation(e, id));
    return quotationForCustomer(q);
  });

  r.get('/api/portal/quotations/:id/pdf', { perm: 'portal.customer' }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const own = await ownQuotation(ctx, id);
    const versionId = own.accepted_version_id ?? own.current_version_id;
    const doc = await maybeOne(ctx.db, `SELECT f.id, f.storage_key, f.filename, f.mime_type FROM documents d JOIN document_versions v ON v.document_id = d.id
      JOIN files f ON f.id = v.file_id WHERE d.entity_type = 'quotation' AND d.entity_id = $1 AND d.category = 'quotation' ORDER BY d.created_at DESC LIMIT 1`, [id]);
    if (!doc) throw notFound('Quotation document');
    const { storage } = await import('../lib/storage.js');
    return new RawResponse(await storage.get(doc.storage_key), 'application/pdf', doc.filename || `quotation-${versionId}.pdf`, true);
  });

  r.post('/api/portal/quotations/:id/decision', { perm: 'portal.customer', rateLimit: { max: 20, timeWindow: '1 minute' } }, async (ctx, req) => {
    const b = parse(z.object({
      decision: z.enum(['accepted', 'rejected']),
      accepted_by_name: z.string().trim().min(2).max(120).optional().nullable(),
      reason: z.string().trim().max(1000).optional().nullable(),
    }).refine((v) => v.decision !== 'accepted' || !!v.accepted_by_name, { message: 'Please type your full name to accept', path: ['accepted_by_name'] }), req.body);
    return recordQuotationDecision(ctx, (req.params as any).id, b, 'portal');
  });

  r.get('/api/portal/projects/:id', { perm: 'portal.customer' }, async (ctx, req) => projectPortalView(ctx, (req.params as any).id));

  r.post('/api/portal/payments', { perm: 'portal.customer', rateLimit: { max: 20, timeWindow: '1 minute' } }, async (ctx, req) => {
    customerId(ctx);
    const b = parse(paymentSchema, req.body);
    const pay = await recordPayment(ctx, b, 'customer_portal');
    return { ...pay, message: 'Payment proof submitted. It will be counted once AIEC finance verifies it against the bank statement.' };
  });
}
