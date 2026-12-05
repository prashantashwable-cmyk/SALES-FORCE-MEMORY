import { maybeOne } from '../db/pool.js';
import { hasPerm, type Ctx } from './ctx.js';
import { forbidden, notFound } from './errors.js';

/** SQL scope for leads visible to the caller (view_all vs view_own). */
export function leadScope(ctx: Ctx, alias = 'l'): { sql: string; params: unknown[] } {
  if (hasPerm(ctx, 'leads.view_all')) return { sql: 'true', params: [] };
  return { sql: `(${alias}.owner_id = $1 OR ${alias}.created_by = $1)`, params: [ctx.actor.userId] };
}

export function opportunityScope(ctx: Ctx, alias = 'o'): { sql: string; params: unknown[] } {
  if (hasPerm(ctx, 'opportunities.view_all')) return { sql: 'true', params: [] };
  return { sql: `(${alias}.owner_id = $1 OR ${alias}.created_by = $1)`, params: [ctx.actor.userId] };
}

/**
 * Projects visible to the caller. RLS already restricts partner companies to their own
 * projects; within that, technicians only see projects they are staffed on.
 */
export function projectScope(ctx: Ctx, alias = 'p'): { sql: string; params: unknown[] } {
  if (hasPerm(ctx, 'projects.view_all') || hasPerm(ctx, 'partner_portal.access')) return { sql: 'true', params: [] };
  return {
    sql: `${alias}.id IN (SELECT project_id FROM project_team WHERE user_id = $1) OR ${alias}.project_manager_id = $1`,
    params: [ctx.actor.userId],
  };
}

const ENTITY_TABLES: Record<string, { table: string; label: string }> = {
  lead: { table: 'leads', label: "number || ' · ' || customer_name" },
  customer: { table: 'customers', label: "number || ' · ' || name" },
  opportunity: { table: 'opportunities', label: "number || ' · ' || name" },
  quotation: { table: 'quotations', label: "number || ' · ' || title" },
  partner: { table: 'partners', label: "number || ' · ' || legal_name" },
  project: { table: 'projects', label: "number || ' · ' || name" },
  payment: { table: 'payments', label: 'number' },
  invoice: { table: 'invoices', label: 'number' },
  commission_entry: { table: 'commission_entries', label: 'number' },
  commission_payout: { table: 'commission_payouts', label: 'number' },
  asset: { table: 'assets', label: 'number' },
  amc_contract: { table: 'amc_contracts', label: 'number' },
  service_ticket: { table: 'service_tickets', label: "number || ' · ' || complaint" },
  approval: { table: 'approvals', label: "number || ' · ' || title" },
  document: { table: 'documents', label: "number || ' · ' || title" },
};

export function isKnownEntity(type: string): boolean {
  return type in ENTITY_TABLES;
}

/** Verifies the caller may see the record (RLS + role scope). Returns a display label. */
export async function assertEntityAccess(ctx: Ctx, type: string, id: string): Promise<string> {
  const spec = ENTITY_TABLES[type];
  if (!spec) throw notFound('Record type');
  const row = await maybeOne<any>(ctx.db, `SELECT *, ${spec.label} AS __label FROM ${spec.table} WHERE id = $1`, [id]);
  if (!row) throw notFound(type);
  const uid = ctx.actor.userId;
  if (type === 'lead' && !hasPerm(ctx, 'leads.view_all')) {
    if (!hasPerm(ctx, 'leads.view_own') || (row.owner_id !== uid && row.created_by !== uid)) throw forbidden();
  }
  if (type === 'opportunity' && !hasPerm(ctx, 'opportunities.view_all')) {
    if (!hasPerm(ctx, 'opportunities.view_own') || (row.owner_id !== uid && row.created_by !== uid)) throw forbidden();
  }
  if (type === 'project' && !hasPerm(ctx, 'projects.view_all', 'partner_portal.access')) {
    const member = await maybeOne(ctx.db, 'SELECT 1 FROM project_team WHERE project_id = $1 AND user_id = $2', [id, uid]);
    if (!member && row.project_manager_id !== uid) throw forbidden();
  }
  if (['payment', 'invoice'].includes(type) && !hasPerm(ctx, 'finance.view', 'portal.customer')) throw forbidden();
  if (['commission_entry', 'commission_payout'].includes(type) && !hasPerm(ctx, 'commissions.view')) throw forbidden();
  return row.__label as string;
}
