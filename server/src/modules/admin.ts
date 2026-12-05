import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import { audit, changes, lockOr404 } from '../lib/core.js';
import { hashPassword, validatePasswordStrength } from '../lib/crypto.js';
import type { Ctx } from '../lib/ctx.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { DEFAULT_SETTINGS, getSettings } from '../lib/settings.js';
import { parse, runList, type Router } from '../http/router.js';
import { ALL_PERMISSIONS, PERMISSIONS } from '../rbac/catalog.js';

const CUSTOMER_ROLE = 'customer';
const PARTNER_ROLES = ['partner_admin', 'technician', 'service_technician'];

async function assignRoles(ctx: Ctx, userId: string, roleKeys: string[], kind: 'internal' | 'partner' | 'customer') {
  const roles = await rows(ctx.db, 'SELECT id, key FROM roles WHERE key = ANY($1)', [roleKeys]);
  if (roles.length !== new Set(roleKeys).size) throw badRequest('Unknown role');
  for (const r of roles) {
    if (kind === 'customer' && r.key !== CUSTOMER_ROLE) throw badRequest('Customer portal users can only hold the customer role');
    if (kind === 'partner' && !PARTNER_ROLES.includes(r.key)) throw badRequest('Partner users can only hold partner roles');
    if (kind === 'internal' && (r.key === CUSTOMER_ROLE || r.key === 'partner_admin')) throw badRequest('Internal users cannot hold portal roles');
  }
  await ctx.db.query('DELETE FROM user_roles WHERE user_id = $1', [userId]);
  for (const r of roles) await ctx.db.query('INSERT INTO user_roles (user_id, role_id, org_id) VALUES ($1,$2,$3)', [userId, r.id, ctx.actor.orgId]);
}

/** Validates a setting value against the shape of its default (type, array, object keys). */
export function validateSettingValue(key: string, value: unknown): string | null {
  const def = DEFAULT_SETTINGS[key];
  if (!def) return 'Unknown setting';
  const d = def.value as unknown;
  if (typeof d === 'number') return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? null : 'Must be a non-negative number';
  if (typeof d === 'boolean') return typeof value === 'boolean' ? null : 'Must be true or false';
  if (typeof d === 'string') return typeof value === 'string' ? null : 'Must be text';
  if (Array.isArray(d)) {
    if (!Array.isArray(value)) return 'Must be a list';
    if (key === 'finance.payment_template') {
      const sum = (value as any[]).reduce((s, x) => s + Number(x?.percentage ?? NaN), 0);
      if (Math.abs(sum - 100) > 0.001) return 'Payment template percentages must total 100';
      if ((value as any[]).some((x) => !x?.key || !x?.name)) return 'Every milestone needs a key and name';
    }
    return null;
  }
  if (typeof d === 'object' && d) {
    if (typeof value !== 'object' || !value || Array.isArray(value)) return 'Must be an object';
    if (key === 'partners.score_weights') {
      const sum = Object.values(value as Record<string, number>).reduce((s, n) => s + Number(n), 0);
      if (sum <= 0) return 'Weights must total more than zero';
    }
    return null;
  }
  return null;
}

