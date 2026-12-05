import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import { assertEntityAccess, opportunityScope } from '../lib/access.js';
import { audit, changes, emit, getOr404, lockOr404, logActivity, nextNumber } from '../lib/core.js';
import { requirePerm, type Ctx } from '../lib/ctx.js';
import { badRequest, conflict, ruleViolation } from '../lib/errors.js';
import { parse, runList, type Router } from '../http/router.js';

const oppSchema = z.object({
  name: z.string().trim().min(2).max(200),
  customer_id: z.string().uuid(),
  owner_id: z.string().uuid().optional().nullable(),
  expected_value: z.coerce.number().min(0).default(0),
  expected_close_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  product_category: z.string().max(60).optional().nullable(),
  lift_spec: z.record(z.any()).optional(),
  probability: z.coerce.number().int().min(0).max(100).optional(),
  competitor_info: z.string().max(2000).optional().nullable(),
  decision_status: z.string().max(60).optional(),
  expected_profit: z.coerce.number().optional().nullable(),
  site_address: z.string().max(500).optional().nullable(),
  city: z.string().max(100).optional().nullable(),
  state: z.string().max(100).optional().nullable(),
});

export async function changeOpportunityStage(ctx: Ctx, id: string, stage: string, opts: { reason?: string | null; system?: boolean } = {}) {
  const opp = await lockOr404<any>(ctx, 'opportunities', id, 'Opportunity');
  if (!opts.system) await assertEntityAccess(ctx, 'opportunity', id);
  const st = await maybeOne(ctx.db, 'SELECT * FROM opportunity_stages WHERE key = $1', [stage]);
  if (!st) throw badRequest(`Unknown stage ${stage}`);
  if (opp.stage_key === stage) return opp;
  if (['closed_won', 'closed_lost'].includes(opp.stage_key) && !opts.system) throw conflict('Closed opportunities cannot change stage');
  if (stage === 'closed_lost' && !opts.reason) throw ruleViolation('A lost reason is required');
  if (stage === 'closed_won' && !opts.system) {
    const accepted = await maybeOne(ctx.db, `SELECT id FROM quotations WHERE opportunity_id = $1 AND status IN ('accepted','converted')`, [id]);
    if (!accepted) throw ruleViolation('An opportunity can only be won after the customer accepts a quotation');
  }
  const updated = await one(ctx.db, `UPDATE opportunities SET stage_key = $2, probability = $3,
      lost_reason = CASE WHEN $2 = 'closed_lost' THEN $4 ELSE lost_reason END,
      closed_at = CASE WHEN $5 THEN now() ELSE NULL END WHERE id = $1 RETURNING *`,
    [id, stage, st.default_probability, opts.reason ?? null, st.is_closed]);
  await audit(ctx, 'opportunity.stage_changed', 'opportunity', id, { stage: opp.stage_key }, { stage, reason: opts.reason ?? null });
  await logActivity(ctx, 'opportunity', id, 'stage_change', `Stage: ${opp.stage_key} → ${stage}`, { body: opts.reason ?? null, metadata: { from: opp.stage_key, to: stage } });
  await emit(ctx, 'opportunity.stage_changed', 'opportunity', id, { from: opp.stage_key, to: stage, expected_value: opp.expected_value });
  return updated;
}

