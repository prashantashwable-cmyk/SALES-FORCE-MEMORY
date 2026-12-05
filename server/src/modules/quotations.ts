import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import { assertEntityAccess } from '../lib/access.js';
import { addDays, audit, emit, getOr404, lockOr404, logActivity, nextNumber, notify, today, usersWithPermission } from '../lib/core.js';
import { elevated, hasPerm, requirePerm, type Ctx } from '../lib/ctx.js';
import { badRequest, conflict, forbidden, notFound, ruleViolation } from '../lib/errors.js';
import { quotationPdf } from '../lib/pdf.js';
import { computePricing, productLines, quotationApprovalLevel, round2, type LineCategory, type ScheduleInput } from '../lib/pricing.js';
import { getSetting, type PaymentTemplateItem } from '../lib/settings.js';
import { saveFile } from '../lib/storage.js';
import { parse, RawResponse, runList, type Router } from '../http/router.js';
import { registerApprovalHandler, requestApproval } from './approvals.js';
import { createDocument } from './documents.js';
import { changeOpportunityStage } from './opportunities.js';

const lineSchema = z.object({
  category: z.enum(['equipment', 'manufacturing', 'installation', 'transportation', 'civil', 'electrical', 'other']),
  description: z.string().trim().min(1).max(500),
  quantity: z.coerce.number().positive().max(10000),
  unit_price: z.coerce.number().min(0).max(1e10),
});

const scheduleSchema = z.object({
  key: z.string().regex(/^[a-z0-9_]+$/).max(60),
  name: z.string().min(1).max(120),
  percentage: z.coerce.number().min(0).max(100),
  trigger_type: z.enum(['on_order', 'project_status', 'installation_milestone', 'manual']).optional(),
  trigger_ref: z.string().max(60).optional().nullable(),
});

const versionSchema = z.object({
  specs: z.record(z.any()).default({}),
  lift_count: z.coerce.number().int().min(1).max(50).default(1),
  lines: z.array(lineSchema).max(100).default([]),
  use_product_pricing: z.boolean().optional(),
  discount_type: z.enum(['none', 'percent', 'amount']).default('none'),
  discount_value: z.coerce.number().min(0).default(0),
  payment_schedule: z.array(scheduleSchema).max(20).optional(),
  delivery_weeks: z.coerce.number().int().min(0).max(520).optional().nullable(),
  installation_weeks: z.coerce.number().int().min(0).max(520).optional().nullable(),
  warranty_months: z.coerce.number().int().min(0).max(240).optional().nullable(),
  exclusions: z.string().max(10000).optional().nullable(),
  terms: z.string().max(20000).optional().nullable(),
  special_conditions: z.string().max(10000).optional().nullable(),
  change_note: z.string().max(1000).optional().nullable(),
});

const createSchema = versionSchema.extend({
  opportunity_id: z.string().uuid(),
  title: z.string().trim().min(2).max(200),
  product_id: z.string().uuid().optional().nullable(),
});

type VersionInput = z.infer<typeof versionSchema>;

async function defaultSchedule(ctx: Ctx): Promise<ScheduleInput[]> {
  const tpl = await getSetting<PaymentTemplateItem[]>(ctx.db, ctx.actor.orgId, 'finance.payment_template');
  return tpl.map((t) => ({ key: t.key, name: t.name, percentage: t.percentage, trigger_type: t.trigger_type, trigger_ref: t.trigger_ref }));
}