export function registerAdminRoutes(r: Router) {
  // Users -----------------------------------------------------------------------------
  r.get('/api/admin/users', { perm: 'users.manage', internal: true }, async (ctx, req) => runList(ctx, {
    from: 'users u LEFT JOIN teams t ON t.id = u.team_id LEFT JOIN partners pa ON pa.id = u.partner_id LEFT JOIN customers c ON c.id = u.customer_id',
    select: `u.id, u.email, u.name, u.phone, u.status, u.partner_id, u.customer_id, u.team_id, u.mfa_enabled, u.last_login_at, u.locked_until, u.created_at,
             t.name AS team_name, pa.legal_name AS partner_name, c.name AS customer_name,
             CASE WHEN u.partner_id IS NOT NULL THEN 'partner' WHEN u.customer_id IS NOT NULL THEN 'customer' ELSE 'internal' END AS kind,
             (SELECT array_agg(r.key ORDER BY r.key) FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id) AS roles`,
    search: ['u.email', 'u.name', 'pa.legal_name', 'c.name'],
    filters: { status: 'u.status', team_id: 'u.team_id', partner_id: 'u.partner_id', customer_id: 'u.customer_id' },
    sorts: { name: 'u.name', created_at: 'u.created_at', last_login_at: 'u.last_login_at' }, defaultSort: 'u.name',
    where: (req.query as any).kind === 'internal' ? [{ sql: 'u.partner_id IS NULL AND u.customer_id IS NULL', params: [] }]
      : (req.query as any).kind === 'partner' ? [{ sql: 'u.partner_id IS NOT NULL', params: [] }]
      : (req.query as any).kind === 'customer' ? [{ sql: 'u.customer_id IS NOT NULL', params: [] }] : [],
  }, { dir: 'asc', ...(req.query as any) }));

  r.post('/api/admin/users', { perm: 'users.manage', internal: true }, async (ctx, req) => {
    const b = parse(z.object({
      email: z.string().email().max(200), name: z.string().min(2).max(200), phone: z.string().max(20).optional().nullable(), password: z.string().max(200),
      roles: z.array(z.string()).min(1).max(10), team_id: z.string().uuid().optional().nullable(), partner_id: z.string().uuid().optional().nullable(), customer_id: z.string().uuid().optional().nullable(),
    }), req.body);
    if (b.partner_id && b.customer_id) throw badRequest('A user is either a partner or a customer user, not both');
    const weak = validatePasswordStrength(b.password);
    if (weak) throw badRequest(weak);
    if (await maybeOne(ctx.db, 'SELECT 1 FROM users WHERE lower(email) = lower($1)', [b.email])) throw conflict('A user with this email already exists');
    const u = await one(ctx.db, `INSERT INTO users (org_id, email, name, phone, password_hash, team_id, partner_id, customer_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, email, name`,
      [ctx.actor.orgId, b.email.toLowerCase(), b.name, b.phone ?? null, await hashPassword(b.password), b.team_id ?? null, b.partner_id ?? null, b.customer_id ?? null]);
    await assignRoles(ctx, u.id, b.roles, b.partner_id ? 'partner' : b.customer_id ? 'customer' : 'internal');
    await audit(ctx, 'user.created', 'user', u.id, null, { email: u.email, roles: b.roles, partner_id: b.partner_id ?? null, customer_id: b.customer_id ?? null });
    return u;
  });

  r.patch('/api/admin/users/:id', { perm: 'users.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ name: z.string().min(2).max(200).optional(), phone: z.string().max(20).nullable().optional(), status: z.enum(['active', 'disabled']).optional(),
      team_id: z.string().uuid().nullable().optional(), roles: z.array(z.string()).min(1).max(10).optional(), unlock: z.boolean().optional() }), req.body);
    const before = await lockOr404<any>(ctx, 'users', id, 'User');
    if (id === ctx.actor.userId && (b.status === 'disabled' || b.roles)) throw forbidden('You cannot disable yourself or change your own roles');
    await ctx.db.query(`UPDATE users SET name = COALESCE($2, name), phone = CASE WHEN $3 THEN $4 ELSE phone END, status = COALESCE($5, status),
        team_id = CASE WHEN $6 THEN $7::uuid ELSE team_id END, failed_logins = CASE WHEN $8 THEN 0 ELSE failed_logins END, locked_until = CASE WHEN $8 THEN NULL ELSE locked_until END WHERE id = $1`,
      [id, b.name ?? null, 'phone' in b, b.phone ?? null, b.status ?? null, 'team_id' in b, b.team_id ?? null, !!b.unlock]);
    if (b.roles) await assignRoles(ctx, id, b.roles, before.partner_id ? 'partner' : before.customer_id ? 'customer' : 'internal');
    if (b.status === 'disabled') await ctx.db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [id]);
    await audit(ctx, 'user.updated', 'user', id, { status: before.status, team_id: before.team_id }, b);
    return { ok: true };
  });

  r.post('/api/admin/users/:id/reset-password', { perm: 'users.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { password } = parse(z.object({ password: z.string().max(200) }), req.body);
    const weak = validatePasswordStrength(password);
    if (weak) throw badRequest(weak);
    const res = await ctx.db.query('UPDATE users SET password_hash = $2, failed_logins = 0, locked_until = NULL WHERE id = $1', [id, await hashPassword(password)]);
    if (!res.rowCount) throw notFound('User');
    await ctx.db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [id]);
    await audit(ctx, 'user.password_reset', 'user', id, null, { by_admin: true });
  });

  // Roles & permissions ----------------------------------------------------------------------
  r.get('/api/admin/roles', { perm: ['roles.manage', 'users.manage'], internal: true }, async (ctx) => ({
    roles: await rows(ctx.db, `SELECT r.*, (SELECT array_agg(permission_key ORDER BY permission_key) FROM role_permissions rp WHERE rp.role_id = r.id) AS permissions,
      (SELECT count(*)::int FROM user_roles ur WHERE ur.role_id = r.id) AS user_count FROM roles r ORDER BY r.is_system DESC, r.name`),
    permissions: Object.entries(PERMISSIONS).map(([key, v]) => ({ key, ...v })),
  }));

  r.post('/api/admin/roles', { perm: 'roles.manage', internal: true }, async (ctx, req) => {
    const b = parse(z.object({ key: z.string().regex(/^[a-z][a-z0-9_]{2,40}$/), name: z.string().min(2).max(100), description: z.string().max(500).optional().nullable(),
      permissions: z.array(z.string()).max(200) }), req.body);
    const bad = b.permissions.filter((p) => !ALL_PERMISSIONS.includes(p));
    if (bad.length) throw badRequest(`Unknown permissions: ${bad.join(', ')}`);
    if (b.permissions.some((p) => p.startsWith('partner_portal.') || p === 'portal.customer')) throw badRequest('Portal permissions are reserved for portal roles');
    const role = await one(ctx.db, 'INSERT INTO roles (org_id, key, name, description) VALUES ($1,$2,$3,$4) RETURNING *', [ctx.actor.orgId, b.key, b.name, b.description ?? null]);
    for (const p of b.permissions) await ctx.db.query('INSERT INTO role_permissions (role_id, permission_key, org_id) VALUES ($1,$2,$3)', [role.id, p, ctx.actor.orgId]);
    await audit(ctx, 'role.created', 'role', role.id, null, b);
    return role;
  });

  r.put('/api/admin/roles/:id/permissions', { perm: 'roles.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { permissions } = parse(z.object({ permissions: z.array(z.string()).max(200) }), req.body);
    const role = await lockOr404<any>(ctx, 'roles', id, 'Role');
    if (['super_admin', 'partner_admin', 'customer', 'technician', 'service_technician'].includes(role.key)) throw forbidden('This role is fixed for security reasons');
    const bad = permissions.filter((p) => !ALL_PERMISSIONS.includes(p));
    if (bad.length) throw badRequest(`Unknown permissions: ${bad.join(', ')}`);
    if (permissions.some((p) => p.startsWith('partner_portal.') || p === 'portal.customer')) throw badRequest('Portal permissions are reserved for portal roles');
    const before = await rows(ctx.db, 'SELECT permission_key FROM role_permissions WHERE role_id = $1', [id]);
    await ctx.db.query('DELETE FROM role_permissions WHERE role_id = $1', [id]);
    for (const p of [...new Set(permissions)]) await ctx.db.query('INSERT INTO role_permissions (role_id, permission_key, org_id) VALUES ($1,$2,$3)', [id, p, ctx.actor.orgId]);
    await audit(ctx, 'role.permissions_changed', 'role', id, { permissions: before.map((x) => x.permission_key) }, { permissions });
    return { ok: true };
  });

  // Teams ---------------------------------------------------------------------------------
  r.get('/api/admin/teams', { perm: ['users.manage', 'leads.assign'], internal: true }, async (ctx) =>
    rows(ctx.db, `SELECT t.*, m.name AS manager_name, (SELECT count(*)::int FROM users u WHERE u.team_id = t.id) AS members FROM teams t LEFT JOIN users m ON m.id = t.manager_id ORDER BY t.name`));
  r.post('/api/admin/teams', { perm: 'users.manage', internal: true }, async (ctx, req) => {
    const b = parse(z.object({ name: z.string().min(2).max(100), manager_id: z.string().uuid().optional().nullable() }), req.body);
    const t = await one(ctx.db, 'INSERT INTO teams (org_id, name, manager_id) VALUES ($1,$2,$3) RETURNING *', [ctx.actor.orgId, b.name, b.manager_id ?? null]);
    await audit(ctx, 'team.created', 'team', t.id, null, b);
    return t;
  });

  // Settings (business rules) ----------------------------------------------------------------
  r.get('/api/admin/settings', { perm: 'settings.manage', internal: true }, async (ctx) => {
    const values = await getSettings(ctx.db, ctx.actor.orgId);
    const overrides = await rows(ctx.db, 'SELECT s.key, s.updated_at, u.name AS updated_by_name FROM system_settings s LEFT JOIN users u ON u.id = s.updated_by');
    return Object.entries(DEFAULT_SETTINGS).map(([key, d]) => {
      const o = overrides.find((x) => x.key === key);
      return { key, value: values[key], default: d.value, description: d.description, customised: !!o, updated_at: o?.updated_at ?? null, updated_by: o?.updated_by_name ?? null };
    });
  });

  r.put('/api/admin/settings/:key', { perm: 'settings.manage', internal: true }, async (ctx, req) => {
    const { key } = req.params as { key: string };
    const { value, reason } = parse(z.object({ value: z.any(), reason: z.string().min(3).max(500) }), req.body);
    const err = validateSettingValue(key, value);
    if (err) throw badRequest(`${key}: ${err}`);
    const before = await maybeOne(ctx.db, 'SELECT value FROM system_settings WHERE key = $1', [key]);
    await ctx.db.query(`INSERT INTO system_settings (org_id, key, value, description, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,now())
      ON CONFLICT (org_id, key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [ctx.actor.orgId, key, JSON.stringify(value), DEFAULT_SETTINGS[key].description, ctx.actor.userId]);
    await audit(ctx, 'setting.changed', 'setting', null, { key, value: before?.value ?? DEFAULT_SETTINGS[key].value }, { key, value }, { reason });
    return { key, value };
  });

  r.delete('/api/admin/settings/:key', { perm: 'settings.manage', internal: true }, async (ctx, req) => {
    const { key } = req.params as { key: string };
    if (!DEFAULT_SETTINGS[key]) throw notFound('Setting');
    const before = await maybeOne(ctx.db, 'DELETE FROM system_settings WHERE key = $1 RETURNING value', [key]);
    await audit(ctx, 'setting.reset', 'setting', null, { key, value: before?.value ?? null }, { key, value: DEFAULT_SETTINGS[key].value });
  });

  // Audit log -------------------------------------------------------------------------------
  r.get('/api/admin/audit-logs', { perm: 'audit.view', internal: true }, async (ctx, req) => runList(ctx, {
    from: 'audit_logs a LEFT JOIN users u ON u.id = a.actor_id',
    select: 'a.*, u.name AS actor_name, u.email AS actor_email',
    search: ['a.action', 'a.entity_type', 'u.name', 'a.reason'],
    filters: { entity_type: 'a.entity_type', entity_id: 'a.entity_id', actor_id: 'a.actor_id', action: 'a.action' },
    sorts: { created_at: 'a.created_at' }, ranges: { created: 'a.created_at' }, defaultSort: 'a.created_at',
  }, req.query as any));

  r.get('/api/audit/:entityType/:entityId', { perm: 'audit.view', internal: true }, async (ctx, req) => {
    const { entityType, entityId } = req.params as { entityType: string; entityId: string };
    return rows(ctx.db, `SELECT a.*, u.name AS actor_name FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id WHERE a.entity_type = $1 AND a.entity_id = $2 ORDER BY a.created_at DESC LIMIT 500`, [entityType, entityId]);
  });

  // Catalogs (stages, sources, products, spec fields, terms, licence requirements, templates) ---------------
  const catalog = <T extends z.ZodRawShape>(path: string, table: string, perm: string, shape: T, order: string) => {
    const schema = z.object(shape);
    r.get(`/api/admin/${path}`, { perm: [perm, 'settings.manage'], internal: true }, async (ctx) => rows(ctx.db, `SELECT * FROM ${table} ORDER BY ${order}`));
    r.post(`/api/admin/${path}`, { perm, internal: true }, async (ctx, req) => {
      const b = parse(schema, req.body) as Record<string, unknown>;
      const keys = Object.keys(b);
      const row = await one(ctx.db, `INSERT INTO ${table} (org_id, ${keys.join(', ')}) VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING *`, [ctx.actor.orgId, ...keys.map((k) => b[k])]);
      await audit(ctx, `${table}.created`, table, row.id ?? null, null, b);
      return row;
    });
    r.patch(`/api/admin/${path}/:id`, { perm, internal: true }, async (ctx, req) => {
      const { id } = req.params as { id: string };
      const b = parse(schema.partial(), req.body) as Record<string, unknown>;
      const keys = Object.keys(b).filter((k) => b[k] !== undefined);
      if (!keys.length) throw badRequest('Nothing to update');
      const before = await lockOr404<any>(ctx, table, id);
      const after = await one(ctx.db, `UPDATE ${table} SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING *`, [id, ...keys.map((k) => b[k])]);
      const d = changes(before, after);
      await audit(ctx, `${table}.updated`, table, id, d.before, d.after);
      return after;
    });
  };
  catalog('lead-sources', 'lead_sources', 'settings.manage', { name: z.string().min(2).max(100), active: z.boolean().default(true), sort: z.coerce.number().int().default(0) }, 'sort, name');
  catalog('lead-stages', 'lead_stages', 'settings.manage', { key: z.string().regex(/^[a-z_]{2,40}$/), name: z.string().min(2).max(100), sort: z.coerce.number().int(), active: z.boolean().default(true) }, 'sort');
  catalog('products', 'products', 'catalog.manage', {
    code: z.string().min(1).max(40), name: z.string().min(2).max(200), category: z.string().min(2).max(60), system_type: z.string().max(60).optional().nullable(),
    base_price: z.coerce.number().min(0), included_stops: z.coerce.number().int().min(1).max(200), price_per_extra_stop: z.coerce.number().min(0),
    standard_installation_cost: z.coerce.number().min(0), floor_price: z.coerce.number().min(0).optional().nullable(), active: z.boolean().default(true),
  }, 'name');
  catalog('spec-fields', 'lift_specifications', 'catalog.manage', {
    key: z.string().regex(/^[a-z_]{2,40}$/), label: z.string().min(2).max(100), field_type: z.enum(['text', 'number', 'select', 'textarea', 'boolean']),
    options: z.array(z.string().max(60)).max(50).optional().nullable(), unit: z.string().max(20).optional().nullable(), required: z.boolean().default(false),
    sort: z.coerce.number().int().default(0), active: z.boolean().default(true),
  }, 'sort');
  catalog('quotation-terms', 'quotation_terms', 'catalog.manage', { name: z.string().min(2).max(100), body: z.string().min(10).max(20000), is_default: z.boolean().default(false) }, 'name');
  catalog('licence-requirements', 'licence_requirements', 'partners.verify', {
    state: z.string().max(60).optional().nullable(), lift_category: z.string().max(60).optional().nullable(), licence_category: z.string().min(2).max(100),
    description: z.string().max(1000).optional().nullable(), mandatory: z.boolean().default(true), active: z.boolean().default(true),
  }, 'licence_category');
  catalog('templates', 'communication_templates', 'settings.manage', {
    key: z.string().regex(/^[a-z_.]{2,60}$/), channel: z.enum(['email', 'sms', 'whatsapp']), subject: z.string().max(200).optional().nullable(), body: z.string().min(2).max(4000),
  }, 'key');
}
