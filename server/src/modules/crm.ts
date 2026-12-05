import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import { assertEntityAccess, isKnownEntity, leadScope } from '../lib/access.js';
import { audit, changes, emit, getOr404, lockOr404, logActivity, nextNumber, notify } from '../lib/core.js';
import { hasPerm, requirePerm, type Ctx } from '../lib/ctx.js';
import { badRequest, conflict, forbidden, notFound, ruleViolation } from '../lib/errors.js';
import { isValidMobile, missingConversionFields, normalizePhone, parseCsv, scoreDuplicate, toCsv } from '../lib/lead-logic.js';
import { getSetting } from '../lib/settings.js';
import { parse, RawResponse, runList, type Router } from '../http/router.js';

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------
export const customerSchema = z.object({
  name: z.string().trim().min(2).max(200),
  category: z.string().trim().max(60).default('individual'),
  phone: z.string().trim().max(30).optional().nullable(),
  whatsapp: z.string().trim().max(30).optional().nullable(),
  email: z.string().trim().email().max(200).optional().nullable().or(z.literal('')),
  address: z.string().trim().max(500).optional().nullable(),
  city: z.string().trim().max(100).optional().nullable(),
  state: z.string().trim().max(100).optional().nullable(),
  pin_code: z.string().trim().max(12).optional().nullable(),
  gstin: z.string().trim().max(20).optional().nullable(),
});

