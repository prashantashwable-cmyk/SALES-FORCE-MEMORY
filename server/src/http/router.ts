import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, type ZodTypeAny } from 'zod';
import { runInContext, type Actor, type Ctx } from '../lib/ctx.js';
import { badRequest, forbidden, unauthorized } from '../lib/errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    actor?: Actor;
    sessionId?: string;
    mfaPending?: boolean;
  }
}

export class RawResponse {
  constructor(
    public body: Buffer | string,
    public contentType: string,
    public filename?: string,
    public inline = false,
  ) {}
}

export interface RouteOptions {
  /** Caller needs ANY of these permissions. */
  perm?: string | string[];
  /** Only AIEC internal staff (not partner or customer users). */
  internal?: boolean;
  /** No authentication required (handler gets no ctx). */
  public?: boolean;
  /** Allowed while MFA verification is pending. */
  allowMfaPending?: boolean;
  rateLimit?: { max: number; timeWindow: string };
}

export type Handler = (ctx: Ctx, req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

export function parse<S extends ZodTypeAny>(schema: S, data: unknown): z.infer<S> {
  const r = schema.safeParse(data ?? {});
  if (!r.success) {
    throw badRequest('Validation failed', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  return r.data;
}

export function createRouter(app: FastifyInstance) {
  const add = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, opts: RouteOptions, handler: Handler) => {
    app.route({
      method,
      url,
      config: opts.rateLimit ? { rateLimit: opts.rateLimit } : undefined,
      handler: async (req, reply) => {
        const actor = req.actor;
        if (!actor) throw unauthorized();
        if (req.mfaPending && !opts.allowMfaPending) throw unauthorized('Multi-factor verification required');
        if (opts.internal && (actor.partnerId || actor.customerId)) throw forbidden('This resource is restricted to AIEC staff');
        if (opts.perm) {
          const perms = Array.isArray(opts.perm) ? opts.perm : [opts.perm];
          if (!perms.some((p) => actor.permissions.has(p))) throw forbidden(`Missing permission: ${perms.join(' or ')}`);
        }
        const result = await runInContext(actor, (ctx) => handler(ctx, req, reply));
        if (reply.sent) return reply;
        if (result instanceof RawResponse) {
          reply.header('content-type', result.contentType);
          if (result.filename) {
            const safe = result.filename.replace(/[^\w.\-]+/g, '_');
            reply.header('content-disposition', `${result.inline ? 'inline' : 'attachment'}; filename="${safe}"`);
          }
          reply.header('cache-control', 'private, no-store');
          return reply.send(result.body);
        }
        return result === undefined ? { ok: true } : result;
      },
    });
  };
  return {
    get: (url: string, opts: RouteOptions, h: Handler) => add('GET', url, opts, h),
    post: (url: string, opts: RouteOptions, h: Handler) => add('POST', url, opts, h),
    put: (url: string, opts: RouteOptions, h: Handler) => add('PUT', url, opts, h),
    patch: (url: string, opts: RouteOptions, h: Handler) => add('PATCH', url, opts, h),
    delete: (url: string, opts: RouteOptions, h: Handler) => add('DELETE', url, opts, h),
  };
}

export type Router = ReturnType<typeof createRouter>;

// ---------------------------------------------------------------------------
// Shared list-query support (search, filter, sort, pagination)
// ---------------------------------------------------------------------------
export const listQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(25),
  sort: z.string().max(60).optional(),
  dir: z.enum(['asc', 'desc']).default('desc'),
});

export interface ListSpec {
  /** FROM/JOIN clause, e.g. "leads l LEFT JOIN users u ON u.id = l.owner_id" */
  from: string;
  select: string;
  /** Expressions searched with ILIKE for ?q= */
  search: string[];
  /** allowed ?filter keys → SQL expression compared with = */
  filters: Record<string, string>;
  /** allowed sort keys → SQL expression */
  sorts: Record<string, string>;
  defaultSort: string;
  /** Extra mandatory WHERE fragments (with their params) for scoping */
  where?: { sql: string; params: unknown[] }[];
  /** range filters: key_from / key_to → expression */
  ranges?: Record<string, string>;
}

export async function runList(ctx: Ctx, spec: ListSpec, query: Record<string, unknown>) {
  const base = parse(listQuerySchema, query);
  const params: unknown[] = [];
  const where: string[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  for (const w of spec.where ?? []) {
    const shift = params.length;
    params.push(...w.params);
    where.push(`(${w.sql.replace(/\$(\d+)/g, (_m, n) => `$${Number(n) + shift}`)})`);
  }
  if (base.q) {
    const term = p(`%${base.q.replace(/[%_]/g, (m) => `\\${m}`)}%`);
    where.push(`(${spec.search.map((s) => `${s} ILIKE ${term}`).join(' OR ')})`);
  }
  for (const [key, expr] of Object.entries(spec.filters)) {
    const v = query[key];
    if (v === undefined || v === '' || v === null) continue;
    if (v === '__null') where.push(`${expr} IS NULL`);
    else if (typeof v === 'string' && v.includes(',')) where.push(`${expr}::text = ANY(${p(v.split(','))})`);
    else where.push(`${expr}::text = ${p(String(v))}`);
  }
  for (const [key, expr] of Object.entries(spec.ranges ?? {})) {
    const from = query[`${key}_from`];
    const to = query[`${key}_to`];
    if (typeof from === 'string' && from) where.push(`${expr} >= ${p(from)}`);
    if (typeof to === 'string' && to) where.push(`${expr} < (${p(to)}::date + 1)`);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sortExpr = (base.sort && spec.sorts[base.sort]) || spec.defaultSort;
  const dir = base.dir === 'asc' ? 'ASC' : 'DESC';
  const countRes = await ctx.db.query(`SELECT count(*)::int AS n FROM ${spec.from} ${whereSql}`, params as any[]);
  const offset = (base.page - 1) * base.pageSize;
  const dataRes = await ctx.db.query(
    `SELECT ${spec.select} FROM ${spec.from} ${whereSql} ORDER BY ${sortExpr} ${dir} NULLS LAST LIMIT ${base.pageSize} OFFSET ${offset}`,
    params as any[],
  );
  return { rows: dataRes.rows, total: countRes.rows[0].n as number, page: base.page, pageSize: base.pageSize };
}
