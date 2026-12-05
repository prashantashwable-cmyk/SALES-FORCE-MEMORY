import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import { assertEntityAccess } from '../lib/access.js';
import { addDays, addMonths, audit, emit, getOr404, lockOr404, logActivity, nextNumber, notify, today, usersWithPermission } from '../lib/core.js';
import { elevated, hasPerm, requirePerm, type Ctx } from '../lib/ctx.js';
import { badRequest, conflict, forbidden, notFound, ruleViolation } from '../lib/errors.js';
import { inr } from '../lib/pdf.js';
import { getSetting } from '../lib/settings.js';
import { parse, runList, type Router } from '../http/router.js';
import { registerApprovalHandler, requestApproval, type Approval } from './approvals.js';

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Creates one asset per installed unit on completion, with warranty and a warranty-period maintenance contract. */
export async function createAssetsForProject(ctx: Ctx, projectId: string) {
  const p = await one(ctx.db, 'SELECT * FROM projects WHERE id = $1', [projectId]);
  const handover = await maybeOne(ctx.db, 'SELECT * FROM handover_records WHERE project_id = $1', [projectId]);
  const commissioning = await maybeOne(ctx.db, `SELECT approved_at FROM project_milestones WHERE project_id = $1 AND phase = 'commissioning' ORDER BY sequence DESC LIMIT 1`, [projectId]);
  const specs = p.technical_specs ?? {};
  const start = handover?.handover_date ?? today();
  const end = addDays(addMonths(start, p.warranty_months), -1);
  const serials: any[] = handover?.serial_numbers ?? [];
  const freq = await getSetting<number>(ctx.db, ctx.actor.orgId, 'amc.warranty_visit_frequency_months');
  const created: string[] = [];
  for (let unit = 1; unit <= p.lift_count; unit++) {
    const number = await nextNumber(ctx, 'asset', 'AST');
    const serial = serials.find((s) => Number(s.unit_index) === unit) ?? {};
    const a = await maybeOne(ctx.db, `INSERT INTO assets (org_id, number, project_id, customer_id, site_address, city, state, lift_category, system_type, capacity, stops,
        serial_numbers, installation_date, commissioning_date, warranty_start, warranty_end, service_partner_id, unit_index)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT DO NOTHING RETURNING *`,
      [ctx.actor.orgId, number, p.id, p.customer_id, p.site_address, p.city, p.state, p.lift_category, p.system_type,
        specs.capacity_kg ? `${specs.capacity_kg} kg` : null, specs.stops ? Number(specs.stops) : null, JSON.stringify(serial),
        p.actual_start ?? start, commissioning?.approved_at ? new Date(commissioning.approved_at).toISOString().slice(0, 10) : start, start, end, p.partner_id, unit]);
    if (!a) continue;
    created.push(a.id);
    await ctx.db.query(`INSERT INTO warranties (org_id, asset_id, start_date, end_date, terms) VALUES ($1,$2,$3,$4,$5)`,
      [ctx.actor.orgId, a.id, start, end, `${p.warranty_months} months standard warranty as per accepted quotation`]);
    const amcNumber = await nextNumber(ctx, 'amc', 'AMC');
    const amc = await one(ctx.db, `INSERT INTO amc_contracts (org_id, number, customer_id, asset_id, contract_type, start_date, end_date, contract_value, visit_frequency_months,
        included_services, responsible_partner_id, status, renewal_date, created_by)
      VALUES ($1,$2,$3,$4,'warranty',$5,$6,0,$7,'Preventive maintenance visits during warranty',$8,'active',$9,$10) RETURNING *`,
      [ctx.actor.orgId, amcNumber, p.customer_id, a.id, start, end, freq, p.partner_id, end, ctx.actor.userId]);
    await generatePmSchedules(ctx, amc);
    await audit(ctx, 'asset.created', 'asset', a.id, null, { number, project: p.number, unit, warranty_end: end, amc: amcNumber });
    await logActivity(ctx, 'project', p.id, 'system', `Asset ${number} registered (unit ${unit}), warranty to ${end}`, { partnerVisible: true });
  }
  if (created.length) await emit(ctx, 'asset.created', 'project', p.id, { count: created.length, project_number: p.number });
  return created;
}

/** Generates preventive-maintenance due dates for an active contract within the configured horizon. Idempotent. */
export async function generatePmSchedules(ctx: Ctx, amc: any) {
  if (amc.status !== 'active') return 0;
  const horizon = await getSetting<number>(ctx.db, ctx.actor.orgId, 'amc.pm_horizon_days');
  const until = addDays(today(), horizon) < amc.end_date ? addDays(today(), horizon) : amc.end_date;
  const start = String(amc.start_date).slice(0, 10);
  let n = 0;
  for (let i = 1; ; i++) {
    const due = addMonths(start, amc.visit_frequency_months * i);
    if (due > until || due > String(amc.end_date).slice(0, 10)) break;
    const r = await ctx.db.query(`INSERT INTO preventive_maintenance_schedules (org_id, amc_id, asset_id, due_date) VALUES ($1,$2,$3,$4) ON CONFLICT (amc_id, due_date) DO NOTHING`,
      [ctx.actor.orgId, amc.id, amc.asset_id, due]);
    n += r.rowCount ?? 0;
  }
  return n;
}

