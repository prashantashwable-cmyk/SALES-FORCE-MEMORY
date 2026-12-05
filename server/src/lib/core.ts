import { randomUUID } from 'node:crypto';
import { maybeOne, one, rows } from '../db/pool.js';
import { elevated, type Ctx } from './ctx.js';
import { notFound } from './errors.js';

/** Generates human-readable record numbers, e.g. LEAD-2026-000123 (gap-free per org/key, row-locked). */
export async function nextNumber(ctx: Ctx, key: string, prefix?: string): Promise<string> {
  const year = new Date().getFullYear();
  const r = await maybeOne<{ prefix: string; next_value: number }>(
    ctx.db,
    `UPDATE number_sequences SET next_value = next_value + 1 WHERE org_id = $1 AND key = $2
     RETURNING prefix, next_value - 1 AS next_value`,
    [ctx.actor.orgId, key],
  );
  if (r) return `${r.prefix}-${year}-${String(r.next_value).padStart(6, '0')}`;
  const p = prefix ?? key.toUpperCase().slice(0, 4);
  await ctx.db.query(
    `INSERT INTO number_sequences (org_id, key, prefix, next_value) VALUES ($1, $2, $3, 2)
     ON CONFLICT (org_id, key) DO UPDATE SET next_value = number_sequences.next_value + 1`,
    [ctx.actor.orgId, key, p],
  );
  const again = await one<{ prefix: string; next_value: number }>(
    ctx.db,
    'SELECT prefix, next_value - 1 AS next_value FROM number_sequences WHERE org_id = $1 AND key = $2',
    [ctx.actor.orgId, key],
  );
  return `${again.prefix}-${year}-${String(again.next_value).padStart(6, '0')}`;
}

export interface AuditOptions {
  approvalId?: string | null;
  reason?: string | null;
}

/** Append-only audit record: who, what, previous value, new value, when, related record, approval. */
export async function audit(
  ctx: Ctx,
  action: string,
  entityType: string,
  entityId: string | null,
  before: unknown,
  after: unknown,
  opts: AuditOptions = {},
): Promise<void> {
  await ctx.db.query(
    `INSERT INTO audit_logs (org_id, actor_id, action, entity_type, entity_id, before_data, after_data, approval_id, reason, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      ctx.actor.orgId,
      ctx.actor.userId,
      action,
      entityType,
      entityId,
      before === undefined || before === null ? null : JSON.stringify(diffable(before)),
      after === undefined || after === null ? null : JSON.stringify(diffable(after)),
      opts.approvalId ?? null,
      opts.reason ?? null,
      ctx.actor.ip ?? null,
    ],
  );
}

const SENSITIVE = new Set(['password_hash', 'mfa_secret_enc', 'bank_details_enc', 'secrets_enc', 'webhook_secret_enc']);
function diffable(v: unknown): unknown {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = SENSITIVE.has(k) ? '[redacted]' : val;
  return out;
}

/** Returns only the keys whose values changed (for compact audit entries). */
export function changes(before: Record<string, any>, after: Record<string, any>): { before: Record<string, any>; after: Record<string, any> } {
  const b: Record<string, any> = {};
  const a: Record<string, any> = {};
  for (const k of Object.keys(after)) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) {
      b[k] = before[k];
      a[k] = after[k];
    }
  }
  return { before: b, after: a };
}

/** Records a domain event in the transactional outbox (drives workflow automation). */
export async function emit(ctx: Ctx, type: string, entityType: string, entityId: string | null, payload: Record<string, unknown> = {}): Promise<void> {
  // id generated client-side: partner/customer contexts cannot read the outbox (no RETURNING).
  const id = randomUUID();
  await ctx.db.query(
    `INSERT INTO domain_events (id, org_id, type, entity_type, entity_id, payload, actor_id) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, ctx.actor.orgId, type, entityType, entityId, JSON.stringify(payload), ctx.actor.userId],
  );
  ctx.events.push(id);
}

export type ActivityType =
  | 'call' | 'meeting' | 'site_visit' | 'email' | 'whatsapp' | 'follow_up' | 'task' | 'approval' | 'document_upload'
  | 'stage_change' | 'payment_update' | 'inspection' | 'service_visit' | 'note' | 'system';