export function registerOpportunityRoutes(r: Router) {
  const listSpec = (ctx: Ctx) => ({
    from: `opportunities o JOIN customers c ON c.id = o.customer_id LEFT JOIN users u ON u.id = o.owner_id
           JOIN opportunity_stages st ON st.org_id = o.org_id AND st.key = o.stage_key`,
    select: `o.*, c.name AS customer_name, u.name AS owner_name, st.name AS stage_name, st.sort AS stage_sort,
             round(o.expected_value * o.probability / 100.0, 2) AS weighted_value,
             (SELECT count(*)::int FROM quotations q WHERE q.opportunity_id = o.id) AS quotation_count`,
    search: ['o.number', 'o.name', 'c.name', 'o.city'],
    filters: { stage: 'o.stage_key', owner_id: 'o.owner_id', customer_id: 'o.customer_id', city: 'o.city', product_category: 'o.product_category' },
    sorts: { created_at: 'o.created_at', expected_value: 'o.expected_value', expected_close_date: 'o.expected_close_date', stage: 'st.sort', number: 'o.number' },
    ranges: { close: 'o.expected_close_date', created: 'o.created_at' },
    defaultSort: 'o.created_at',
    where: [opportunityScope(ctx)],
  });

  r.get('/api/opportunities', { perm: ['opportunities.view_all', 'opportunities.view_own'], internal: true }, async (ctx, req) =>
    runList(ctx, listSpec(ctx), req.query as any));

  r.get('/api/opportunities/pipeline', { perm: ['opportunities.view_all', 'opportunities.view_own'], internal: true }, async (ctx, req) => {
    const stages = await rows(ctx.db, 'SELECT key, name, sort, default_probability, is_closed, is_won FROM opportunity_stages ORDER BY sort');
    const data = await runList(ctx, listSpec(ctx), { ...(req.query as any), page: 1, pageSize: 500, sort: 'expected_value' });
    return {
      stages: stages.map((s) => {
        const items = data.rows.filter((o: any) => o.stage_key === s.key);
        return { ...s, count: items.length, value: items.reduce((a: number, o: any) => a + Number(o.expected_value), 0), items };
      }),
    };
  });

  r.get('/api/opportunities/forecast', { perm: ['opportunities.view_all', 'opportunities.view_own'], internal: true }, async (ctx) => {
    const scope = opportunityScope(ctx);
    return rows(ctx.db, `SELECT to_char(date_trunc('month', COALESCE(o.expected_close_date, o.created_at::date)), 'YYYY-MM') AS month,
        count(*)::int AS opportunities, sum(o.expected_value) AS pipeline_value,
        round(sum(o.expected_value * o.probability / 100.0), 2) AS weighted_value
      FROM opportunities o JOIN opportunity_stages st ON st.org_id = o.org_id AND st.key = o.stage_key
      WHERE st.is_closed = false AND ${scope.sql} GROUP BY 1 ORDER BY 1`, scope.params);
  });

  r.post('/api/opportunities', { perm: 'opportunities.edit', internal: true }, async (ctx, req) => {
    const body = parse(oppSchema, req.body);
    await getOr404(ctx, 'customers', body.customer_id, 'Customer');
    const number = await nextNumber(ctx, 'opportunity', 'OPP');
    const st = await one(ctx.db, `SELECT default_probability FROM opportunity_stages WHERE key = 'qualification'`);
    const o = await one(ctx.db, `INSERT INTO opportunities (org_id, number, name, customer_id, owner_id, expected_value, expected_close_date, product_category,
        lift_spec, probability, competitor_info, decision_status, expected_profit, site_address, city, state, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
      [ctx.actor.orgId, number, body.name, body.customer_id, body.owner_id ?? ctx.actor.userId, body.expected_value, body.expected_close_date ?? null,
        body.product_category ?? null, JSON.stringify(body.lift_spec ?? {}), body.probability ?? st.default_probability, body.competitor_info ?? null,
        body.decision_status ?? 'evaluating', body.expected_profit ?? null, body.site_address ?? null, body.city ?? null, body.state ?? null, ctx.actor.userId]);
    await audit(ctx, 'opportunity.created', 'opportunity', o.id, null, o);
    await emit(ctx, 'opportunity.created', 'opportunity', o.id, { expected_value: o.expected_value });
    return o;
  });

  r.get('/api/opportunities/:id', { perm: ['opportunities.view_all', 'opportunities.view_own'], internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    await assertEntityAccess(ctx, 'opportunity', id);
    const o = await one(ctx.db, `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email, u.name AS owner_name,
        st.name AS stage_name, l.number AS lead_number FROM opportunities o JOIN customers c ON c.id = o.customer_id
        LEFT JOIN users u ON u.id = o.owner_id LEFT JOIN leads l ON l.id = o.lead_id
        JOIN opportunity_stages st ON st.org_id = o.org_id AND st.key = o.stage_key WHERE o.id = $1`, [id]);
    const quotations = await rows(ctx.db, `SELECT q.id, q.number, q.title, q.status, q.valid_until, v.total, v.version_no
      FROM quotations q LEFT JOIN quotation_versions v ON v.id = q.current_version_id WHERE q.opportunity_id = $1 ORDER BY q.created_at DESC`, [id]);
    const surveys = await rows(ctx.db, 'SELECT * FROM site_surveys WHERE opportunity_id = $1 OR lead_id = $2 ORDER BY survey_date DESC', [id, o.lead_id]);
    const project = await maybeOne(ctx.db, 'SELECT id, number, status FROM projects WHERE opportunity_id = $1', [id]);
    const stages = await rows(ctx.db, 'SELECT key, name, sort, is_closed FROM opportunity_stages ORDER BY sort');
    return { ...o, quotations, site_surveys: surveys, project, stages };
  });

  r.patch('/api/opportunities/:id', { perm: 'opportunities.edit', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(oppSchema.partial().omit({ customer_id: true }), req.body);
    await assertEntityAccess(ctx, 'opportunity', id);
    const before = await lockOr404<any>(ctx, 'opportunities', id, 'Opportunity');
    if (before.closed_at) throw conflict('Closed opportunities cannot be edited');
    if (body.owner_id && body.owner_id !== before.owner_id) requirePerm(ctx, 'leads.assign');
    const sets: string[] = [];
    const params: unknown[] = [id];
    for (const [k, v] of Object.entries(body)) {
      params.push(k === 'lift_spec' ? JSON.stringify(v) : v);
      sets.push(`${k} = $${params.length}`);
    }
    if (!sets.length) return before;
    const after = await one(ctx.db, `UPDATE opportunities SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params);
    const d = changes(before, after);
    await audit(ctx, 'opportunity.updated', 'opportunity', id, d.before, d.after);
    return after;
  });

  r.post('/api/opportunities/:id/stage', { perm: 'opportunities.edit', internal: true }, async (ctx, req) => {
    const body = parse(z.object({ stage: z.string().max(60), reason: z.string().max(1000).optional().nullable() }), req.body);
    return changeOpportunityStage(ctx, (req.params as any).id, body.stage, { reason: body.reason });
  });
}