export async function createCustomer(ctx: Ctx, input: z.infer<typeof customerSchema>) {
  const number = await nextNumber(ctx, 'customer', 'CUST');
  const c = await one(
    ctx.db,
    `INSERT INTO customers (org_id, number, name, category, phone, phone_normalized, whatsapp, email, address, city, state, pin_code, gstin, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [ctx.actor.orgId, number, input.name, input.category, input.phone ?? null, normalizePhone(input.phone) || null, input.whatsapp ?? null,
      input.email || null, input.address ?? null, input.city ?? null, input.state ?? null, input.pin_code ?? null, input.gstin ?? null, ctx.actor.userId],
  );
  await audit(ctx, 'customer.created', 'customer', c.id, null, c);
  return c;
}

// ---------------------------------------------------------------------------
// Leads
// ---------------------------------------------------------------------------
export const leadSchema = z.object({
  customer_name: z.string().trim().min(2).max(200),
  mobile: z.string().trim().min(6).max(30).refine(isValidMobile, 'Invalid mobile number'),
  whatsapp: z.string().trim().max(30).optional().nullable(),
  email: z.string().trim().email().max(200).optional().nullable().or(z.literal('')),
  customer_category: z.string().trim().max(60).optional().nullable(),
  source_id: z.string().uuid().optional().nullable(),
  property_type: z.string().trim().max(60).optional().nullable(),
  site_address: z.string().trim().max(500).optional().nullable(),
  city: z.string().trim().max(100).optional().nullable(),
  state: z.string().trim().max(100).optional().nullable(),
  pin_code: z.string().trim().max(12).optional().nullable(),
  latitude: z.coerce.number().min(-90).max(90).optional().nullable(),
  longitude: z.coerce.number().min(-180).max(180).optional().nullable(),
  building_name: z.string().trim().max(200).optional().nullable(),
  builder_name: z.string().trim().max(200).optional().nullable(),
  floors: z.coerce.number().int().min(1).max(200).optional().nullable(),
  lift_application: z.string().trim().max(60).optional().nullable(),
  lift_type: z.string().trim().max(60).optional().nullable(),
  estimated_budget: z.coerce.number().min(0).optional().nullable(),
  requirements: z.string().trim().max(4000).optional().nullable(),
  expected_timeline: z.string().trim().max(100).optional().nullable(),
  owner_id: z.string().uuid().optional().nullable(),
  next_follow_up_at: z.string().datetime({ offset: true }).optional().nullable().or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).default('medium'),
});

const LEAD_FIELDS = Object.keys(leadSchema.shape) as (keyof z.infer<typeof leadSchema>)[];

async function detectDuplicates(ctx: Ctx, lead: any): Promise<number> {
  const radius = await getSetting<number>(ctx.db, ctx.actor.orgId, 'lead.duplicate_gps_radius_m');
  const minScore = await getSetting<number>(ctx.db, ctx.actor.orgId, 'lead.duplicate_min_score');
  // Candidate pre-filter uses indexed columns; scoring happens in scoreDuplicate().
  const latDelta = radius / 111000;
  const candidates = await rows(
    ctx.db,
    `SELECT id, mobile, email, site_address, building_name, city, latitude, longitude FROM leads
     WHERE id <> $1 AND archived_at IS NULL AND (
       mobile_normalized = $2 OR (email IS NOT NULL AND lower(email) = lower($3))
       OR (building_name IS NOT NULL AND lower(building_name) = lower($4) AND lower(coalesce(city,'')) = lower(coalesce($5,'')))
       OR (lower(coalesce(city,'')) = lower(coalesce($5,'')) AND site_address IS NOT NULL AND $6::text IS NOT NULL)
       OR ($7::numeric IS NOT NULL AND latitude BETWEEN $7::numeric - $9 AND $7::numeric + $9
           AND longitude BETWEEN $8::numeric - $9 AND $8::numeric + $9)
     ) LIMIT 200`,
    [lead.id, lead.mobile_normalized, lead.email ?? null, lead.building_name ?? null, lead.city ?? null, lead.site_address ?? null,
      lead.latitude ?? null, lead.longitude ?? null, latDelta * 2],
  );
  let flagged = 0;
  for (const c of candidates) {
    const s = scoreDuplicate(lead, c, radius);
    if (s.score >= minScore) {
      await ctx.db.query(
        `INSERT INTO lead_duplicates (org_id, lead_id, candidate_lead_id, reasons, score) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (lead_id, candidate_lead_id) DO NOTHING`,
        [ctx.actor.orgId, lead.id, c.id, s.reasons, s.score],
      );
      flagged++;
    }
  }
  if (flagged) await ctx.db.query('UPDATE leads SET has_duplicates = true WHERE id = $1', [lead.id]);
  return flagged;
}

export async function createLead(ctx: Ctx, input: z.infer<typeof leadSchema>) {
  requirePerm(ctx, 'leads.create');
  let ownerId = input.owner_id ?? null;
  if (ownerId && ownerId !== ctx.actor.userId && !hasPerm(ctx, 'leads.assign')) throw forbidden('You cannot assign leads to other users');
  if (!ownerId && !hasPerm(ctx, 'leads.assign')) ownerId = ctx.actor.userId;
  if (input.source_id) await getOr404(ctx, 'lead_sources', input.source_id, 'Lead source');
  const number = await nextNumber(ctx, 'lead', 'LEAD');
  const lead = await one(
    ctx.db,
    `INSERT INTO leads (org_id, number, customer_name, mobile, mobile_normalized, whatsapp, email, customer_category, source_id, property_type,
       site_address, city, state, pin_code, latitude, longitude, building_name, builder_name, floors, lift_application, lift_type,
       estimated_budget, requirements, expected_timeline, owner_id, next_follow_up_at, priority, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28) RETURNING *`,
    [ctx.actor.orgId, number, input.customer_name, input.mobile, normalizePhone(input.mobile), input.whatsapp ?? null, input.email || null,
      input.customer_category ?? null, input.source_id ?? null, input.property_type ?? null, input.site_address ?? null, input.city ?? null,
      input.state ?? null, input.pin_code ?? null, input.latitude ?? null, input.longitude ?? null, input.building_name ?? null,
      input.builder_name ?? null, input.floors ?? null, input.lift_application ?? null, input.lift_type ?? null, input.estimated_budget ?? null,
      input.requirements ?? null, input.expected_timeline ?? null, ownerId, input.next_follow_up_at ?? null, input.priority, ctx.actor.userId],
  );
  const dupes = await detectDuplicates(ctx, lead);
  await audit(ctx, 'lead.created', 'lead', lead.id, null, lead);
  await logActivity(ctx, 'lead', lead.id, 'system', `Lead ${number} created`, { metadata: { duplicates_flagged: dupes } });
  const source = input.source_id ? await maybeOne(ctx.db, 'SELECT name FROM lead_sources WHERE id = $1', [input.source_id]) : null;
  await emit(ctx, 'lead.created', 'lead', lead.id, { source_name: source?.name ?? null, duplicates_flagged: dupes });
  if (ownerId) {
    if (ownerId !== ctx.actor.userId) {
      await notify(ctx, [ownerId], 'lead.assigned', `New lead assigned: ${number} ${lead.customer_name}`, { entityType: 'lead', entityId: lead.id });
    }
    await emit(ctx, 'lead.assigned', 'lead', lead.id, { owner_id: ownerId });
  }
  return { ...lead, duplicates_flagged: dupes };
}

async function loadLeadForWrite(ctx: Ctx, id: string) {
  const lead = await lockOr404<any>(ctx, 'leads', id, 'Lead');
  await assertEntityAccess(ctx, 'lead', id);
  return lead;
}

export async function updateLead(ctx: Ctx, id: string, input: Partial<z.infer<typeof leadSchema>>) {
  requirePerm(ctx, 'leads.edit');
  const lead = await loadLeadForWrite(ctx, id);
  if (lead.archived_at) throw conflict('Archived leads cannot be edited');
  if ('owner_id' in input && input.owner_id !== lead.owner_id) throw badRequest('Use the assign action to change the lead owner');
  const sets: string[] = [];
  const params: unknown[] = [id];
  for (const k of LEAD_FIELDS) {
    if (k === 'owner_id' || !(k in input)) continue;
    params.push((input as any)[k] === '' ? null : (input as any)[k]);
    sets.push(`${k} = $${params.length}`);
  }
  if ('mobile' in input) {
    params.push(normalizePhone(input.mobile));
    sets.push(`mobile_normalized = $${params.length}`);
  }
  if (!sets.length) return lead;
  const updated = await one(ctx.db, `UPDATE leads SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params);
  const diff = changes(lead, updated);
  await audit(ctx, 'lead.updated', 'lead', id, diff.before, diff.after);
  if (['mobile', 'email', 'site_address', 'building_name', 'latitude', 'longitude'].some((k) => k in diff.after)) await detectDuplicates(ctx, updated);
  return updated;
}

