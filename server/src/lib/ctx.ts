import type pg from 'pg';
import { getAppPool, type Queryable } from '../db/pool.js';
import { forbidden } from './errors.js';

export interface Actor {
  userId: string | null; // null only for the system scheduler
  orgId: string;
  name: string;
  email: string | null;
  partnerId: string | null;
  customerId: string | null;
  roles: string[];
  permissions: Set<string>;
  ip?: string;
  isSystem?: boolean;
}

export interface Ctx {
  db: Queryable;
  actor: Actor;
  /** ids of domain events emitted in this transaction (processed after commit) */
  events: string[];
  afterCommit: Array<() => Promise<void> | void>;
}

export function hasPerm(ctx: Ctx | Actor, ...perms: string[]): boolean {
  const a = 'actor' in ctx ? ctx.actor : ctx;
  return perms.some((p) => a.permissions.has(p));
}

export function requirePerm(ctx: Ctx, ...perms: string[]): void {
  if (!hasPerm(ctx, ...perms)) throw forbidden(`Missing permission: ${perms.join(' or ')}`);
}

export const isInternal = (ctx: Ctx) => !ctx.actor.partnerId && !ctx.actor.customerId;

export function requireInternal(ctx: Ctx): void {
  if (!isInternal(ctx)) throw forbidden('This action is restricted to AIEC staff');
}

type PostCommitHook = (eventIds: string[], orgId: string) => void;
let postCommitHook: PostCommitHook | null = null;
export function setPostCommitHook(fn: PostCommitHook | null) {
  postCommitHook = fn;
}

/**
 * Runs fn in a single database transaction with the caller's security context
 * applied (RLS: app.org_id / app.user_id / app.partner_id / app.customer_id).
 */
export async function runInContext<T>(actor: Actor, fn: (ctx: Ctx) => Promise<T>, pool: pg.Pool = getAppPool()): Promise<T> {
  const client = await pool.connect();
  const ctx: Ctx = { db: client, actor, events: [], afterCommit: [] };
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT set_config('app.org_id', $1, true), set_config('app.user_id', $2, true),
              set_config('app.partner_id', $3, true), set_config('app.customer_id', $4, true)`,
      [actor.orgId, actor.userId ?? '', actor.partnerId ?? '', actor.customerId ?? ''],
    );
    const result = await fn(ctx);
    await client.query('COMMIT');
    for (const hook of ctx.afterCommit) {
      try {
        await hook();
      } catch (err) {
        console.error('afterCommit hook failed', err);
      }
    }
    if (ctx.events.length && postCommitHook) postCommitHook([...ctx.events], actor.orgId);
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Runs trusted server-side side effects of an already-authorised partner/customer action
 * with internal visibility (e.g. writing the activity timeline, routing notifications to
 * AIEC approvers). Only call after the caller's access to the target record was verified
 * under their own RLS scope. The original scope is restored afterwards.
 */
export async function elevated<T>(ctx: Ctx, fn: (ctx: Ctx) => Promise<T>): Promise<T> {
  if (!ctx.actor.partnerId && !ctx.actor.customerId) return fn(ctx);
  await ctx.db.query(`SELECT set_config('app.partner_id', '', true), set_config('app.customer_id', '', true)`);
  try {
    return await fn({ ...ctx, actor: { ...ctx.actor, partnerId: null, customerId: null } });
  } finally {
    await ctx.db
      .query(`SELECT set_config('app.partner_id', $1, true), set_config('app.customer_id', $2, true)`, [ctx.actor.partnerId ?? '', ctx.actor.customerId ?? ''])
      .catch(() => {});
  }
}

export function systemActor(orgId: string): Actor {
  return {
    userId: null,
    orgId,
    name: 'System',
    email: null,
    partnerId: null,
    customerId: null,
    roles: ['system'],
    permissions: new Set(['*']),
    isSystem: true,
  };
}
