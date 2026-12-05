import { z } from 'zod';
import { rows } from '../db/pool.js';
import { assertEntityAccess, isKnownEntity, leadScope, opportunityScope, projectScope } from '../lib/access.js';
import { hasPerm, type Ctx } from '../lib/ctx.js';
import { notFound } from '../lib/errors.js';
import { parse, type Router } from '../http/router.js';

interface SearchSource {
  type: string;
  label: string;
  /** Caller qualifies if it holds ANY of these permissions. */
  perm: string[];
  internalOnly?: boolean;
  sql: (ctx: Ctx, term: string) => { sql: string; params: unknown[] };
}

/** Renumbers a scope fragment's $n placeholders to follow `offset` existing params. */
function shifted(scope: { sql: string; params: unknown[] }, offset: number) {
  return scope.sql.replace(/\$(\d+)/g, (_m, n) => `$${Number(n) + offset}`);
}

const SOURCES: SearchSource[] = [
  {
    type: 'lead', label: 'Leads', perm: ['leads.view_all', 'leads.view_own'], internalOnly: true,
    sql: (ctx, t) => {
      const s = leadScope(ctx);
      return { params: [t, ...s.params], sql: `SELECT l.id, l.number || ' · ' || l.customer_name AS title, concat_ws(' · ', l.city, l.stage_key, l.mobile) AS subtitle
        FROM leads l WHERE l.archived_at IS NULL AND (l.number ILIKE $1 OR l.customer_name ILIKE $1 OR l.mobile ILIKE $1 OR l.email ILIKE $1 OR l.building_name ILIKE $1 OR l.city ILIKE $1)
        AND (${shifted(s, 1)}) ORDER BY l.created_at DESC LIMIT 8` };
    },
  },
  {
    type: 'customer', label: 'Customers', perm: ['customers.view'], internalOnly: true,
    sql: (_c, t) => ({ params: [t], sql: `SELECT id, number || ' · ' || name AS title, concat_ws(' · ', city, phone, email) AS subtitle FROM customers
      WHERE archived_at IS NULL AND (number ILIKE $1 OR name ILIKE $1 OR phone ILIKE $1 OR email ILIKE $1 OR gstin ILIKE $1) ORDER BY name LIMIT 8` }),
  },
  {
    type: 'opportunity', label: 'Opportunities', perm: ['opportunities.view_all', 'opportunities.view_own'], internalOnly: true,
    sql: (ctx, t) => {
      const s = opportunityScope(ctx);
      return { params: [t, ...s.params], sql: `SELECT o.id, o.number || ' · ' || o.name AS title, concat_ws(' · ', o.stage_key, o.city) AS subtitle FROM opportunities o
        WHERE (o.number ILIKE $1 OR o.name ILIKE $1 OR o.city ILIKE $1) AND (${shifted(s, 1)}) ORDER BY o.created_at DESC LIMIT 8` };
    },
  },
  {
    type: 'quotation', label: 'Quotations', perm: ['quotations.view'], internalOnly: true,
    sql: (_c, t) => ({ params: [t], sql: `SELECT q.id, q.number || ' · ' || q.title AS title, concat_ws(' · ', c.name, q.status) AS subtitle FROM quotations q
      JOIN customers c ON c.id = q.customer_id WHERE q.number ILIKE $1 OR q.title ILIKE $1 OR c.name ILIKE $1 ORDER BY q.created_at DESC LIMIT 8` }),
  },
  {
    type: 'project', label: 'Projects', perm: ['projects.view_all', 'projects.view_assigned', 'partner_portal.access'],
    sql: (ctx, t) => {
      const s = projectScope(ctx);
      return { params: [t, ...s.params], sql: `SELECT p.id, p.number || ' · ' || p.name AS title, concat_ws(' · ', p.city, replace(p.status, '_', ' ')) AS subtitle FROM projects p
        WHERE (p.number ILIKE $1 OR p.name ILIKE $1 OR p.site_address ILIKE $1 OR p.city ILIKE $1) AND (${shifted(s, 1)}) ORDER BY p.created_at DESC LIMIT 8` };
    },
  },
  {
    type: 'partner', label: 'Partners', perm: ['partners.view'], internalOnly: true,
    sql: (_c, t) => ({ params: [t], sql: `SELECT id, number || ' · ' || legal_name AS title, concat_ws(' · ', city, stage, tier) AS subtitle FROM partners
      WHERE number ILIKE $1 OR legal_name ILIKE $1 OR trade_name ILIKE $1 OR gstin ILIKE $1 OR contact_person ILIKE $1 ORDER BY legal_name LIMIT 8` }),
  },
  {
    type: 'asset', label: 'Equipment assets', perm: ['maintenance.view', 'tickets.work', 'portal.customer'],
    sql: (_c, t) => ({ params: [t], sql: `SELECT a.id, a.number AS title, concat_ws(' · ', a.lift_category, a.city, a.status) AS subtitle FROM assets a
      WHERE a.number ILIKE $1 OR a.site_address ILIKE $1 OR a.serial_numbers::text ILIKE $1 ORDER BY a.created_at DESC LIMIT 8` }),
  },
  {
    type: 'service_ticket', label: 'Service tickets', perm: ['maintenance.view', 'tickets.manage', 'tickets.work', 'tickets.create'],
    sql: (_c, t) => ({ params: [t], sql: `SELECT id, number || ' · ' || complaint AS title, concat_ws(' · ', severity, replace(status, '_', ' ')) AS subtitle FROM service_tickets
      WHERE number ILIKE $1 OR complaint ILIKE $1 OR description ILIKE $1 ORDER BY reported_at DESC LIMIT 8` }),
  },
  {
    type: 'payment', label: 'Payments', perm: ['finance.view'], internalOnly: true,
    sql: (_c, t) => ({ params: [t], sql: `SELECT p.id, p.number AS title, concat_ws(' · ', c.name, p.status, p.amount::text) AS subtitle FROM payments p JOIN customers c ON c.id = p.customer_id
      WHERE p.number ILIKE $1 OR p.reference ILIKE $1 OR c.name ILIKE $1 ORDER BY p.created_at DESC LIMIT 8` }),
  },
  {
    type: 'invoice', label: 'Invoices', perm: ['finance.view'], internalOnly: true,
    sql: (_c, t) => ({ params: [t], sql: `SELECT i.id, i.number AS title, concat_ws(' · ', c.name, i.status) AS subtitle FROM invoices i JOIN customers c ON c.id = i.customer_id
      WHERE i.number ILIKE $1 OR c.name ILIKE $1 ORDER BY i.created_at DESC LIMIT 8` }),
  },
  {
    type: 'amc_contract', label: 'AMC contracts', perm: ['maintenance.view'], internalOnly: true,
    sql: (_c, t) => ({ params: [t], sql: `SELECT m.id, m.number AS title, concat_ws(' · ', c.name, m.contract_type, m.status) AS subtitle FROM amc_contracts m JOIN customers c ON c.id = m.customer_id
      WHERE m.number ILIKE $1 OR c.name ILIKE $1 ORDER BY m.created_at DESC LIMIT 8` }),
  },
  {
    type: 'document', label: 'Documents', perm: ['documents.view', 'partner_portal.access', 'portal.customer'],
    sql: (_c, t) => ({ params: [t], sql: `SELECT id, number || ' · ' || title AS title, concat_ws(' · ', replace(category, '_', ' '), status) AS subtitle FROM documents
      WHERE status <> 'archived' AND (number ILIKE $1 OR title ILIKE $1) ORDER BY created_at DESC LIMIT 8` }),
  },
];