export async function changeLeadStage(ctx: Ctx, id: string, stage: string, reason?: string | null) {
  requirePerm(ctx, 'leads.edit');
  const lead = await loadLeadForWrite(ctx, id);
  if (lead.stage_key === 'converted') throw conflict('Converted leads cannot change stage');
  if (stage === 'converted') throw badRequest('Use the convert action to convert a lead');
  const st = await maybeOne(ctx.db, 'SELECT * FROM lead_stages WHERE key = $1 AND active', [stage]);
  if (!st) throw badRequest(`Unknown or inactive stage ${stage}`);
  if (stage === 'lost' && !reason) throw ruleViolation('A lost reason is required');
  const updated = await one(ctx.db, `UPDATE leads SET stage_key = $2, lost_reason = CASE WHEN $2 = 'lost' THEN $3 ELSE lost_reason END WHERE id = $1 RETURNING *`, [id, stage, reason ?? null]);
  await audit(ctx, 'lead.stage_changed', 'lead', id, { stage: lead.stage_key }, { stage, reason });
  await logActivity(ctx, 'lead', id, 'stage_change', `Stage: ${lead.stage_key} → ${stage}`, { body: reason ?? null, metadata: { from: lead.stage_key, to: stage } });
  await emit(ctx, 'lead.stage_changed', 'lead', id, { from: lead.stage_key, to: stage });
  return updated;
}

export async function assignLead(ctx: Ctx, id: string, ownerId: string, reason?: string | null) {
  requirePerm(ctx, 'leads.assign');
  const lead = await lockOr404<any>(ctx, 'leads', id, 'Lead');
  const owner = await maybeOne(ctx.db, `SELECT id, name, status, partner_id, customer_id FROM users WHERE id = $1`, [ownerId]);
  if (!owner || owner.status !== 'active' || owner.partner_id || owner.customer_id) throw badRequest('Lead owner must be an active AIEC employee');
  if (lead.owner_id === ownerId) return lead;
  const updated = await one(ctx.db, 'UPDATE leads SET owner_id = $2 WHERE id = $1 RETURNING *', [id, ownerId]);
  const action = lead.owner_id ? 'lead.transferred' : 'lead.assigned';
  await audit(ctx, action, 'lead', id, { owner_id: lead.owner_id }, { owner_id: ownerId }, { reason });
  await logActivity(ctx, 'lead', id, 'system', `${lead.owner_id ? 'Transferred' : 'Assigned'} to ${owner.name}`, { body: reason ?? null });
  await notify(ctx, [ownerId], 'lead.assigned', `Lead assigned: ${lead.number} ${lead.customer_name}`, { entityType: 'lead', entityId: id });
  await emit(ctx, 'lead.assigned', 'lead', id, { owner_id: ownerId, previous_owner_id: lead.owner_id });
  return updated;
}