export async function logActivity(
  ctx: Ctx,
  entityType: string,
  entityId: string,
  type: ActivityType,
  subject: string,
  opts: { body?: string | null; metadata?: Record<string, unknown>; partnerVisible?: boolean } = {},
): Promise<void> {
  // Partner-authored entries are always visible to that partner; customer actions are
  // recorded on the internal timeline (customers have no timeline access).
  const write = (c: Ctx) =>
    c.db.query(
      `INSERT INTO activities (org_id, entity_type, entity_id, type, subject, body, status, completed_at, created_by, metadata, partner_visible)
       VALUES ($1,$2,$3,$4,$5,$6,'completed',now(),$7,$8,$9)`,
      [ctx.actor.orgId, entityType, entityId, type, subject, opts.body ?? null, ctx.actor.userId, JSON.stringify(opts.metadata ?? {}),
        ctx.actor.partnerId ? true : (opts.partnerVisible ?? false)],
    );
  if (ctx.actor.customerId) await elevated(ctx, write);
  else await write(ctx);
}

/**
 * In-app notification (always stored). External channel delivery is queued as a job and its
 * status is only marked delivered/accepted when the configured integration confirms it.
 */
export async function notify(
  ctx: Ctx,
  userIds: (string | null | undefined)[],
  type: string,
  title: string,
  opts: { body?: string; entityType?: string; entityId?: string; dedupeKey?: string } = {},
): Promise<void> {
  const unique = [...new Set(userIds.filter((u): u is string => !!u))];
  for (const userId of unique) {
    await ctx.db.query(
      `INSERT INTO notifications (org_id, user_id, type, title, body, entity_type, entity_id, dedupe_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [ctx.actor.orgId, userId, type, title, opts.body ?? null, opts.entityType ?? null, opts.entityId ?? null, opts.dedupeKey ?? null],
    );
    await ctx.db.query(
      `INSERT INTO jobs (org_id, type, payload, dedupe_key) VALUES ($1, 'deliver_notification', $2, $3) ON CONFLICT DO NOTHING`,
      [ctx.actor.orgId, JSON.stringify({ userId, type, title, body: opts.body ?? null, entityType: opts.entityType ?? null, entityId: opts.entityId ?? null }),
        opts.dedupeKey ? `notify:${userId}:${opts.dedupeKey}` : null],
    );
  }
}

/** Users holding a permission (for routing notifications/approvals). */
export async function usersWithPermission(ctx: Ctx, permission: string): Promise<string[]> {
  const r = await elevated(ctx, (c) => rows<{ id: string }>(
    c.db,
    `SELECT DISTINCT u.id FROM users u
     JOIN user_roles ur ON ur.user_id = u.id
     JOIN role_permissions rp ON rp.role_id = ur.role_id
     WHERE u.org_id = $1 AND u.status = 'active' AND rp.permission_key = $2 AND u.partner_id IS NULL AND u.customer_id IS NULL`,
    [ctx.actor.orgId, permission],
  ));
  return r.map((x) => x.id);
}

export async function getOr404<T = any>(ctx: Ctx, table: string, id: string, what?: string): Promise<T> {
  if (!/^[a-z_]+$/.test(table)) throw new Error('invalid table');
  const r = await maybeOne<T>(ctx.db, `SELECT * FROM ${table} WHERE id = $1`, [id]);
  if (!r) throw notFound(what ?? table);
  return r;
}

export async function lockOr404<T = any>(ctx: Ctx, table: string, id: string, what?: string): Promise<T> {
  if (!/^[a-z_]+$/.test(table)) throw new Error('invalid table');
  const r = await maybeOne<T>(ctx.db, `SELECT * FROM ${table} WHERE id = $1 FOR UPDATE`, [id]);
  if (!r) throw notFound(what ?? table);
  return r;
}

export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export function addDays(date: string | Date, days: number): string {
  const d = typeof date === 'string' ? new Date(`${date}T00:00:00Z`) : new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function addMonths(date: string, months: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}