async function activateAmc(ctx: Ctx, amcId: string, approvalId?: string | null) {
  const amc = await lockOr404<any>(ctx, 'amc_contracts', amcId, 'AMC contract');
  if (!['draft', 'pending_approval'].includes(amc.status)) throw conflict(`Contract is ${amc.status}`);
  const overlap = await maybeOne(ctx.db, `SELECT number FROM amc_contracts WHERE asset_id = $1 AND id <> $2 AND status = 'active' AND contract_type <> 'warranty'
      AND daterange(start_date, end_date, '[]') && daterange($3::date, $4::date, '[]') AND id IS DISTINCT FROM $5`, [amc.asset_id, amc.id, amc.start_date, amc.end_date, amc.renewed_from]);
  if (overlap) throw ruleViolation(`Overlaps active contract ${overlap.number}`);
  await ctx.db.query(`UPDATE amc_contracts SET status = 'active', approval_id = COALESCE($2, approval_id), renewal_date = COALESCE(renewal_date, end_date) WHERE id = $1`, [amcId, approvalId ?? null]);
  if (amc.renewed_from) await ctx.db.query(`UPDATE amc_contracts SET status = 'renewed' WHERE id = $1 AND status IN ('active','expired')`, [amc.renewed_from]);
  const fresh = await one(ctx.db, 'SELECT * FROM amc_contracts WHERE id = $1', [amcId]);
  const pm = await generatePmSchedules(ctx, fresh);
  await audit(ctx, 'amc.activated', 'amc_contract', amcId, { status: amc.status }, { status: 'active', pm_generated: pm }, { approvalId: approvalId ?? null });
  await logActivity(ctx, 'asset', amc.asset_id, 'system', `AMC ${amc.number} activated (${amc.start_date} to ${amc.end_date})`);
  const customerUsers = await rows(ctx.db, `SELECT id FROM users WHERE customer_id = $1 AND status = 'active'`, [amc.customer_id]);
  await notify(ctx, customerUsers.map((u) => u.id), 'amc.activated', `Maintenance contract ${amc.number} is active`, { entityType: 'amc_contract', entityId: amcId });
  await emit(ctx, 'amc.activated', 'amc_contract', amcId, { number: amc.number });
}

registerApprovalHandler('amc_discount', {
  onApprove: async (ctx, a: Approval) => activateAmc(ctx, a.entity_id, a.id),
  onReject: async (ctx, a: Approval) => {
    await ctx.db.query(`UPDATE amc_contracts SET status = 'draft' WHERE id = $1 AND status = 'pending_approval'`, [a.entity_id]);
  },
});

const TICKET_FLOW: Record<string, string[]> = {
  new: ['acknowledged', 'assigned'],
  acknowledged: ['assigned'],
  assigned: ['technician_dispatched', 'work_in_progress'],
  technician_dispatched: ['work_in_progress'],
  work_in_progress: ['parts_required', 'resolved'],
  parts_required: ['work_in_progress'],
  resolved: ['customer_confirmation', 'closed', 'reopened'],
  customer_confirmation: ['closed', 'reopened'],
  closed: ['reopened'],
  reopened: ['assigned', 'work_in_progress'],
};

const ticketSchema = z.object({
  asset_id: z.string().uuid(), category: z.string().min(2).max(60), severity: z.enum(['low', 'medium', 'high', 'critical']).default('medium'),
  complaint: z.string().min(3).max(300), description: z.string().max(4000).optional().nullable(), location: z.string().max(300).optional().nullable(),
});