/** Converts a qualified lead into a customer + opportunity (permanent links preserved). */
export async function convertLead(ctx: Ctx, id: string, input: { opportunity_name?: string; expected_value?: number; expected_close_date?: string }) {
  requirePerm(ctx, 'leads.convert');
  const lead = await loadLeadForWrite(ctx, id);
  if (lead.stage_key === 'converted' || lead.opportunity_id) throw conflict('Lead already converted');
  if (lead.stage_key === 'lost' || lead.archived_at) throw conflict('Lost or archived leads cannot be converted');
  const required = await getSetting<string[]>(ctx.db, ctx.actor.orgId, 'lead.conversion_required_fields');
  const missing = missingConversionFields(lead, required);
  if (missing.length) throw ruleViolation('Lead is missing mandatory customer/project information', { missing });
  const openDupes = await maybeOne(ctx.db, `SELECT count(*)::int AS n FROM lead_duplicates WHERE lead_id = $1 AND status = 'open'`, [id]);
  if (openDupes.n > 0) throw ruleViolation('Resolve the possible duplicate flags on this lead before converting', { open_duplicates: openDupes.n });

  let customer = await maybeOne(ctx.db, 'SELECT * FROM customers WHERE phone_normalized = $1 AND archived_at IS NULL ORDER BY created_at LIMIT 1', [lead.mobile_normalized]);
  if (!customer) {
    customer = await createCustomer(ctx, {
      name: lead.customer_name, category: lead.customer_category ?? 'individual', phone: lead.mobile, whatsapp: lead.whatsapp, email: lead.email,
      address: lead.site_address, city: lead.city, state: lead.state, pin_code: lead.pin_code, gstin: null,
    });
  }
  const number = await nextNumber(ctx, 'opportunity', 'OPP');
  const stage = await one(ctx.db, `SELECT default_probability FROM opportunity_stages WHERE key = 'qualification'`);
  const opp = await one(
    ctx.db,
    `INSERT INTO opportunities (org_id, number, name, lead_id, customer_id, owner_id, expected_value, expected_close_date, product_category,
       lift_spec, probability, site_address, city, state, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
    [ctx.actor.orgId, number, input.opportunity_name ?? `${lead.building_name ?? lead.customer_name} — ${lead.lift_type ?? 'Lift'}`, id, customer.id,
      lead.owner_id ?? ctx.actor.userId, input.expected_value ?? lead.estimated_budget ?? 0, input.expected_close_date ?? null, lead.lift_type,
      JSON.stringify({ floors: lead.floors, lift_type: lead.lift_type, lift_application: lead.lift_application, requirements: lead.requirements }),
      stage.default_probability, lead.site_address, lead.city, lead.state, ctx.actor.userId],
  );
  await ctx.db.query(`UPDATE leads SET stage_key = 'converted', customer_id = $2, opportunity_id = $3, converted_at = now() WHERE id = $1`, [id, customer.id, opp.id]);
  await ctx.db.query(`UPDATE site_surveys SET opportunity_id = $2 WHERE lead_id = $1 AND opportunity_id IS NULL`, [id, opp.id]);
  await audit(ctx, 'lead.converted', 'lead', id, { stage: lead.stage_key }, { stage: 'converted', customer_id: customer.id, opportunity_id: opp.id });
  await audit(ctx, 'opportunity.created', 'opportunity', opp.id, null, opp);
  await logActivity(ctx, 'lead', id, 'stage_change', `Converted to opportunity ${number}`, { metadata: { opportunity_id: opp.id, customer_id: customer.id } });
  await logActivity(ctx, 'opportunity', opp.id, 'system', `Opportunity created from lead ${lead.number}`, { metadata: { lead_id: id } });
  await emit(ctx, 'lead.converted', 'lead', id, { opportunity_id: opp.id, customer_id: customer.id });
  await emit(ctx, 'opportunity.created', 'opportunity', opp.id, { expected_value: opp.expected_value });
  return { lead_id: id, customer, opportunity: opp };
}

const leadListSpec = (ctx: Ctx) => ({
  from: `leads l LEFT JOIN users u ON u.id = l.owner_id LEFT JOIN lead_sources s ON s.id = l.source_id
         LEFT JOIN lead_stages st ON st.org_id = l.org_id AND st.key = l.stage_key`,
  select: `l.*, u.name AS owner_name, s.name AS source_name, st.name AS stage_name,
           (l.next_follow_up_at IS NOT NULL AND l.next_follow_up_at < now() AND st.is_closed = false) AS follow_up_overdue`,
  search: ['l.number', 'l.customer_name', 'l.mobile', 'l.mobile_normalized', 'l.email', 'l.city', 'l.building_name', 's.name'],
  filters: { stage: 'l.stage_key', priority: 'l.priority', owner_id: 'l.owner_id', source_id: 'l.source_id', city: 'l.city', state: 'l.state', has_duplicates: 'l.has_duplicates' },
  sorts: { created_at: 'l.created_at', number: 'l.number', customer_name: 'l.customer_name', next_follow_up_at: 'l.next_follow_up_at', priority: 'l.priority', estimated_budget: 'l.estimated_budget', stage: 'st.sort' },
  ranges: { created: 'l.created_at', follow_up: 'l.next_follow_up_at' },
  defaultSort: 'l.created_at',
});

export function registerCrmRoutes(app: FastifyInstance, r: Router) {
  // Customers ---------------------------------------------------------------
  r.get('/api/customers', { perm: ['customers.view'], internal: true }, async (ctx, req) =>
    runList(ctx, {
      from: 'customers c',
      select: `c.*, (SELECT count(*)::int FROM projects p WHERE p.customer_id = c.id) AS project_count,
               (SELECT count(*)::int FROM assets a WHERE a.customer_id = c.id) AS asset_count`,
      search: ['c.number', 'c.name', 'c.phone', 'c.phone_normalized', 'c.email', 'c.city'],
      filters: { category: 'c.category', city: 'c.city', state: 'c.state' },
      sorts: { created_at: 'c.created_at', name: 'c.name', number: 'c.number' },
      defaultSort: 'c.created_at',
      where: [{ sql: 'c.archived_at IS NULL', params: [] }],
    }, req.query as any));

  r.post('/api/customers', { perm: 'customers.edit', internal: true }, async (ctx, req) => createCustomer(ctx, parse(customerSchema, req.body)));

  r.get('/api/customers/:id', { perm: 'customers.view', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const c = await getOr404(ctx, 'customers', id, 'Customer');
    const [leads, opportunities, quotations, projects, payments, assets, amcs, tickets] = await Promise.all([
      rows(ctx.db, 'SELECT id, number, customer_name, stage_key, created_at FROM leads WHERE customer_id = $1 ORDER BY created_at DESC', [id]),
      rows(ctx.db, 'SELECT id, number, name, stage_key, expected_value FROM opportunities WHERE customer_id = $1 ORDER BY created_at DESC', [id]),
      rows(ctx.db, 'SELECT id, number, title, status, created_at FROM quotations WHERE customer_id = $1 ORDER BY created_at DESC', [id]),
      rows(ctx.db, 'SELECT id, number, name, status, contract_value FROM projects WHERE customer_id = $1 ORDER BY created_at DESC', [id]),
      hasPerm(ctx, 'finance.view') ? rows(ctx.db, 'SELECT id, number, amount, status, payment_date FROM payments WHERE customer_id = $1 ORDER BY payment_date DESC', [id]) : [],
      rows(ctx.db, 'SELECT id, number, lift_category, warranty_end, status FROM assets WHERE customer_id = $1', [id]),
      rows(ctx.db, 'SELECT id, number, contract_type, end_date, status FROM amc_contracts WHERE customer_id = $1', [id]),
      rows(ctx.db, 'SELECT id, number, complaint, status, severity FROM service_tickets WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 50', [id]),
    ]);
    const ltv = await one(ctx.db, `SELECT COALESCE(sum(amount - amount_refunded) FILTER (WHERE status IN ('verified','partially_refunded','refunded')),0) AS verified_collections FROM payments WHERE customer_id = $1`, [id]);
    return { ...c, leads, opportunities, quotations, projects, payments, assets, amc_contracts: amcs, tickets, lifetime_value: ltv.verified_collections };
  });

  r.patch('/api/customers/:id', { perm: 'customers.edit', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(customerSchema.partial(), req.body);
    const before = await lockOr404(ctx, 'customers', id, 'Customer');
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const [k, v] of Object.entries(body)) {
      params.push(v === '' ? null : v);
      sets.push(`${k} = $${params.length}`);
    }
    if ('phone' in body) {
      params.push(normalizePhone(body.phone));
      sets.push(`phone_normalized = $${params.length}`);
    }
    if (!sets.length) return before;
    const after = await one(ctx.db, `UPDATE customers SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params);
    const d = changes(before, after);
    await audit(ctx, 'customer.updated', 'customer', id, d.before, d.after);
    return after;
  });

  // Leads -------------------------------------------------------------------
  r.get('/api/leads', { perm: ['leads.view_all', 'leads.view_own'], internal: true }, async (ctx, req) =>
    runList(ctx, { ...leadListSpec(ctx), where: [leadScope(ctx), { sql: (req.query as any).archived === 'true' ? 'l.archived_at IS NOT NULL' : 'l.archived_at IS NULL', params: [] }] }, req.query as any));

  r.get('/api/leads/export', { perm: 'leads.export', internal: true }, async (ctx, req) => {
    const res = await runList(ctx, { ...leadListSpec(ctx), where: [leadScope(ctx)] }, { ...(req.query as any), page: 1, pageSize: 500 });
    const headers = ['number', 'customer_name', 'mobile', 'email', 'city', 'state', 'building_name', 'lift_type', 'floors', 'estimated_budget',
      'source_name', 'stage_name', 'priority', 'owner_name', 'next_follow_up_at', 'created_at'];
    await audit(ctx, 'lead.exported', 'lead', null, null, { count: res.rows.length, filters: req.query });
    return new RawResponse(toCsv(headers, res.rows), 'text/csv; charset=utf-8', `leads-${new Date().toISOString().slice(0, 10)}.csv`);
  });

  r.post('/api/leads', { perm: 'leads.create', internal: true }, async (ctx, req) => createLead(ctx, parse(leadSchema, req.body)));

  r.post('/api/leads/import', { perm: 'leads.import', internal: true }, async (ctx, req) => {
    const { csv } = parse(z.object({ csv: z.string().min(1).max(5_000_000) }), req.body);
    const table = parseCsv(csv);
    if (table.length < 2) throw badRequest('CSV must include a header row and at least one data row');
    const headers = table[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'));
    const sources = await rows(ctx.db, 'SELECT id, lower(name) AS name FROM lead_sources');
    const result = { created: 0, duplicates_flagged: 0, errors: [] as { row: number; message: string }[] };
    for (let i = 1; i < table.length; i++) {
      const raw: Record<string, string> = {};
      headers.forEach((h, j) => (raw[h] = (table[i][j] ?? '').trim()));
      if (raw.source && !raw.source_id) raw.source_id = sources.find((s) => s.name === raw.source.toLowerCase())?.id ?? '';
      const clean: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) if (v !== '' && k in leadSchema.shape) clean[k] = v;
      const parsed = leadSchema.safeParse(clean);
      if (!parsed.success) {
        result.errors.push({ row: i + 1, message: parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ') });
        continue;
      }
      await ctx.db.query('SAVEPOINT lead_row');
      try {
        const lead = await createLead(ctx, parsed.data);
        await ctx.db.query('RELEASE SAVEPOINT lead_row');
        result.created++;
        if (lead.duplicates_flagged) result.duplicates_flagged++;
      } catch (err) {
        await ctx.db.query('ROLLBACK TO SAVEPOINT lead_row');
        result.errors.push({ row: i + 1, message: (err as Error).message });
      }
    }
    await audit(ctx, 'lead.imported', 'lead', null, null, { created: result.created, errors: result.errors.length });
    return result;
  });

  r.get('/api/leads/:id', { perm: ['leads.view_all', 'leads.view_own'], internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    await assertEntityAccess(ctx, 'lead', id);
    const lead = await one(ctx.db, `SELECT l.*, u.name AS owner_name, s.name AS source_name, st.name AS stage_name, cu.name AS created_by_name
      FROM leads l LEFT JOIN users u ON u.id = l.owner_id LEFT JOIN lead_sources s ON s.id = l.source_id
      LEFT JOIN lead_stages st ON st.org_id = l.org_id AND st.key = l.stage_key LEFT JOIN users cu ON cu.id = l.created_by WHERE l.id = $1`, [id]);
    const duplicates = await rows(ctx.db, `SELECT d.*, c.number AS candidate_number, c.customer_name AS candidate_name, c.mobile AS candidate_mobile, c.stage_key AS candidate_stage
      FROM lead_duplicates d JOIN leads c ON c.id = d.candidate_lead_id WHERE d.lead_id = $1 ORDER BY d.score DESC`, [id]);
    const surveys = await rows(ctx.db, `SELECT s.*, u.name AS surveyed_by_name FROM site_surveys s LEFT JOIN users u ON u.id = s.surveyed_by WHERE s.lead_id = $1 ORDER BY survey_date DESC`, [id]);
    const required = await getSetting<string[]>(ctx.db, ctx.actor.orgId, 'lead.conversion_required_fields');
    return { ...lead, duplicates, site_surveys: surveys, conversion_missing: missingConversionFields(lead, required) };
  });

  r.patch('/api/leads/:id', { perm: 'leads.edit', internal: true }, async (ctx, req) =>
    updateLead(ctx, (req.params as any).id, parse(leadSchema.partial(), req.body)));

  r.post('/api/leads/:id/stage', { perm: 'leads.edit', internal: true }, async (ctx, req) => {
    const body = parse(z.object({ stage: z.string().max(60), reason: z.string().max(1000).optional().nullable() }), req.body);
    return changeLeadStage(ctx, (req.params as any).id, body.stage, body.reason);
  });

  r.post('/api/leads/:id/assign', { perm: 'leads.assign', internal: true }, async (ctx, req) => {
    const body = parse(z.object({ owner_id: z.string().uuid(), reason: z.string().max(1000).optional().nullable() }), req.body);
    return assignLead(ctx, (req.params as any).id, body.owner_id, body.reason);
  });

  r.post('/api/leads/bulk-assign', { perm: 'leads.assign', internal: true }, async (ctx, req) => {
    const body = parse(z.object({ ids: z.array(z.string().uuid()).min(1).max(200), owner_id: z.string().uuid() }), req.body);
    for (const id of body.ids) await assignLead(ctx, id, body.owner_id, 'Bulk assignment');
    return { updated: body.ids.length };
  });

  r.post('/api/leads/:id/archive', { perm: 'leads.archive', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { reason } = parse(z.object({ reason: z.string().min(3).max(500) }), req.body);
    const lead = await loadLeadForWrite(ctx, id);
    if (lead.archived_at) throw conflict('Already archived');
    await ctx.db.query('UPDATE leads SET archived_at = now() WHERE id = $1', [id]);
    await audit(ctx, 'lead.archived', 'lead', id, { archived_at: null }, { archived_at: new Date().toISOString() }, { reason });
  });

  r.post('/api/leads/:id/restore', { perm: 'leads.archive', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    await loadLeadForWrite(ctx, id);
    await ctx.db.query('UPDATE leads SET archived_at = NULL WHERE id = $1', [id]);
    await audit(ctx, 'lead.restored', 'lead', id, null, null);
  });

  r.post('/api/leads/:id/convert', { perm: 'leads.convert', internal: true }, async (ctx, req) => {
    const body = parse(z.object({
      opportunity_name: z.string().max(200).optional(),
      expected_value: z.coerce.number().min(0).optional(),
      expected_close_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    }), req.body);
    return convertLead(ctx, (req.params as any).id, body);
  });

  r.post('/api/lead-duplicates/:id/review', { perm: 'leads.review_duplicates', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { decision } = parse(z.object({ decision: z.enum(['dismissed', 'confirmed']) }), req.body);
    const d = await lockOr404<any>(ctx, 'lead_duplicates', id, 'Duplicate flag');
    if (d.status !== 'open') throw conflict('Already reviewed');
    await ctx.db.query('UPDATE lead_duplicates SET status = $2, reviewed_by = $3, reviewed_at = now() WHERE id = $1', [id, decision, ctx.actor.userId]);
    const open = await one(ctx.db, `SELECT count(*)::int AS n FROM lead_duplicates WHERE lead_id = $1 AND status = 'open'`, [d.lead_id]);
    if (open.n === 0 && decision === 'dismissed') await ctx.db.query('UPDATE leads SET has_duplicates = false WHERE id = $1', [d.lead_id]);
    if (decision === 'confirmed') {
      // Confirmed duplicates are archived (never auto-merged); the original record is kept.
      await ctx.db.query(`UPDATE leads SET archived_at = now(), stage_key = CASE WHEN stage_key IN ('converted') THEN stage_key ELSE 'lost' END,
        lost_reason = COALESCE(lost_reason, 'Duplicate of another lead') WHERE id = $1 AND opportunity_id IS NULL`, [d.lead_id]);
    }
    await audit(ctx, 'lead.duplicate_reviewed', 'lead', d.lead_id, { status: 'open' }, { status: decision, candidate: d.candidate_lead_id });
  });

  // Site surveys ------------------------------------------------------------
  r.post('/api/site-surveys', { perm: ['leads.edit', 'opportunities.edit'], internal: true }, async (ctx, req) => {
    const body = parse(z.object({
      lead_id: z.string().uuid().optional().nullable(),
      opportunity_id: z.string().uuid().optional().nullable(),
      survey_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      shaft_width_mm: z.coerce.number().int().positive().optional().nullable(),
      shaft_depth_mm: z.coerce.number().int().positive().optional().nullable(),
      pit_depth_mm: z.coerce.number().int().min(0).optional().nullable(),
      headroom_mm: z.coerce.number().int().min(0).optional().nullable(),
      machine_room: z.string().max(200).optional().nullable(),
      power_supply: z.string().max(200).optional().nullable(),
      floors: z.coerce.number().int().min(1).max(200).optional().nullable(),
      observations: z.string().max(4000).optional().nullable(),
      latitude: z.coerce.number().optional().nullable(),
      longitude: z.coerce.number().optional().nullable(),
    }), req.body);
    if (!body.lead_id && !body.opportunity_id) throw badRequest('lead_id or opportunity_id is required');
    if (body.lead_id) await assertEntityAccess(ctx, 'lead', body.lead_id);
    if (body.opportunity_id) await assertEntityAccess(ctx, 'opportunity', body.opportunity_id);
    const s = await one(ctx.db, `INSERT INTO site_surveys (org_id, lead_id, opportunity_id, surveyed_by, survey_date, shaft_width_mm, shaft_depth_mm, pit_depth_mm,
      headroom_mm, machine_room, power_supply, floors, observations, latitude, longitude)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [ctx.actor.orgId, body.lead_id ?? null, body.opportunity_id ?? null, ctx.actor.userId, body.survey_date, body.shaft_width_mm ?? null,
        body.shaft_depth_mm ?? null, body.pit_depth_mm ?? null, body.headroom_mm ?? null, body.machine_room ?? null, body.power_supply ?? null,
        body.floors ?? null, body.observations ?? null, body.latitude ?? null, body.longitude ?? null]);
    const entity = body.lead_id ? ['lead', body.lead_id] : ['opportunity', body.opportunity_id!];
    await logActivity(ctx, entity[0], entity[1], 'site_visit', `Site survey completed (${body.survey_date})`, { body: body.observations ?? null, metadata: { survey_id: s.id } });
    if (body.lead_id) {
      const lead = await one(ctx.db, 'SELECT stage_key FROM leads WHERE id = $1', [body.lead_id]);
      if (['new', 'contact_attempted', 'contacted', 'requirement_understanding', 'site_visit_scheduled'].includes(lead.stage_key)) {
        await changeLeadStage(ctx, body.lead_id, 'site_survey_completed', 'Site survey recorded');
      }
    }
    await audit(ctx, 'site_survey.created', 'site_survey', s.id, null, s);
    return s;
  });

  // Activity timeline, tasks, notes (all record types) -----------------------
  r.get('/api/activities', { perm: ['activities.manage', 'partner_portal.access'] }, async (ctx, req) => {
    const q = parse(z.object({ entity_type: z.string(), entity_id: z.string().uuid(), type: z.string().optional() }), req.query);
    if (isKnownEntity(q.entity_type)) await assertEntityAccess(ctx, q.entity_type, q.entity_id);
    return rows(ctx.db, `SELECT a.*, u.name AS created_by_name, au.name AS assigned_to_name FROM activities a
      LEFT JOIN users u ON u.id = a.created_by LEFT JOIN users au ON au.id = a.assigned_to
      WHERE a.entity_type = $1 AND a.entity_id = $2 AND ($3::text IS NULL OR a.type = $3) ORDER BY a.created_at DESC LIMIT 500`,
      [q.entity_type, q.entity_id, q.type ?? null]);
  });

  r.post('/api/activities', { perm: 'activities.manage' }, async (ctx, req) => {
    const body = parse(z.object({
      entity_type: z.string().max(40),
      entity_id: z.string().uuid(),
      type: z.enum(['call', 'meeting', 'site_visit', 'email', 'whatsapp', 'follow_up', 'task', 'note']),
      subject: z.string().trim().min(1).max(300),
      body: z.string().max(10000).optional().nullable(),
      due_at: z.string().optional().nullable(),
      assigned_to: z.string().uuid().optional().nullable(),
      outcome: z.string().max(200).optional().nullable(),
      next_follow_up_at: z.string().optional().nullable(),
    }), req.body);
    if (!isKnownEntity(body.entity_type)) throw badRequest('Unknown record type');
    await assertEntityAccess(ctx, body.entity_type, body.entity_id);
    const isTask = body.type === 'task' || body.type === 'follow_up';
    const partnerVisible = !!ctx.actor.partnerId;
    const a = await one(ctx.db, `INSERT INTO activities (org_id, entity_type, entity_id, type, subject, body, status, due_at, completed_at, assigned_to, created_by, metadata, partner_visible)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [ctx.actor.orgId, body.entity_type, body.entity_id, body.type, body.subject, body.body ?? null, isTask ? 'open' : 'completed',
        body.due_at ?? null, isTask ? null : new Date().toISOString(), body.assigned_to ?? (isTask ? ctx.actor.userId : null), ctx.actor.userId,
        JSON.stringify({ outcome: body.outcome ?? null }), partnerVisible]);
    if (body.entity_type === 'lead') {
      if (body.next_follow_up_at || (isTask && body.due_at)) {
        await ctx.db.query('UPDATE leads SET next_follow_up_at = $2 WHERE id = $1', [body.entity_id, body.next_follow_up_at ?? body.due_at]);
      }
      const lead = await one(ctx.db, 'SELECT stage_key FROM leads WHERE id = $1', [body.entity_id]);
      if (lead.stage_key === 'new' && ['call', 'whatsapp', 'email', 'meeting'].includes(body.type)) {
        await changeLeadStage(ctx, body.entity_id, body.outcome === 'no_answer' ? 'contact_attempted' : 'contacted', null);
      }
    }
    if (isTask && a.assigned_to && a.assigned_to !== ctx.actor.userId) {
      await notify(ctx, [a.assigned_to], 'task.assigned', `Task: ${body.subject}`, { entityType: body.entity_type, entityId: body.entity_id });
    }
    await emit(ctx, 'activity.created', body.entity_type, body.entity_id, { activity_id: a.id, type: body.type });
    return a;
  });

  r.post('/api/activities/:id/complete', { perm: 'activities.manage' }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ notes: z.string().max(4000).optional() }), req.body);
    const a = await lockOr404<any>(ctx, 'activities', id, 'Activity');
    if (a.status !== 'open') throw conflict('Activity is not open');
    if (a.assigned_to !== ctx.actor.userId && a.created_by !== ctx.actor.userId && !hasPerm(ctx, 'leads.assign', 'projects.manage')) throw forbidden();
    const updated = await one(ctx.db, `UPDATE activities SET status = 'completed', completed_at = now(), body = COALESCE(body,'') || CASE WHEN $2::text IS NULL THEN '' ELSE E'\\n' || $2 END WHERE id = $1 RETURNING *`, [id, body.notes ?? null]);
    await audit(ctx, 'activity.completed', a.entity_type, a.entity_id, { activity: id, status: 'open' }, { status: 'completed' });
    return updated;
  });

  r.get('/api/tasks', { perm: ['activities.manage'] }, async (ctx, req) => {
    const q = req.query as Record<string, string>;
    const scopeAll = q.scope === 'team' && hasPerm(ctx, 'leads.assign', 'projects.manage');
    return rows(ctx.db, `SELECT a.*, au.name AS assigned_to_name, (a.due_at IS NOT NULL AND a.due_at < now()) AS overdue,
        CASE a.entity_type WHEN 'lead' THEN (SELECT number || ' · ' || customer_name FROM leads WHERE id = a.entity_id)
          WHEN 'opportunity' THEN (SELECT number || ' · ' || name FROM opportunities WHERE id = a.entity_id)
          WHEN 'project' THEN (SELECT number || ' · ' || name FROM projects WHERE id = a.entity_id)
          WHEN 'quotation' THEN (SELECT number FROM quotations WHERE id = a.entity_id)
          WHEN 'service_ticket' THEN (SELECT number FROM service_tickets WHERE id = a.entity_id) ELSE NULL END AS entity_label
      FROM activities a LEFT JOIN users au ON au.id = a.assigned_to
      WHERE a.status = 'open' AND a.type IN ('task','follow_up') AND ($1 OR a.assigned_to = $2)
        AND ($3::text IS NULL OR ($3 = 'overdue' AND a.due_at < now()) OR ($3 = 'today' AND a.due_at::date = current_date))
      ORDER BY a.due_at NULLS LAST LIMIT 300`, [scopeAll, ctx.actor.userId, q.filter ?? null]);
  });

  r.get('/api/leads-meta', { perm: ['leads.view_all', 'leads.view_own'], internal: true }, async (ctx) => ({
    stages: await rows(ctx.db, 'SELECT key, name, sort, is_closed, is_won, active FROM lead_stages ORDER BY sort'),
    sources: await rows(ctx.db, 'SELECT id, name, active FROM lead_sources ORDER BY sort, name'),
    owners: await rows(ctx.db, `SELECT DISTINCT u.id, u.name FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN role_permissions rp ON rp.role_id = ur.role_id
      WHERE u.status = 'active' AND u.partner_id IS NULL AND u.customer_id IS NULL AND rp.permission_key IN ('leads.create') ORDER BY u.name`),
  }));

  void app;
  void notFound;
}