/** Computes and persists a draft version's commercial figures from its lines and configuration. */
async function writeVersion(ctx: Ctx, quotation: any, versionId: string | null, versionNo: number, input: VersionInput) {
  let lines = input.lines;
  if ((input.use_product_pricing || !lines.length) && quotation.product_id) {
    const product = await getOr404<any>(ctx, 'products', quotation.product_id, 'Product');
    const stops = Number(input.specs.stops ?? input.specs.floors ?? product.included_stops);
    lines = [...productLines(product, stops, input.lift_count), ...lines.filter((l) => l.category !== 'equipment' && l.category !== 'installation')];
  }
  const taxRates = await getSetting<Record<LineCategory, number>>(ctx.db, ctx.actor.orgId, 'tax.category_rates');
  const schedule = input.payment_schedule?.length ? input.payment_schedule : await defaultSchedule(ctx);
  let pricing;
  try {
    pricing = computePricing({
      lines,
      discount_type: input.discount_type,
      discount_value: input.discount_value,
      tax_rates: taxRates,
      payment_schedule: schedule.map((s) => ({ ...s, trigger_ref: s.trigger_ref ?? undefined })),
    });
  } catch (err) {
    throw ruleViolation((err as Error).message);
  }
  const managerLimit = await getSetting<number>(ctx.db, ctx.actor.orgId, 'quotation.manager_discount_limit_pct');
  const snapshot = { tax_rates: taxRates, manager_discount_limit_pct: managerLimit, tax_breakdown: pricing.tax_breakdown, computed_at: new Date().toISOString() };
  const defaults = {
    warranty: await getSetting<number>(ctx.db, ctx.actor.orgId, 'quotation.default_warranty_months'),
    exclusions: await getSetting<string>(ctx.db, ctx.actor.orgId, 'quotation.default_exclusions'),
    terms: (await maybeOne(ctx.db, 'SELECT body FROM quotation_terms WHERE is_default ORDER BY created_at LIMIT 1'))?.body ?? null,
  };
  const values = [
    JSON.stringify(input.specs), input.lift_count, pricing.subtotal, input.discount_type, input.discount_value, pricing.discount_amount,
    pricing.discount_pct, pricing.taxable_amount, pricing.effective_tax_rate, pricing.tax_amount, pricing.total, pricing.advance_amount,
    JSON.stringify(pricing.payment_schedule), input.delivery_weeks ?? null, input.installation_weeks ?? null, input.warranty_months ?? defaults.warranty,
    input.exclusions ?? defaults.exclusions, input.terms ?? defaults.terms, input.special_conditions ?? null, JSON.stringify(snapshot), input.change_note ?? null,
  ];
  let version;
  if (versionId) {
    version = await one(ctx.db, `UPDATE quotation_versions SET specs=$2, lift_count=$3, subtotal=$4, discount_type=$5, discount_value=$6, discount_amount=$7,
        discount_pct=$8, taxable_amount=$9, tax_rate=$10, tax_amount=$11, total=$12, advance_amount=$13, payment_schedule=$14, delivery_weeks=$15,
        installation_weeks=$16, warranty_months=$17, exclusions=$18, terms=$19, special_conditions=$20, pricing_snapshot=$21, change_note=$22
      WHERE id = $1 RETURNING *`, [versionId, ...values]);
    await ctx.db.query('DELETE FROM quotation_items WHERE version_id = $1', [versionId]);
  } else {
    version = await one(ctx.db, `INSERT INTO quotation_versions (org_id, quotation_id, version_no, specs, lift_count, subtotal, discount_type, discount_value,
        discount_amount, discount_pct, taxable_amount, tax_rate, tax_amount, total, advance_amount, payment_schedule, delivery_weeks, installation_weeks,
        warranty_months, exclusions, terms, special_conditions, pricing_snapshot, change_note, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25) RETURNING *`,
      [ctx.actor.orgId, quotation.id, versionNo, ...values.slice(0, 20), values[20], ctx.actor.userId]);
  }
  for (const [i, l] of pricing.lines.entries()) {
    await ctx.db.query(`INSERT INTO quotation_items (org_id, version_id, category, description, quantity, unit_price, amount, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [ctx.actor.orgId, version.id, l.category, l.description, l.quantity, l.unit_price, l.amount, i]);
  }
  return { version, pricing };
}

export async function createQuotation(ctx: Ctx, input: z.infer<typeof createSchema>) {
  requirePerm(ctx, 'quotations.create');
  await assertEntityAccess(ctx, 'opportunity', input.opportunity_id);
  const opp = await one(ctx.db, 'SELECT * FROM opportunities WHERE id = $1', [input.opportunity_id]);
  if (opp.closed_at) throw conflict('Cannot quote on a closed opportunity');
  if (input.product_id) await getOr404(ctx, 'products', input.product_id, 'Product');
  const number = await nextNumber(ctx, 'quotation', 'QUO');
  const q = await one(ctx.db, `INSERT INTO quotations (org_id, number, opportunity_id, customer_id, product_id, title, owner_id, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$7) RETURNING *`,
    [ctx.actor.orgId, number, opp.id, opp.customer_id, input.product_id ?? null, input.title, ctx.actor.userId]);
  const { version } = await writeVersion(ctx, q, null, 1, input);
  await ctx.db.query('UPDATE quotations SET current_version_id = $2 WHERE id = $1', [q.id, version.id]);
  await audit(ctx, 'quotation.created', 'quotation', q.id, null, { number, total: version.total, opportunity_id: opp.id });
  await logActivity(ctx, 'quotation', q.id, 'system', `Quotation ${number} created (v1)`);
  await logActivity(ctx, 'opportunity', opp.id, 'system', `Quotation ${number} drafted`, { metadata: { quotation_id: q.id } });
  const early = ['qualification', 'technical_evaluation', 'site_survey'];
  if (early.includes(opp.stage_key)) await changeOpportunityStage(ctx, opp.id, 'quotation_preparation', { system: true });
  await emit(ctx, 'quotation.created', 'quotation', q.id, { total: version.total });
  return getQuotation(ctx, q.id);
}

export async function getQuotation(ctx: Ctx, id: string) {
  const q = await maybeOne(ctx.db, `SELECT q.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email, c.address AS customer_address,
      c.city AS customer_city, o.number AS opportunity_number, o.name AS opportunity_name, o.site_address, o.city AS site_city, o.state AS site_state,
      p.name AS product_name, u.name AS owner_name
    FROM quotations q JOIN customers c ON c.id = q.customer_id JOIN opportunities o ON o.id = q.opportunity_id
    LEFT JOIN products p ON p.id = q.product_id LEFT JOIN users u ON u.id = q.owner_id WHERE q.id = $1`, [id]);
  if (!q) throw notFound('Quotation');
  const versions = await rows(ctx.db, `SELECT v.*, u.name AS created_by_name FROM quotation_versions v LEFT JOIN users u ON u.id = v.created_by
    WHERE v.quotation_id = $1 ORDER BY v.version_no DESC`, [id]);
  const items = await rows(ctx.db, 'SELECT * FROM quotation_items WHERE version_id = ANY($1) ORDER BY sort', [versions.map((v) => v.id)]);
  const approvals = await rows(ctx.db, `SELECT a.id, a.number, a.type, a.status, a.title, a.required_permission, a.decision_comment, a.created_at, a.decided_at,
      ru.name AS requested_by_name, du.name AS decided_by_name, a.entity_id AS version_id
    FROM approvals a JOIN users ru ON ru.id = a.requested_by LEFT JOIN users du ON du.id = a.decided_by
    WHERE a.entity_type = 'quotation_version' AND a.entity_id = ANY($1) ORDER BY a.created_at DESC`, [versions.map((v) => v.id)]);
  const project = await maybeOne(ctx.db, `SELECT id, number, status FROM projects WHERE quotation_id = $1 AND status <> 'cancelled'`, [id]);
  const specFields = await rows(ctx.db, 'SELECT key, label, field_type, options, unit, required, section FROM lift_specifications WHERE active ORDER BY sort');
  return {
    ...q,
    versions: versions.map((v) => ({ ...v, items: items.filter((i) => i.version_id === v.id) })),
    approvals,
    project,
    spec_fields: specFields,
    expired: q.status === 'issued' && q.valid_until && q.valid_until < today(),
  };
}

async function currentVersion(ctx: Ctx, q: any) {
  return one(ctx.db, 'SELECT * FROM quotation_versions WHERE id = $1 FOR UPDATE', [q.current_version_id]);
}

async function validateForSubmission(ctx: Ctx, version: any) {
  const problems: string[] = [];
  const fields = await rows(ctx.db, 'SELECT key, label FROM lift_specifications WHERE active AND required');
  for (const f of fields) {
    const v = version.specs?.[f.key];
    if (v === undefined || v === null || v === '') problems.push(`Specification "${f.label}" is required`);
  }
  const items = await one(ctx.db, 'SELECT count(*)::int AS n FROM quotation_items WHERE version_id = $1', [version.id]);
  if (items.n === 0) problems.push('At least one commercial line item is required');
  if (Number(version.total) <= 0) problems.push('Quotation total must be greater than zero');
  if (problems.length) throw ruleViolation('Quotation is incomplete', { problems });
}

/** Submits the current draft for pricing approval (manager, or owner beyond the configured discount limit). */
export async function submitQuotation(ctx: Ctx, id: string, reason?: string | null) {
  requirePerm(ctx, 'quotations.submit');
  const q = await lockOr404<any>(ctx, 'quotations', id, 'Quotation');
  await assertEntityAccess(ctx, 'opportunity', q.opportunity_id);
  if (q.status !== 'draft') throw conflict(`Quotation is ${q.status}; only drafts can be submitted`);
  const v = await currentVersion(ctx, q);
  if (v.status !== 'draft') throw conflict('Current version is not a draft');
  await validateForSubmission(ctx, v);
  const managerLimit = await getSetting<number>(ctx.db, ctx.actor.orgId, 'quotation.manager_discount_limit_pct');
  const requireManager = await getSetting<boolean>(ctx.db, ctx.actor.orgId, 'quotation.require_manager_approval');
  let priceException = false;
  if (q.product_id) {
    const product = await one(ctx.db, 'SELECT floor_price FROM products WHERE id = $1', [q.product_id]);
    const equip = await rows(ctx.db, `SELECT amount FROM quotation_items WHERE version_id = $1 AND category = 'equipment'`, [v.id]);
    const equipAmount = equip.reduce((a, e) => a + Number(e.amount), 0);
    const netPerLift = (equipAmount * (1 - Number(v.discount_pct) / 100)) / v.lift_count;
    if (product.floor_price && netPerLift < Number(product.floor_price)) priceException = true;
  }
  const level = quotationApprovalLevel(Number(v.discount_pct), managerLimit, requireManager, priceException);
  if (level === 'none') {
    await ctx.db.query(`UPDATE quotation_versions SET status = 'approved', approval_required = 'none' WHERE id = $1`, [v.id]);
    await ctx.db.query(`UPDATE quotations SET status = 'approved' WHERE id = $1`, [id]);
    await audit(ctx, 'quotation.auto_approved', 'quotation', id, { status: 'draft' }, { status: 'approved', reason: 'No approval required by configuration' });
  } else {
    await ctx.db.query(`UPDATE quotation_versions SET status = 'pending_approval', approval_required = $2 WHERE id = $1`, [v.id, level]);
    await ctx.db.query(`UPDATE quotations SET status = 'pending_approval' WHERE id = $1`, [id]);
    const type = priceException ? 'price_exception' : level === 'owner' ? 'quotation_discount' : 'quotation_approval';
    await requestApproval(ctx, {
      type,
      entityType: 'quotation_version',
      entityId: v.id,
      title: `${q.number} v${v.version_no} — ₹${Number(v.total).toLocaleString('en-IN')}${Number(v.discount_pct) > 0 ? ` (${v.discount_pct}% discount)` : ''}`,
      requiredPermission: level === 'owner' ? 'quotations.approve_exception' : 'quotations.approve',
      requestedChange: { quotation_id: id, version_id: v.id, total: v.total, discount_pct: v.discount_pct, price_exception: priceException },
      reason: reason ?? null,
      thresholdInfo: { manager_discount_limit_pct: managerLimit, discount_pct: v.discount_pct, level },
    });
  }
  await logActivity(ctx, 'quotation', id, 'stage_change', `v${v.version_no} submitted (${level === 'none' ? 'auto-approved' : `${level} approval required`})`);
  await emit(ctx, 'quotation.submitted', 'quotation', id, { number: q.number, total: v.total, discount_pct: v.discount_pct, approval_level: level });
  return getQuotation(ctx, id);
}

registerApprovalHandler('quotation_approval', { onApprove: onQuotationApproved, onReject: onQuotationRejected });
registerApprovalHandler('quotation_discount', { onApprove: onQuotationApproved, onReject: onQuotationRejected });
registerApprovalHandler('price_exception', { onApprove: onQuotationApproved, onReject: onQuotationRejected });

async function onQuotationApproved(ctx: Ctx, a: { entity_id: string; id: string }) {
  const v = await one(ctx.db, `UPDATE quotation_versions SET status = 'approved' WHERE id = $1 AND status = 'pending_approval' RETURNING *`, [a.entity_id]);
  await ctx.db.query(`UPDATE quotations SET status = 'approved' WHERE id = $1`, [v.quotation_id]);
  await audit(ctx, 'quotation.approved', 'quotation', v.quotation_id, { status: 'pending_approval' }, { status: 'approved', version: v.version_no }, { approvalId: a.id });
  const q = await one(ctx.db, 'SELECT owner_id, number FROM quotations WHERE id = $1', [v.quotation_id]);
  await notify(ctx, [q.owner_id], 'quotation.approved', `Quotation ${q.number} approved — ready to issue`, { entityType: 'quotation', entityId: v.quotation_id });
}

async function onQuotationRejected(ctx: Ctx, a: { entity_id: string; id: string; decision_comment: string | null }) {
  const v = await maybeOne(ctx.db, `UPDATE quotation_versions SET status = 'rejected' WHERE id = $1 AND status = 'pending_approval' RETURNING *`, [a.entity_id]);
  if (!v) return;
  await ctx.db.query(`UPDATE quotations SET status = 'draft' WHERE id = $1`, [v.quotation_id]);
  await audit(ctx, 'quotation.approval_rejected', 'quotation', v.quotation_id, { status: 'pending_approval' }, { status: 'draft', comment: a.decision_comment }, { approvalId: a.id });
}

async function buildPdf(ctx: Ctx, quotationId: string, versionId: string) {
  const q = await getQuotation(ctx, quotationId);
  const v = q.versions.find((x: any) => x.id === versionId);
  if (!v) throw notFound('Version');
  const org = await one(ctx.db, 'SELECT name, is_demo FROM organizations WHERE id = $1', [ctx.actor.orgId]);
  const specLabel = new Map(q.spec_fields.map((f: any) => [f.key, f]));
  return quotationPdf({
    orgName: org.name, isDemo: org.is_demo, number: q.number, version_no: v.version_no, status: v.status, title: q.title,
    date: (q.issued_at ? new Date(q.issued_at) : new Date(v.created_at)).toISOString().slice(0, 10), valid_until: q.valid_until,
    customer: { name: q.customer_name, address: q.customer_address, city: q.customer_city, phone: q.customer_phone, email: q.customer_email },
    site: [q.site_address, q.site_city, q.site_state].filter(Boolean).join(', '),
    specs: Object.entries(v.specs ?? {}).filter(([, val]) => val !== '' && val !== null).map(([k, val]) => {
      const f: any = specLabel.get(k);
      return { label: f?.label ?? k, value: `${String(val).replace(/_/g, ' ')}${f?.unit ? ` ${f.unit}` : ''}` };
    }).concat([{ label: 'Number of lifts', value: String(v.lift_count) }]),
    lines: v.items, subtotal: v.subtotal, discount_amount: v.discount_amount, tax_breakdown: v.pricing_snapshot?.tax_breakdown ?? [],
    total: v.total, schedule: v.payment_schedule, delivery_weeks: v.delivery_weeks, installation_weeks: v.installation_weeks,
    warranty_months: v.warranty_months, exclusions: v.exclusions, terms: v.terms, special_conditions: v.special_conditions,
  });
}

/** Issues an approved quotation: sets validity, stores the PDF as a customer-visible document. */
export async function issueQuotation(ctx: Ctx, id: string) {
  requirePerm(ctx, 'quotations.issue');
  const q = await lockOr404<any>(ctx, 'quotations', id, 'Quotation');
  if (q.status !== 'approved') throw ruleViolation('A quotation cannot be issued without the required pricing approval', { status: q.status });
  const v = await currentVersion(ctx, q);
  if (v.status !== 'approved') throw ruleViolation('Current version is not approved');
  const validity = await getSetting<number>(ctx.db, ctx.actor.orgId, 'quotation.validity_days');
  const validUntil = addDays(today(), validity);
  await ctx.db.query(`UPDATE quotation_versions SET status = 'issued' WHERE id = $1`, [v.id]);
  await ctx.db.query(`UPDATE quotations SET status = 'issued', issued_at = now(), valid_until = $2 WHERE id = $1`, [id, validUntil]);
  const pdf = await buildPdf(ctx, id, v.id);
  const file = await saveFile(ctx, pdf, `${q.number}-v${v.version_no}.pdf`, 'application/pdf');
  await createDocument(ctx, {
    title: `Quotation ${q.number} v${v.version_no}`, category: 'quotation', fileId: file.id, entityType: 'quotation', entityId: id,
    customerId: q.customer_id, accessPolicy: 'customer', status: 'approved',
  });
  await audit(ctx, 'quotation.issued', 'quotation', id, { status: 'approved' }, { status: 'issued', valid_until: validUntil, version: v.version_no });
  await logActivity(ctx, 'quotation', id, 'stage_change', `Issued to customer (valid until ${validUntil})`);
  const opp = await one(ctx.db, 'SELECT stage_key FROM opportunities WHERE id = $1', [q.opportunity_id]);
  if (['qualification', 'technical_evaluation', 'site_survey', 'quotation_preparation'].includes(opp.stage_key)) {
    await changeOpportunityStage(ctx, q.opportunity_id, 'quotation_submitted', { system: true });
  }
  const customerUsers = await rows(ctx.db, 'SELECT id FROM users WHERE customer_id = $1 AND status = $2', [q.customer_id, 'active']);
  await notify(ctx, customerUsers.map((u) => u.id), 'quotation.issued', `Quotation ${q.number} is ready for your review`, { entityType: 'quotation', entityId: id });
  await emit(ctx, 'quotation.issued', 'quotation', id, { number: q.number, total: v.total, valid_until: validUntil });
  return getQuotation(ctx, id);
}

/** Records the customer's decision. Acceptance freezes the version and raises an order-conversion request. */
export async function recordQuotationDecision(
  ctx: Ctx,
  id: string,
  input: { decision: 'accepted' | 'rejected'; accepted_by_name?: string | null; reason?: string | null },
  via: 'staff' | 'portal',
) {
  if (via === 'staff') requirePerm(ctx, 'quotations.record_decision');
  if (via === 'portal') {
    // Ownership is proven under the customer's own RLS scope; the follow-on sales updates
    // (opportunity stage, timeline, order-conversion notices) then run with internal visibility.
    if (!ctx.actor.customerId) throw forbidden();
    const own = await maybeOne<any>(ctx.db, 'SELECT customer_id FROM quotations WHERE id = $1', [id]);
    if (!own || own.customer_id !== ctx.actor.customerId) throw notFound('Quotation');
    return elevated(ctx, (e) => applyQuotationDecision(e, id, input, via));
  }
  return applyQuotationDecision(ctx, id, input, via);
}

async function applyQuotationDecision(
  ctx: Ctx,
  id: string,
  input: { decision: 'accepted' | 'rejected'; accepted_by_name?: string | null; reason?: string | null },
  via: 'staff' | 'portal',
) {
  const q = await lockOr404<any>(ctx, 'quotations', id, 'Quotation');
  if (q.status !== 'issued') throw conflict(`Only issued quotations can be ${input.decision} (current: ${q.status})`);
  if (q.valid_until && q.valid_until < today()) throw ruleViolation('This quotation has expired; a revised quotation must be issued');
  const v = await currentVersion(ctx, q);
  if (input.decision === 'accepted') {
    if (!input.accepted_by_name) throw badRequest('Name of the accepting person is required');
    await ctx.db.query(`UPDATE quotation_versions SET status = 'accepted' WHERE id = $1`, [v.id]);
    await ctx.db.query(`UPDATE quotations SET status = 'accepted', accepted_at = now(), accepted_by_name = $2, accepted_version_id = $3, acceptance_meta = $4 WHERE id = $1`,
      [id, input.accepted_by_name, v.id, JSON.stringify({ via, user_id: ctx.actor.userId, ip: ctx.actor.ip ?? null, at: new Date().toISOString(), total: v.total })]);
    await audit(ctx, 'quotation.accepted', 'quotation', id, { status: 'issued' }, { status: 'accepted', by: input.accepted_by_name, via, version: v.version_no, total: v.total });
    await logActivity(ctx, 'quotation', id, 'approval', `Accepted by ${input.accepted_by_name} (${via})`);
    await ctx.db.query(`UPDATE opportunities SET stage_key = 'order_confirmation', probability = 90, expected_value = $2 WHERE id = $1 AND closed_at IS NULL`, [q.opportunity_id, v.total]);
    await logActivity(ctx, 'opportunity', q.opportunity_id, 'stage_change', `Customer accepted ${q.number} — order confirmation`);
    // Order-conversion request to those who can create projects.
    await notify(ctx, await usersWithPermission(ctx, 'projects.create'), 'quotation.accepted', `Order confirmation: ${q.number} accepted — create project`, { entityType: 'quotation', entityId: id });
    await emit(ctx, 'quotation.accepted', 'quotation', id, { number: q.number, total: v.total, opportunity_id: q.opportunity_id });
  } else {
    if (!input.reason) throw badRequest('A rejection reason is required');
    await ctx.db.query(`UPDATE quotation_versions SET status = 'declined' WHERE id = $1`, [v.id]);
    await ctx.db.query(`UPDATE quotations SET status = 'rejected', rejected_at = now(), rejection_reason = $2 WHERE id = $1`, [id, input.reason]);
    await audit(ctx, 'quotation.rejected', 'quotation', id, { status: 'issued' }, { status: 'rejected', reason: input.reason, via });
    await logActivity(ctx, 'quotation', id, 'stage_change', `Rejected by customer: ${input.reason}`);
    await ctx.db.query(`UPDATE opportunities SET stage_key = 'negotiation' WHERE id = $1 AND closed_at IS NULL`, [q.opportunity_id]);
    await notify(ctx, [q.owner_id], 'quotation.rejected', `Quotation ${q.number} rejected: ${input.reason}`, { entityType: 'quotation', entityId: id });
    await emit(ctx, 'quotation.rejected', 'quotation', id, { reason: input.reason });
  }
  return via === 'staff' ? getQuotation(ctx, id) : { ok: true };
}

export function registerQuotationRoutes(r: Router) {
  r.get('/api/quotations', { perm: 'quotations.view', internal: true }, async (ctx, req) => {
    const scope = hasPerm(ctx, 'opportunities.view_all') ? { sql: 'true', params: [] } : { sql: '(q.owner_id = $1 OR o.owner_id = $1)', params: [ctx.actor.userId] };
    return runList(ctx, {
      from: `quotations q JOIN customers c ON c.id = q.customer_id JOIN opportunities o ON o.id = q.opportunity_id
             LEFT JOIN quotation_versions v ON v.id = q.current_version_id LEFT JOIN users u ON u.id = q.owner_id`,
      select: `q.*, c.name AS customer_name, o.number AS opportunity_number, v.version_no, v.total, v.discount_pct, v.status AS version_status,
               u.name AS owner_name, (q.status = 'issued' AND q.valid_until < current_date) AS expired`,
      search: ['q.number', 'q.title', 'c.name', 'o.number'],
      filters: { status: 'q.status', customer_id: 'q.customer_id', opportunity_id: 'q.opportunity_id', owner_id: 'q.owner_id' },
      sorts: { created_at: 'q.created_at', total: 'v.total', valid_until: 'q.valid_until', number: 'q.number' },
      ranges: { created: 'q.created_at' },
      defaultSort: 'q.created_at',
      where: [scope],
    }, req.query as any);
  });

  r.post('/api/quotations', { perm: 'quotations.create', internal: true }, async (ctx, req) => createQuotation(ctx, parse(createSchema, req.body)));

  r.get('/api/quotations/:id', { perm: 'quotations.view', internal: true }, async (ctx, req) => {
    const q = await getQuotation(ctx, (req.params as any).id);
    await assertEntityAccess(ctx, 'opportunity', q.opportunity_id);
    return q;
  });

  r.put('/api/quotations/:id/draft', { perm: 'quotations.create', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(versionSchema.extend({ title: z.string().min(2).max(200).optional() }), req.body);
    const q = await lockOr404<any>(ctx, 'quotations', id, 'Quotation');
    await assertEntityAccess(ctx, 'opportunity', q.opportunity_id);
    if (q.status !== 'draft') throw conflict('Only draft quotations can be edited — create a revision');
    const v = await currentVersion(ctx, q);
    if (v.status !== 'draft') throw conflict('Current version is locked — create a revision');
    if (body.title) await ctx.db.query('UPDATE quotations SET title = $2 WHERE id = $1', [id, body.title]);
    const before = { total: v.total, discount_pct: v.discount_pct };
    const { version } = await writeVersion(ctx, q, v.id, v.version_no, body);
    await audit(ctx, 'quotation.draft_updated', 'quotation', id, before, { total: version.total, discount_pct: version.discount_pct, version: v.version_no });
    return getQuotation(ctx, id);
  });

  r.post('/api/quotations/:id/revise', { perm: 'quotations.create', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { change_note } = parse(z.object({ change_note: z.string().min(3).max(1000) }), req.body);
    const q = await lockOr404<any>(ctx, 'quotations', id, 'Quotation');
    await assertEntityAccess(ctx, 'opportunity', q.opportunity_id);
    if (['accepted', 'converted', 'cancelled'].includes(q.status)) throw conflict(`A ${q.status} quotation cannot be revised`);
    if (q.status === 'pending_approval') throw conflict('Withdraw or wait for the pending approval before revising');
    const v = await currentVersion(ctx, q);
    if (v.status === 'draft') throw conflict('The current version is still a draft — edit it instead');
    const items = await rows(ctx.db, 'SELECT category, description, quantity, unit_price FROM quotation_items WHERE version_id = $1 ORDER BY sort', [v.id]);
    if (['issued', 'approved', 'rejected', 'declined'].includes(v.status)) await ctx.db.query(`UPDATE quotation_versions SET status = 'superseded' WHERE id = $1`, [v.id]);
    const { version } = await writeVersion(ctx, q, null, v.version_no + 1, {
      specs: v.specs, lift_count: v.lift_count, lines: items, discount_type: v.discount_type, discount_value: Number(v.discount_value),
      payment_schedule: v.payment_schedule, delivery_weeks: v.delivery_weeks, installation_weeks: v.installation_weeks, warranty_months: v.warranty_months,
      exclusions: v.exclusions, terms: v.terms, special_conditions: v.special_conditions, change_note,
    });
    await ctx.db.query(`UPDATE quotations SET status = 'draft', current_version_id = $2, valid_until = NULL, issued_at = NULL WHERE id = $1`, [id, version.id]);
    await audit(ctx, 'quotation.revised', 'quotation', id, { version: v.version_no }, { version: version.version_no, change_note });
    await logActivity(ctx, 'quotation', id, 'system', `Revision v${version.version_no} created`, { body: change_note });
    return getQuotation(ctx, id);
  });

  r.post('/api/quotations/:id/submit', { perm: 'quotations.submit', internal: true }, async (ctx, req) => {
    const body = parse(z.object({ reason: z.string().max(1000).optional().nullable() }), req.body);
    return submitQuotation(ctx, (req.params as any).id, body.reason);
  });

  r.post('/api/quotations/:id/issue', { perm: 'quotations.issue', internal: true }, async (ctx, req) => issueQuotation(ctx, (req.params as any).id));

  r.post('/api/quotations/:id/decision', { perm: 'quotations.record_decision', internal: true }, async (ctx, req) => {
    const body = parse(z.object({ decision: z.enum(['accepted', 'rejected']), accepted_by_name: z.string().max(200).optional().nullable(), reason: z.string().max(2000).optional().nullable() }), req.body);
    return recordQuotationDecision(ctx, (req.params as any).id, body, 'staff');
  });

  r.post('/api/quotations/:id/cancel', { perm: 'quotations.create', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { reason } = parse(z.object({ reason: z.string().min(3).max(1000) }), req.body);
    const q = await lockOr404<any>(ctx, 'quotations', id, 'Quotation');
    if (['accepted', 'converted', 'cancelled'].includes(q.status)) throw conflict(`A ${q.status} quotation cannot be cancelled`);
    await ctx.db.query(`UPDATE quotations SET status = 'cancelled' WHERE id = $1`, [id]);
    const { cancelOpenApprovals } = await import('./approvals.js');
    await cancelOpenApprovals(ctx, 'quotation_version', q.current_version_id, `Quotation cancelled: ${reason}`);
    await ctx.db.query(`UPDATE quotation_versions SET status = 'superseded' WHERE id = $1 AND status IN ('pending_approval','approved','issued')`, [q.current_version_id]);
    await audit(ctx, 'quotation.cancelled', 'quotation', id, { status: q.status }, { status: 'cancelled' }, { reason });
  });

  r.get('/api/quotations/:id/pdf', { perm: 'quotations.view', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const q = await getOr404<any>(ctx, 'quotations', id, 'Quotation');
    await assertEntityAccess(ctx, 'opportunity', q.opportunity_id);
    const versionId = (req.query as any).version_id ?? q.current_version_id;
    const pdf = await buildPdf(ctx, id, versionId);
    return new RawResponse(pdf, 'application/pdf', `${q.number}.pdf`, true);
  });

  r.get('/api/quotations/:id/compare', { perm: 'quotations.view', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { a, b } = parse(z.object({ a: z.coerce.number().int(), b: z.coerce.number().int() }), req.query);
    const q = await getQuotation(ctx, id);
    const va = q.versions.find((v: any) => v.version_no === a);
    const vb = q.versions.find((v: any) => v.version_no === b);
    if (!va || !vb) throw notFound('Version');
    const fields = ['subtotal', 'discount_amount', 'discount_pct', 'tax_amount', 'total', 'advance_amount', 'lift_count', 'delivery_weeks', 'installation_weeks', 'warranty_months'];
    const commercial = fields.map((f) => ({ field: f, a: va[f], b: vb[f], changed: String(va[f]) !== String(vb[f]) }));
    const specKeys = [...new Set([...Object.keys(va.specs ?? {}), ...Object.keys(vb.specs ?? {})])];
    const specs = specKeys.map((k) => ({ field: k, a: va.specs?.[k] ?? null, b: vb.specs?.[k] ?? null, changed: String(va.specs?.[k] ?? '') !== String(vb.specs?.[k] ?? '') }));
    const lineKey = (l: any) => `${l.category}|${l.description}`;
    const la = new Map<string, any>(va.items.map((l: any) => [lineKey(l), l]));
    const lb = new Map<string, any>(vb.items.map((l: any) => [lineKey(l), l]));
    const lines = [...new Set([...la.keys(), ...lb.keys()])].map((k) => {
      const x: any = la.get(k);
      const y: any = lb.get(k);
      return { line: k.replace('|', ': '), a: x ? round2(Number(x.amount)) : null, b: y ? round2(Number(y.amount)) : null, changed: !x || !y || Number(x.amount) !== Number(y.amount) };
    });
    return { a: { version_no: a, status: va.status }, b: { version_no: b, status: vb.status }, commercial, specs, lines };
  });

  // Catalog used by the quotation editor
  r.get('/api/quotation-meta', { perm: 'quotations.view', internal: true }, async (ctx) => ({
    products: await rows(ctx.db, 'SELECT * FROM products WHERE active ORDER BY category, name'),
    spec_fields: await rows(ctx.db, 'SELECT * FROM lift_specifications WHERE active ORDER BY sort'),
    payment_template: await defaultSchedule(ctx),
    tax_rates: await getSetting(ctx.db, ctx.actor.orgId, 'tax.category_rates'),
    manager_discount_limit_pct: await getSetting(ctx.db, ctx.actor.orgId, 'quotation.manager_discount_limit_pct'),
    terms: await rows(ctx.db, 'SELECT id, name, body, is_default FROM quotation_terms ORDER BY is_default DESC, name'),
  }));
}