export async function createTicket(ctx: Ctx, input: z.infer<typeof ticketSchema>) {
  const asset = await maybeOne<any>(ctx.db, 'SELECT * FROM assets WHERE id = $1', [input.asset_id]);
  if (!asset) throw notFound('Asset');
  if (ctx.actor.customerId && asset.customer_id !== ctx.actor.customerId) throw notFound('Asset');
  if (asset.status === 'decommissioned') throw conflict('Asset is decommissioned');
  const sla = await getSetting<Record<string, { response: number; resolution: number }>>(ctx.db, ctx.actor.orgId, 'service.sla_hours');
  const target = sla[input.severity] ?? sla.medium;
  const amc = await elevated(ctx, (e) => maybeOne(e.db, `SELECT id FROM amc_contracts WHERE asset_id = $1 AND status = 'active' AND current_date BETWEEN start_date AND end_date ORDER BY contract_type = 'warranty' LIMIT 1`, [asset.id]));
  const number = await nextNumber(ctx, 'ticket', 'TKT');
  const id = (await one(ctx.db, 'SELECT gen_random_uuid() AS id')).id;
  const now = Date.now();
  await ctx.db.query(`INSERT INTO service_tickets (id, org_id, number, asset_id, customer_id, amc_id, category, severity, complaint, description, location, reported_by,
      target_response_at, target_resolution_at, assigned_partner_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [id, ctx.actor.orgId, number, asset.id, asset.customer_id, amc?.id ?? null, input.category, input.severity, input.complaint, input.description ?? null,
      input.location ?? asset.site_address, ctx.actor.userId, new Date(now + target.response * 3600e3).toISOString(), new Date(now + target.resolution * 3600e3).toISOString(),
      ctx.actor.partnerId ?? null]);
  await elevated(ctx, async (e) => {
    await audit(e, 'ticket.created', 'service_ticket', id, null, { number, severity: input.severity, asset: asset.number, via: ctx.actor.customerId ? 'customer_portal' : 'staff' });
    await logActivity(e, 'service_ticket', id, 'system', `Ticket ${number} raised: ${input.complaint}`, { partnerVisible: true });
    await notify(e, await usersWithPermission(e, 'tickets.manage'), 'ticket.created', `New ${input.severity} ticket ${number}: ${input.complaint}`, { entityType: 'service_ticket', entityId: id });
    await emit(e, 'service_ticket.created', 'service_ticket', id, { number, severity: input.severity, complaint: input.complaint, asset_number: asset.number });
  });
  return elevated(ctx, (e) => one(e.db, 'SELECT * FROM service_tickets WHERE id = $1', [id]));
}

async function changeTicketStatus(ctx: Ctx, id: string, status: string, input: { resolution?: string | null; note?: string | null; confirmedByCustomer?: boolean }) {
  const t = await lockOr404<any>(ctx, 'service_tickets', id, 'Ticket');
  if (!(TICKET_FLOW[t.status] ?? []).includes(status)) throw conflict(`Cannot move ticket from ${t.status} to ${status}`);
  if (status === 'resolved' && !input.resolution) throw badRequest('Resolution details are required');
  if (status === 'reopened' && !input.note) throw badRequest('A reason is required to reopen');
  if (status === 'closed' && t.status === 'resolved' && !input.confirmedByCustomer && !hasPerm(ctx, 'tickets.manage')) throw forbidden('Only the service manager can close without customer confirmation');
  const sets = ['status = $2'];
  if (status === 'acknowledged' || (!t.acknowledged_at && status !== 'reopened')) sets.push('acknowledged_at = COALESCE(acknowledged_at, now())');
  if (status === 'resolved') sets.push('resolved_at = now()', 'resolution = $3');
  if (status === 'closed') sets.push('closed_at = now()');
  if (status === 'reopened') sets.push('reopen_count = reopen_count + 1', 'resolved_at = NULL', 'closed_at = NULL');
  await ctx.db.query(`UPDATE service_tickets SET ${sets.join(', ')} WHERE id = $1`, status === 'resolved' ? [id, status, input.resolution] : [id, status]);
  await audit(ctx, 'ticket.status_changed', 'service_ticket', id, { status: t.status }, { status, resolution: input.resolution ?? null, note: input.note ?? null });
  await logActivity(ctx, 'service_ticket', id, 'stage_change', `${t.status.replace(/_/g, ' ')} → ${status.replace(/_/g, ' ')}`, { body: input.resolution ?? input.note ?? null, partnerVisible: true });
  if (['resolved', 'closed', 'reopened'].includes(status)) {
    await elevated(ctx, async (e) => {
      const customerUsers = await rows(e.db, `SELECT id FROM users WHERE customer_id = $1 AND status = 'active'`, [t.customer_id]);
      await notify(e, [...customerUsers.map((u) => u.id), t.assigned_to], `ticket.${status}`, `Ticket ${t.number} ${status}`, { entityType: 'service_ticket', entityId: id });
    });
  }
  await emit(ctx, `service_ticket.${status}`, 'service_ticket', id, { number: t.number, from: t.status });
}

export function registerMaintenanceRoutes(r: Router) {
  // Lookups for assignment screens: people who can work tickets, service partners and complaint categories.
  r.get('/api/maintenance-meta', { perm: ['maintenance.view', 'tickets.work', 'tickets.create', 'portal.customer'] }, async (ctx) => {
    const categories = await getSetting<string[]>(ctx.db, ctx.actor.orgId, 'service.ticket_categories');
    if (ctx.actor.customerId) return { categories, technicians: [], partners: [] };
    const technicians = await rows(ctx.db, `SELECT DISTINCT u.id, u.name, u.partner_id, pa.legal_name AS partner_name FROM users u JOIN user_roles ur ON ur.user_id = u.id
        JOIN role_permissions rp ON rp.role_id = ur.role_id LEFT JOIN partners pa ON pa.id = u.partner_id
      WHERE rp.permission_key = 'tickets.work' AND u.status = 'active' AND u.customer_id IS NULL AND ($1::uuid IS NULL OR u.partner_id = $1) ORDER BY u.name`, [ctx.actor.partnerId ?? null]);
    const partners = ctx.actor.partnerId ? [] : await rows(ctx.db, `SELECT id, legal_name FROM partners WHERE stage = 'active' ORDER BY legal_name`);
    return { categories, technicians, partners };
  });
  // Assets -----------------------------------------------------------------------
  r.get('/api/assets', { perm: 'maintenance.view' }, async (ctx, req) => runList(ctx, {
    from: 'assets a JOIN customers c ON c.id = a.customer_id LEFT JOIN projects p ON p.id = a.project_id LEFT JOIN partners pa ON pa.id = a.service_partner_id',
    select: `a.*, c.name AS customer_name, p.number AS project_number, pa.legal_name AS service_partner_name,
             (SELECT number || '|' || contract_type || '|' || end_date FROM amc_contracts m WHERE m.asset_id = a.id AND m.status = 'active' ORDER BY end_date DESC LIMIT 1) AS active_amc,
             (a.warranty_end >= current_date) AS under_warranty`,
    search: ['a.number', 'c.name', 'a.city', 'p.number'],
    filters: { status: 'a.status', customer_id: 'a.customer_id', project_id: 'a.project_id', city: 'a.city', service_partner_id: 'a.service_partner_id' },
    sorts: { created_at: 'a.created_at', warranty_end: 'a.warranty_end', number: 'a.number' }, defaultSort: 'a.created_at',
  }, req.query as any));

  r.get('/api/assets/:id', { perm: ['maintenance.view', 'portal.customer'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const a = await maybeOne(ctx.db, `SELECT a.*, c.name AS customer_name, c.phone AS customer_phone, p.number AS project_number, pa.legal_name AS service_partner_name
      FROM assets a JOIN customers c ON c.id = a.customer_id LEFT JOIN projects p ON p.id = a.project_id LEFT JOIN partners pa ON pa.id = a.service_partner_id WHERE a.id = $1`, [id]);
    if (!a) throw notFound('Asset');
    const [warranties, amcs, tickets, visits, pm] = await Promise.all([
      rows(ctx.db, 'SELECT * FROM warranties WHERE asset_id = $1 ORDER BY start_date', [id]),
      rows(ctx.db, 'SELECT * FROM amc_contracts WHERE asset_id = $1 ORDER BY start_date DESC', [id]),
      rows(ctx.db, 'SELECT id, number, category, severity, complaint, status, reported_at, resolved_at FROM service_tickets WHERE asset_id = $1 ORDER BY reported_at DESC', [id]),
      rows(ctx.db, `SELECT v.*, u.name AS technician_name FROM service_visits v LEFT JOIN users u ON u.id = v.technician_id WHERE v.asset_id = $1 ORDER BY v.scheduled_date DESC`, [id]),
      ctx.actor.customerId ? [] : rows(ctx.db, `SELECT * FROM preventive_maintenance_schedules WHERE asset_id = $1 ORDER BY due_date`, [id]),
    ]);
    return { ...a, warranties, amc_contracts: amcs, tickets, visits, pm_schedules: pm };
  });

  r.patch('/api/assets/:id', { perm: 'maintenance.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ service_partner_id: z.string().uuid().nullable().optional(), status: z.enum(['active', 'under_repair', 'decommissioned']).optional() }), req.body);
    const before = await lockOr404<any>(ctx, 'assets', id, 'Asset');
    await ctx.db.query('UPDATE assets SET service_partner_id = CASE WHEN $2 THEN $3::uuid ELSE service_partner_id END, status = COALESCE($4, status) WHERE id = $1',
      [id, 'service_partner_id' in b, b.service_partner_id ?? null, b.status ?? null]);
    await audit(ctx, 'asset.updated', 'asset', id, { service_partner_id: before.service_partner_id, status: before.status }, b);
    return one(ctx.db, 'SELECT * FROM assets WHERE id = $1', [id]);
  });

  // AMC --------------------------------------------------------------------------------
  r.get('/api/amc-contracts', { perm: ['maintenance.view', 'portal.customer'] }, async (ctx, req) => runList(ctx, {
    from: 'amc_contracts m JOIN assets a ON a.id = m.asset_id JOIN customers c ON c.id = m.customer_id LEFT JOIN partners pa ON pa.id = m.responsible_partner_id',
    select: `m.*, a.number AS asset_number, c.name AS customer_name, pa.legal_name AS partner_name, (m.end_date - current_date) AS days_to_expiry`,
    search: ['m.number', 'a.number', 'c.name'], filters: { status: 'm.status', contract_type: 'm.contract_type', customer_id: 'm.customer_id', asset_id: 'm.asset_id' },
    sorts: { end_date: 'm.end_date', created_at: 'm.created_at', contract_value: 'm.contract_value' }, ranges: { end: 'm.end_date' }, defaultSort: 'm.end_date',
  }, req.query as any));

  r.get('/api/amc-contracts/:id', { perm: ['maintenance.view', 'portal.customer'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const m = await maybeOne(ctx.db, `SELECT m.*, a.number AS asset_number, c.name AS customer_name, pa.legal_name AS partner_name FROM amc_contracts m
      JOIN assets a ON a.id = m.asset_id JOIN customers c ON c.id = m.customer_id LEFT JOIN partners pa ON pa.id = m.responsible_partner_id WHERE m.id = $1`, [id]);
    if (!m) throw notFound('AMC contract');
    const pm = ctx.actor.customerId ? [] : await rows(ctx.db, 'SELECT * FROM preventive_maintenance_schedules WHERE amc_id = $1 ORDER BY due_date', [id]);
    const visits = await rows(ctx.db, 'SELECT * FROM service_visits WHERE amc_id = $1 ORDER BY scheduled_date DESC', [id]);
    return { ...m, pm_schedules: pm, visits };
  });

  r.post('/api/amc-contracts', { perm: 'maintenance.manage', internal: true }, async (ctx, req) => {
    const b = parse(z.object({
      asset_id: z.string().uuid(), contract_type: z.enum(['comprehensive', 'non_comprehensive', 'on_call', 'preventive']), start_date: DATE, end_date: DATE,
      contract_value: z.coerce.number().min(0), discount_amount: z.coerce.number().min(0).default(0), visit_frequency_months: z.coerce.number().int().min(1).max(12),
      included_services: z.string().max(4000).optional().nullable(), exclusions: z.string().max(4000).optional().nullable(), responsible_partner_id: z.string().uuid().optional().nullable(),
    }), req.body);
    if (b.end_date <= b.start_date) throw badRequest('End date must be after start date');
    if (b.discount_amount > b.contract_value) throw badRequest('Discount cannot exceed contract value');
    const asset = await getOr404<any>(ctx, 'assets', b.asset_id, 'Asset');
    const number = await nextNumber(ctx, 'amc', 'AMC');
    const amc = await one(ctx.db, `INSERT INTO amc_contracts (org_id, number, customer_id, asset_id, contract_type, start_date, end_date, contract_value, discount_amount, visit_frequency_months,
        included_services, exclusions, responsible_partner_id, renewal_date, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$7,$14) RETURNING *`,
      [ctx.actor.orgId, number, asset.customer_id, asset.id, b.contract_type, b.start_date, b.end_date, b.contract_value, b.discount_amount, b.visit_frequency_months,
        b.included_services ?? null, b.exclusions ?? null, b.responsible_partner_id ?? asset.service_partner_id, ctx.actor.userId]);
    await audit(ctx, 'amc.created', 'amc_contract', amc.id, null, b);
    return amc;
  });

  r.post('/api/amc-contracts/:id/activate', { perm: 'maintenance.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const amc = await lockOr404<any>(ctx, 'amc_contracts', id, 'AMC contract');
    if (amc.status !== 'draft') throw conflict(`Contract is ${amc.status}`);
    const threshold = await getSetting<number>(ctx.db, ctx.actor.orgId, 'amc.discount_approval_threshold');
    if (Number(amc.discount_amount) > Number(threshold)) {
      await ctx.db.query(`UPDATE amc_contracts SET status = 'pending_approval' WHERE id = $1`, [id]);
      const approval = await requestApproval(ctx, { type: 'amc_discount', entityType: 'amc_contract', entityId: id, title: `AMC ${amc.number} discount ${inr(amc.discount_amount)} on ${inr(amc.contract_value)}`,
        requiredPermission: 'quotations.approve', thresholdInfo: { threshold, discount: amc.discount_amount }, requestedChange: { activate: true } });
      return { status: 'pending_approval', approval };
    }
    await activateAmc(ctx, id);
    return { status: 'active' };
  });

  r.post('/api/amc-contracts/:id/renew', { perm: 'maintenance.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ contract_value: z.coerce.number().min(0), discount_amount: z.coerce.number().min(0).default(0), months: z.coerce.number().int().min(1).max(60).default(12),
      contract_type: z.enum(['comprehensive', 'non_comprehensive', 'on_call', 'preventive']).optional() }), req.body);
    const old = await lockOr404<any>(ctx, 'amc_contracts', id, 'AMC contract');
    if (!['active', 'expired'].includes(old.status)) throw conflict(`Contract is ${old.status}`);
    const existing = await maybeOne(ctx.db, `SELECT number FROM amc_contracts WHERE renewed_from = $1 AND status NOT IN ('cancelled')`, [id]);
    if (existing) throw conflict(`Already renewed as ${existing.number}`);
    const start = addDays(String(old.end_date).slice(0, 10), 1);
    const end = addDays(addMonths(start, b.months), -1);
    const number = await nextNumber(ctx, 'amc', 'AMC');
    const amc = await one(ctx.db, `INSERT INTO amc_contracts (org_id, number, customer_id, asset_id, contract_type, start_date, end_date, contract_value, discount_amount, visit_frequency_months,
        included_services, exclusions, responsible_partner_id, renewed_from, renewal_date, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$7,$15) RETURNING *`,
      [ctx.actor.orgId, number, old.customer_id, old.asset_id, b.contract_type ?? (old.contract_type === 'warranty' ? 'comprehensive' : old.contract_type), start, end, b.contract_value,
        b.discount_amount, old.visit_frequency_months, old.included_services, old.exclusions, old.responsible_partner_id, id, ctx.actor.userId]);
    await audit(ctx, 'amc.renewal_drafted', 'amc_contract', amc.id, null, { renewed_from: old.number, ...b });
    return amc;
  });

  r.post('/api/amc-contracts/:id/cancel', { perm: 'maintenance.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { reason } = parse(z.object({ reason: z.string().min(5).max(1000) }), req.body);
    const amc = await lockOr404<any>(ctx, 'amc_contracts', id, 'AMC contract');
    if (['cancelled', 'renewed', 'expired'].includes(amc.status)) throw conflict(`Contract is ${amc.status}`);
    await ctx.db.query(`UPDATE amc_contracts SET status = 'cancelled' WHERE id = $1`, [id]);
    await ctx.db.query(`UPDATE preventive_maintenance_schedules SET status = 'cancelled' WHERE amc_id = $1 AND status IN ('planned','overdue')`, [id]);
    await audit(ctx, 'amc.cancelled', 'amc_contract', id, { status: amc.status }, { status: 'cancelled' }, { reason });
  });

  // Preventive maintenance ------------------------------------------------------------------
  r.get('/api/pm-schedules', { perm: 'maintenance.view' }, async (ctx, req) => runList(ctx, {
    from: `preventive_maintenance_schedules s JOIN amc_contracts m ON m.id = s.amc_id JOIN assets a ON a.id = s.asset_id JOIN customers c ON c.id = a.customer_id
           LEFT JOIN service_visits v ON v.id = s.visit_id LEFT JOIN users u ON u.id = v.technician_id`,
    select: 's.*, m.number AS amc_number, a.number AS asset_number, a.city, a.site_address, c.name AS customer_name, v.scheduled_date, u.name AS technician_name',
    search: ['m.number', 'a.number', 'c.name', 'a.city'], filters: { status: 's.status', asset_id: 's.asset_id', amc_id: 's.amc_id' },
    sorts: { due_date: 's.due_date' }, ranges: { due: 's.due_date' }, defaultSort: 's.due_date',
  }, { dir: 'asc', ...(req.query as any) }));

  r.post('/api/pm-schedules/:id/schedule', { perm: ['maintenance.manage', 'tickets.manage'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ scheduled_date: DATE, technician_id: z.string().uuid() }), req.body);
    const s = await lockOr404<any>(ctx, 'preventive_maintenance_schedules', id, 'PM schedule');
    if (!['planned', 'overdue'].includes(s.status)) throw conflict(`Schedule is ${s.status}`);
    const v = await one(ctx.db, `INSERT INTO service_visits (org_id, asset_id, amc_id, visit_type, scheduled_date, technician_id) VALUES ($1,$2,$3,'preventive',$4,$5) RETURNING *`,
      [ctx.actor.orgId, s.asset_id, s.amc_id, b.scheduled_date, b.technician_id]);
    await ctx.db.query(`UPDATE preventive_maintenance_schedules SET status = 'scheduled', visit_id = $2 WHERE id = $1`, [id, v.id]);
    await audit(ctx, 'pm.scheduled', 'asset', s.asset_id, { status: s.status }, { status: 'scheduled', visit: v.id, ...b });
    await notify(ctx, [b.technician_id], 'visit.assigned', `Preventive maintenance visit on ${b.scheduled_date}`, { entityType: 'asset', entityId: s.asset_id });
    return v;
  });

  // Service tickets ---------------------------------------------------------------------------
  r.get('/api/service-tickets', { perm: ['maintenance.view', 'tickets.work', 'portal.customer'] }, async (ctx, req) => {
    const mineOnly = !hasPerm(ctx, 'maintenance.view') && !ctx.actor.customerId && !hasPerm(ctx, 'partner_portal.access');
    return runList(ctx, {
      from: 'service_tickets t JOIN assets a ON a.id = t.asset_id JOIN customers c ON c.id = t.customer_id LEFT JOIN users u ON u.id = t.assigned_to LEFT JOIN partners pa ON pa.id = t.assigned_partner_id',
      select: `t.*, a.number AS asset_number, a.city, c.name AS customer_name, u.name AS assigned_to_name, pa.legal_name AS partner_name,
               (t.status NOT IN ('resolved','customer_confirmation','closed') AND t.target_resolution_at < now()) AS sla_breached`,
      search: ['t.number', 't.complaint', 'a.number', 'c.name'],
      filters: { status: 't.status', severity: 't.severity', asset_id: 't.asset_id', customer_id: 't.customer_id', assigned_to: 't.assigned_to', assigned_partner_id: 't.assigned_partner_id' },
      sorts: { reported_at: 't.reported_at', target_resolution_at: 't.target_resolution_at', severity: 't.severity' }, defaultSort: 't.reported_at',
      where: mineOnly ? [{ sql: 't.assigned_to = $1', params: [ctx.actor.userId] }] : [],
    }, req.query as any);
  });

  r.post('/api/service-tickets', { perm: ['tickets.create', 'tickets.manage'] }, async (ctx, req) => createTicket(ctx, parse(ticketSchema, req.body)));

  r.get('/api/service-tickets/:id', { perm: ['maintenance.view', 'tickets.work', 'portal.customer'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const t = await maybeOne<any>(ctx.db, `SELECT t.*, a.number AS asset_number, a.site_address, a.city, c.name AS customer_name, c.phone AS customer_phone, u.name AS assigned_to_name,
        pa.legal_name AS partner_name, m.number AS amc_number, m.contract_type FROM service_tickets t JOIN assets a ON a.id = t.asset_id JOIN customers c ON c.id = t.customer_id
        LEFT JOIN users u ON u.id = t.assigned_to LEFT JOIN partners pa ON pa.id = t.assigned_partner_id LEFT JOIN amc_contracts m ON m.id = t.amc_id WHERE t.id = $1`, [id]);
    if (!t) throw notFound('Ticket');
    if (!hasPerm(ctx, 'maintenance.view') && !ctx.actor.customerId && !hasPerm(ctx, 'partner_portal.access') && t.assigned_to !== ctx.actor.userId) throw forbidden();
    const visits = await rows(ctx.db, `SELECT v.*, u.name AS technician_name, (SELECT json_agg(json_build_object('part', sp.name, 'quantity', vp.quantity, 'chargeable', vp.chargeable))
        FROM service_visit_parts vp JOIN spare_parts sp ON sp.id = vp.part_id WHERE vp.visit_id = v.id) AS parts
      FROM service_visits v LEFT JOIN users u ON u.id = v.technician_id WHERE v.ticket_id = $1 ORDER BY v.scheduled_date`, [id]);
    const timeline = ctx.actor.customerId ? [] : await rows(ctx.db, `SELECT a.*, u.name AS created_by_name FROM activities a LEFT JOIN users u ON u.id = a.created_by
      WHERE a.entity_type = 'service_ticket' AND a.entity_id = $1 ORDER BY a.created_at DESC LIMIT 100`, [id]);
    return { ...t, visits, timeline, next_statuses: TICKET_FLOW[t.status] ?? [] };
  });

  r.post('/api/service-tickets/:id/assign', { perm: 'tickets.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ assigned_to: z.string().uuid().optional().nullable(), assigned_partner_id: z.string().uuid().optional().nullable() }), req.body);
    if (!b.assigned_to && !b.assigned_partner_id) throw badRequest('Assign a technician or a partner');
    const t = await lockOr404<any>(ctx, 'service_tickets', id, 'Ticket');
    if (['closed'].includes(t.status)) throw conflict('Ticket is closed');
    if (b.assigned_to && b.assigned_partner_id) {
      const u = await one(ctx.db, 'SELECT partner_id FROM users WHERE id = $1', [b.assigned_to]);
      if (u.partner_id && u.partner_id !== b.assigned_partner_id) throw badRequest('Technician belongs to a different partner');
    }
    const next = ['new', 'acknowledged', 'reopened'].includes(t.status) ? 'assigned' : t.status;
    await ctx.db.query(`UPDATE service_tickets SET assigned_to = $2, assigned_partner_id = $3, status = $4, acknowledged_at = COALESCE(acknowledged_at, now()) WHERE id = $1`,
      [id, b.assigned_to ?? null, b.assigned_partner_id ?? null, next]);
    await audit(ctx, 'ticket.assigned', 'service_ticket', id, { assigned_to: t.assigned_to, assigned_partner_id: t.assigned_partner_id }, b);
    await logActivity(ctx, 'service_ticket', id, 'system', 'Ticket assigned', { partnerVisible: true });
    const partnerUsers = b.assigned_partner_id ? await rows(ctx.db, `SELECT id FROM users WHERE partner_id = $1 AND status = 'active'`, [b.assigned_partner_id]) : [];
    await notify(ctx, [b.assigned_to, ...partnerUsers.map((u) => u.id)], 'ticket.assigned', `Ticket ${t.number} assigned: ${t.complaint}`, { entityType: 'service_ticket', entityId: id });
  });

  r.post('/api/service-tickets/:id/status', { perm: ['tickets.work', 'tickets.manage'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ status: z.enum(['acknowledged', 'technician_dispatched', 'work_in_progress', 'parts_required', 'resolved', 'customer_confirmation', 'closed', 'reopened']),
      resolution: z.string().max(4000).optional().nullable(), note: z.string().max(2000).optional().nullable() }), req.body);
    const t = await maybeOne(ctx.db, 'SELECT assigned_to FROM service_tickets WHERE id = $1', [id]);
    if (!t) throw notFound('Ticket');
    if (!hasPerm(ctx, 'tickets.manage') && !hasPerm(ctx, 'partner_portal.access') && t.assigned_to !== ctx.actor.userId) throw forbidden('Ticket is not assigned to you');
    await changeTicketStatus(ctx, id, b.status, b);
  });

  // Customer confirmation / reopen / rating from the portal.
  r.post('/api/service-tickets/:id/customer-feedback', { perm: 'portal.customer' }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ action: z.enum(['confirm', 'reopen']), rating: z.coerce.number().int().min(1).max(5).optional(), comment: z.string().max(2000).optional().nullable() }), req.body);
    const t = await maybeOne<any>(ctx.db, 'SELECT * FROM service_tickets WHERE id = $1', [id]);
    if (!t || t.customer_id !== ctx.actor.customerId) throw notFound('Ticket');
    await elevated(ctx, async (e) => {
      if (b.action === 'confirm') {
        if (!['resolved', 'customer_confirmation'].includes(t.status)) throw conflict('Ticket is not awaiting confirmation');
        await changeTicketStatus(e, id, 'closed', { note: b.comment ?? 'Confirmed by customer', confirmedByCustomer: true });
        if (b.rating) await e.db.query('UPDATE service_tickets SET customer_rating = $2 WHERE id = $1', [id, b.rating]);
      } else {
        await changeTicketStatus(e, id, 'reopened', { note: b.comment || 'Customer reports the issue persists' });
      }
    });
  });

  r.post('/api/service-tickets/:id/visits', { perm: ['tickets.manage', 'tickets.work'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ scheduled_date: DATE, technician_id: z.string().uuid(), visit_type: z.enum(['breakdown', 'inspection']).default('breakdown') }), req.body);
    const t = await lockOr404<any>(ctx, 'service_tickets', id, 'Ticket');
    if (['closed'].includes(t.status)) throw conflict('Ticket is closed');
    if (ctx.actor.partnerId) {
      const u = await maybeOne(ctx.db, 'SELECT partner_id FROM users WHERE id = $1', [b.technician_id]);
      if (u?.partner_id !== ctx.actor.partnerId) throw forbidden('Partners can only dispatch their own technicians');
    }
    const v = await one(ctx.db, `INSERT INTO service_visits (org_id, asset_id, ticket_id, amc_id, visit_type, scheduled_date, technician_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [ctx.actor.orgId, t.asset_id, id, t.amc_id, b.visit_type, b.scheduled_date, b.technician_id]);
    if (['assigned', 'acknowledged', 'new', 'reopened'].includes(t.status)) {
      await ctx.db.query(`UPDATE service_tickets SET status = 'technician_dispatched', assigned_to = COALESCE(assigned_to, $2), acknowledged_at = COALESCE(acknowledged_at, now()) WHERE id = $1`, [id, b.technician_id]);
    }
    await audit(ctx, 'visit.scheduled', 'service_ticket', id, null, b);
    await logActivity(ctx, 'service_ticket', id, 'service_visit', `Visit scheduled for ${b.scheduled_date}`, { partnerVisible: true });
    await notify(ctx, [b.technician_id], 'visit.assigned', `Service visit for ${t.number} on ${b.scheduled_date}`, { entityType: 'service_ticket', entityId: id });
    return v;
  });

  r.post('/api/service-visits/:id/complete', { perm: ['tickets.work', 'tickets.manage'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({
      findings: z.string().min(3).max(4000), work_done: z.string().min(3).max(4000),
      parts: z.array(z.object({ part_id: z.string().uuid(), quantity: z.coerce.number().int().positive().max(1000), chargeable: z.boolean().default(false) })).max(50).default([]),
    }), req.body);
    const v = await lockOr404<any>(ctx, 'service_visits', id, 'Visit');
    if (v.status !== 'scheduled') throw conflict(`Visit is ${v.status}`);
    if (!hasPerm(ctx, 'tickets.manage') && !hasPerm(ctx, 'partner_portal.access') && v.technician_id !== ctx.actor.userId) throw forbidden('Visit is not assigned to you');
    await ctx.db.query(`UPDATE service_visits SET status = 'completed', findings = $2, work_done = $3, completed_at = now() WHERE id = $1`, [id, b.findings, b.work_done]);
    // Stock is held centrally by AIEC; consumption is posted with internal visibility after the visit is authorised.
    await elevated(ctx, async (e) => {
      for (const p of b.parts) {
        const part = await e.db.query('UPDATE spare_parts SET stock_qty = stock_qty - $2 WHERE id = $1 AND stock_qty >= $2 RETURNING unit_price, name, stock_qty, reorder_level', [p.part_id, p.quantity]);
        if (!part.rowCount) throw ruleViolation('Insufficient stock for a spare part used on this visit');
        await e.db.query(`INSERT INTO service_visit_parts (org_id, visit_id, part_id, quantity, unit_price, chargeable) VALUES ($1,$2,$3,$4,$5,$6)`,
          [e.actor.orgId, id, p.part_id, p.quantity, part.rows[0].unit_price, p.chargeable]);
        if (part.rows[0].stock_qty <= part.rows[0].reorder_level) {
          await notify(e, await usersWithPermission(e, 'maintenance.manage'), 'stock.low', `Low stock: ${part.rows[0].name} (${part.rows[0].stock_qty} left)`, { dedupeKey: `low-${p.part_id}-${today()}` });
        }
      }
    });
    await ctx.db.query(`UPDATE preventive_maintenance_schedules SET status = 'completed' WHERE visit_id = $1`, [id]);
    await audit(ctx, 'visit.completed', 'asset', v.asset_id, { status: 'scheduled' }, { status: 'completed', parts: b.parts.length });
    if (v.ticket_id) await logActivity(ctx, 'service_ticket', v.ticket_id, 'service_visit', 'Visit completed', { body: `${b.findings}\n\nWork done: ${b.work_done}`, partnerVisible: true });
    await elevated(ctx, (e) => logActivity(e, 'asset', v.asset_id, 'service_visit', `${v.visit_type} visit completed`, { body: b.work_done }));
    await emit(ctx, 'service_visit.completed', 'asset', v.asset_id, { visit_type: v.visit_type, ticket_id: v.ticket_id });
  });

  r.get('/api/service-visits', { perm: ['maintenance.view', 'tickets.work'] }, async (ctx, req) => {
    const mine = !hasPerm(ctx, 'maintenance.view') || (req.query as any).mine === 'true';
    return runList(ctx, {
      from: 'service_visits v JOIN assets a ON a.id = v.asset_id JOIN customers c ON c.id = a.customer_id LEFT JOIN service_tickets t ON t.id = v.ticket_id LEFT JOIN users u ON u.id = v.technician_id',
      select: 'v.*, a.number AS asset_number, a.site_address, a.city, c.name AS customer_name, c.phone AS customer_phone, t.number AS ticket_number, t.complaint, u.name AS technician_name',
      search: ['a.number', 'c.name', 't.number'], filters: { status: 'v.status', visit_type: 'v.visit_type', technician_id: 'v.technician_id' },
      sorts: { scheduled_date: 'v.scheduled_date' }, ranges: { scheduled: 'v.scheduled_date' }, defaultSort: 'v.scheduled_date',
      where: mine ? [{ sql: 'v.technician_id = $1', params: [ctx.actor.userId] }] : [],
    }, { dir: 'asc', ...(req.query as any) });
  });

  // Spare parts (central stock, internal) ---------------------------------------------------------
  r.get('/api/spare-parts', { perm: ['maintenance.view', 'tickets.work'] }, async (ctx, req) => elevated(ctx, (e) => runList(e, {
    from: 'spare_parts sp', select: 'sp.*, (sp.stock_qty <= sp.reorder_level) AS low_stock', search: ['sp.code', 'sp.name'], filters: {},
    sorts: { name: 'sp.name', stock_qty: 'sp.stock_qty' }, defaultSort: 'sp.name',
  }, { dir: 'asc', ...(req.query as any) })));

  r.post('/api/spare-parts', { perm: 'maintenance.manage', internal: true }, async (ctx, req) => {
    const b = parse(z.object({ code: z.string().min(1).max(40), name: z.string().min(2).max(200), unit_price: z.coerce.number().min(0), stock_qty: z.coerce.number().int().min(0).default(0), reorder_level: z.coerce.number().int().min(0).default(0) }), req.body);
    const sp = await one(ctx.db, 'INSERT INTO spare_parts (org_id, code, name, unit_price, stock_qty, reorder_level) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [ctx.actor.orgId, b.code, b.name, b.unit_price, b.stock_qty, b.reorder_level]);
    await audit(ctx, 'spare_part.created', 'spare_part', sp.id, null, b);
    return sp;
  });

  r.post('/api/spare-parts/:id/stock', { perm: 'maintenance.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ delta: z.coerce.number().int().refine((n) => n !== 0), reason: z.string().min(3).max(500) }), req.body);
    const sp = await lockOr404<any>(ctx, 'spare_parts', id, 'Spare part');
    if (sp.stock_qty + b.delta < 0) throw ruleViolation('Stock cannot go negative');
    await ctx.db.query('UPDATE spare_parts SET stock_qty = stock_qty + $2 WHERE id = $1', [id, b.delta]);
    await audit(ctx, 'spare_part.stock_adjusted', 'spare_part', id, { stock_qty: sp.stock_qty }, { stock_qty: sp.stock_qty + b.delta }, { reason: b.reason });
    return one(ctx.db, 'SELECT * FROM spare_parts WHERE id = $1', [id]);
  });

  void requirePerm;
}