const ENTITY_TYPES = ['lead', 'customer', 'opportunity', 'quotation', 'partner', 'project', 'payment', 'invoice', 'commission_entry', 'commission_payout',
  'asset', 'amc_contract', 'service_ticket', 'approval', 'document'] as const;

export async function globalSearch(ctx: Ctx, q: string, types?: string[]) {
  const term = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
  const internal = !ctx.actor.partnerId && !ctx.actor.customerId;
  const groups: { type: string; label: string; results: { id: string; title: string; subtitle: string | null }[] }[] = [];
  for (const src of SOURCES) {
    if (types?.length && !types.includes(src.type)) continue;
    if (src.internalOnly && !internal) continue;
    if (!src.perm.some((p) => hasPerm(ctx, p))) continue;
    const { sql, params } = src.sql(ctx, term);
    const results = await rows(ctx.db, sql, params);
    if (results.length) groups.push({ type: src.type, label: src.label, results });
  }
  return { q, groups, total: groups.reduce((n, g) => n + g.results.length, 0) };
}

export function registerSearchRoutes(r: Router) {
  r.get('/api/search', { rateLimit: { max: 120, timeWindow: '1 minute' } }, async (ctx, req) => {
    const b = parse(z.object({ q: z.string().trim().min(2).max(100), types: z.string().max(200).optional() }), req.query);
    return globalSearch(ctx, b.q, b.types?.split(',').filter(Boolean));
  });

  // ---- Recently viewed ------------------------------------------------------------
  r.get('/api/recent-views', {}, async (ctx) =>
    rows(ctx.db, 'SELECT entity_type, entity_id, label, viewed_at FROM recent_views WHERE user_id = $1 ORDER BY viewed_at DESC LIMIT 20', [ctx.actor.userId]));

  r.post('/api/recent-views', {}, async (ctx, req) => {
    const b = parse(z.object({ entity_type: z.enum(ENTITY_TYPES), entity_id: z.string().uuid() }), req.body);
    // The label comes from the record itself, and only if the caller can actually see it.
    const label = await assertEntityAccess(ctx, b.entity_type, b.entity_id);
    await ctx.db.query(`INSERT INTO recent_views (user_id, org_id, entity_type, entity_id, label) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (user_id, entity_type, entity_id) DO UPDATE SET viewed_at = now(), label = EXCLUDED.label`, [ctx.actor.userId, ctx.actor.orgId, b.entity_type, b.entity_id, label]);
    await ctx.db.query(`DELETE FROM recent_views WHERE user_id = $1 AND (entity_type, entity_id) NOT IN
      (SELECT entity_type, entity_id FROM recent_views WHERE user_id = $1 ORDER BY viewed_at DESC LIMIT 50)`, [ctx.actor.userId]);
    return { label };
  });

  // ---- Favourites -------------------------------------------------------------------
  r.get('/api/favorites', {}, async (ctx) =>
    rows(ctx.db, 'SELECT entity_type, entity_id, label, pinned, created_at FROM user_favorites WHERE user_id = $1 ORDER BY pinned DESC, created_at DESC', [ctx.actor.userId]));

  r.post('/api/favorites', {}, async (ctx, req) => {
    const b = parse(z.object({ entity_type: z.enum(ENTITY_TYPES), entity_id: z.string().uuid(), pinned: z.boolean().default(false) }), req.body);
    const label = await assertEntityAccess(ctx, b.entity_type, b.entity_id);
    await ctx.db.query(`INSERT INTO user_favorites (user_id, org_id, entity_type, entity_id, label, pinned) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (user_id, entity_type, entity_id) DO UPDATE SET pinned = EXCLUDED.pinned, label = EXCLUDED.label`, [ctx.actor.userId, ctx.actor.orgId, b.entity_type, b.entity_id, label, b.pinned]);
    return { label };
  });

  r.delete('/api/favorites/:type/:id', {}, async (ctx, req) => {
    const { type, id } = req.params as { type: string; id: string };
    if (!isKnownEntity(type)) throw notFound('Record type');
    await ctx.db.query('DELETE FROM user_favorites WHERE user_id = $1 AND entity_type = $2 AND entity_id = $3', [ctx.actor.userId, type, id]);
  });

  // ---- Saved list views (filters / columns / sort per module) --------------------
  r.get('/api/saved-views', {}, async (ctx, req) => {
    const { module } = parse(z.object({ module: z.string().max(40) }), req.query);
    return rows(ctx.db, `SELECT v.*, u.name AS owner_name, v.user_id = $2 AS mine FROM saved_views v JOIN users u ON u.id = v.user_id
      WHERE v.module = $1 AND (v.user_id = $2 OR v.shared) ORDER BY v.name`, [module, ctx.actor.userId]);
  });

  r.post('/api/saved-views', {}, async (ctx, req) => {
    const b = parse(z.object({
      module: z.string().max(40), name: z.string().trim().min(1).max(80), shared: z.boolean().default(false),
      config: z.object({ filters: z.record(z.string().max(200)).default({}), sort: z.string().max(60).optional(), dir: z.enum(['asc', 'desc']).optional(), columns: z.array(z.string().max(60)).max(40).optional(), q: z.string().max(200).optional() }),
    }), req.body);
    // Sharing a view with everyone is an internal capability.
    const shared = b.shared && !ctx.actor.partnerId && !ctx.actor.customerId;
    const [row] = await rows(ctx.db, `INSERT INTO saved_views (org_id, user_id, module, name, config, shared) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (user_id, module, name) DO UPDATE SET config = EXCLUDED.config, shared = EXCLUDED.shared RETURNING *`,
      [ctx.actor.orgId, ctx.actor.userId, b.module, b.name, JSON.stringify(b.config), shared]);
    return row;
  });

  r.delete('/api/saved-views/:id', {}, async (ctx, req) => {
    const res = await ctx.db.query('DELETE FROM saved_views WHERE id = $1 AND user_id = $2', [(req.params as any).id, ctx.actor.userId]);
    if (!res.rowCount) throw notFound('Saved view');
  });
}
