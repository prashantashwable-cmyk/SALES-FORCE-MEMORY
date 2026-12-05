import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { getAppPool, maybeOne, one } from '../db/pool.js';
import {
  decrypt, encrypt, generateTotpSecret, hashPassword, hashToken, randomToken, validatePasswordStrength, verifyPassword, verifyTotp,
} from '../lib/crypto.js';
import { audit } from '../lib/core.js';
import { runInContext, type Actor } from '../lib/ctx.js';
import { AppError, badRequest, unauthorized } from '../lib/errors.js';
import { getSetting } from '../lib/settings.js';
import { parse, type Router } from '../http/router.js';

export const SESSION_COOKIE = 'aiec_session';

interface SessionRow {
  session_id: string;
  user_id: string;
  org_id: string;
  mfa_pending: boolean;
  user_status: string;
  partner_id: string | null;
  customer_id: string | null;
  email: string;
  name: string;
  roles: string[];
  permissions: string[];
}

function tokenFrom(req: FastifyRequest): { token: string | null; viaCookie: boolean } {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return { token: auth.slice(7).trim(), viaCookie: false };
  const c = req.cookies?.[SESSION_COOKIE];
  return { token: c ?? null, viaCookie: !!c };
}

/** onRequest hook: resolves the session into an Actor. CSRF: cookie-authenticated writes need the client header. */
export async function authenticate(req: FastifyRequest): Promise<void> {
  if (!req.url.startsWith('/api/')) return;
  const { token, viaCookie } = tokenFrom(req);
  if (!token) return;
  const s = await maybeOne<SessionRow>(getAppPool(), 'SELECT * FROM auth_lookup_session($1)', [hashToken(token)]);
  if (!s || s.user_status !== 'active') return;
  if (viaCookie && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers['x-aiec-client'] !== 'web') {
    throw new AppError(403, 'CSRF', 'Missing client header for cookie-authenticated request');
  }
  req.sessionId = s.session_id;
  req.mfaPending = s.mfa_pending;
  req.actor = {
    userId: s.user_id,
    orgId: s.org_id,
    name: s.name,
    email: s.email,
    partnerId: s.partner_id,
    customerId: s.customer_id,
    roles: s.roles,
    permissions: new Set(s.permissions),
    ip: req.ip,
  };
}

function setCookie(reply: FastifyReply, token: string) {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    path: '/',
    maxAge: config.sessionTtlHours * 3600,
  });
}

const loginSchema = z.object({ email: z.string().email().max(200), password: z.string().min(1).max(200) });

export function registerAuthRoutes(app: FastifyInstance, r: Router) {
  app.post('/api/auth/login', { config: { rateLimit: { max: config.loginRateLimitPerMinute, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = parse(loginSchema, req.body);
    const u = await maybeOne<any>(getAppPool(), 'SELECT * FROM auth_lookup_user($1)', [body.email]);
    // Uniform failure message — never reveal whether the account exists.
    const fail = () => unauthorized('Invalid email or password');
    if (!u) {
      await verifyPassword(body.password, 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAA').catch(() => false);
      throw fail();
    }
    const actor: Actor = {
      userId: u.id, orgId: u.org_id, name: u.name, email: u.email, partnerId: u.partner_id, customerId: u.customer_id,
      roles: [], permissions: new Set(), ip: req.ip,
    };
    if (u.status !== 'active') throw fail();
    if (u.locked_until && new Date(u.locked_until) > new Date()) {
      throw new AppError(423, 'LOCKED', 'Account temporarily locked after repeated failed logins. Try again later.');
    }
    const ok = await verifyPassword(body.password, u.password_hash);
    if (!ok) {
      await runInContext(actor, async (ctx) => {
        const max = await getSetting<number>(ctx.db, u.org_id, 'security.max_failed_logins');
        const mins = await getSetting<number>(ctx.db, u.org_id, 'security.lockout_minutes');
        await ctx.db.query(
          `UPDATE users SET failed_logins = failed_logins + 1,
             locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + ($3 || ' minutes')::interval ELSE locked_until END
           WHERE id = $1`,
          [u.id, max, String(mins)],
        );
        await audit(ctx, 'auth.login_failed', 'user', u.id, null, { ip: req.ip });
      });
      throw fail();
    }
    const token = randomToken();
    await runInContext(actor, async (ctx) => {
      await ctx.db.query(`UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = $1`, [u.id]);
      await ctx.db.query(
        `INSERT INTO sessions (org_id, user_id, token_hash, mfa_pending, ip, user_agent, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6, now() + ($7 || ' hours')::interval)`,
        [u.org_id, u.id, hashToken(token), u.mfa_enabled, req.ip, String(req.headers['user-agent'] ?? '').slice(0, 300), String(config.sessionTtlHours)],
      );
      await audit(ctx, 'auth.login', 'user', u.id, null, { ip: req.ip, mfa_pending: u.mfa_enabled });
    });
    setCookie(reply, token);
    return { token, mfaRequired: u.mfa_enabled, expiresInHours: config.sessionTtlHours };
  });

  r.post('/api/auth/mfa/verify', { allowMfaPending: true }, async (ctx, req) => {
    const { code } = parse(z.object({ code: z.string().regex(/^\d{6}$/) }), req.body);
    const u = await one<any>(ctx.db, 'SELECT mfa_secret_enc, mfa_enabled FROM users WHERE id = $1', [ctx.actor.userId]);
    if (!u.mfa_enabled || !u.mfa_secret_enc || !verifyTotp(decrypt(u.mfa_secret_enc), code)) {
      await audit(ctx, 'auth.mfa_failed', 'user', ctx.actor.userId, null, null);
      throw unauthorized('Invalid verification code');
    }
    await ctx.db.query('UPDATE sessions SET mfa_pending = false WHERE id = $1', [req.sessionId]);
    await audit(ctx, 'auth.mfa_verified', 'user', ctx.actor.userId, null, null);
    return { ok: true };
  });

  r.post('/api/auth/logout', { allowMfaPending: true }, async (ctx, req, reply) => {
    await ctx.db.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [req.sessionId]);
    await audit(ctx, 'auth.logout', 'user', ctx.actor.userId, null, null);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  r.get('/api/auth/me', { allowMfaPending: true }, async (ctx, req) => {
    const u = await one<any>(
      ctx.db,
      `SELECT u.id, u.email, u.name, u.phone, u.mfa_enabled, u.partner_id, u.customer_id, o.name AS org_name, o.code AS org_code, o.is_demo,
              p.legal_name AS partner_name, c.name AS customer_name
       FROM users u JOIN organizations o ON o.id = u.org_id
       LEFT JOIN partners p ON p.id = u.partner_id
       LEFT JOIN customers c ON c.id = u.customer_id
       WHERE u.id = $1`,
      [ctx.actor.userId],
    );
    return {
      user: u,
      roles: ctx.actor.roles,
      permissions: [...ctx.actor.permissions].sort(),
      mfaPending: !!req.mfaPending,
      kind: ctx.actor.partnerId ? 'partner' : ctx.actor.customerId ? 'customer' : 'internal',
    };
  });

  r.post('/api/auth/change-password', {}, async (ctx, req) => {
    const body = parse(z.object({ currentPassword: z.string(), newPassword: z.string().max(200) }), req.body);
    const u = await one<any>(ctx.db, 'SELECT password_hash FROM users WHERE id = $1', [ctx.actor.userId]);
    if (!(await verifyPassword(body.currentPassword, u.password_hash))) throw badRequest('Current password is incorrect');
    const weak = validatePasswordStrength(body.newPassword);
    if (weak) throw badRequest(weak);
    await ctx.db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [ctx.actor.userId, await hashPassword(body.newPassword)]);
    // Revoke every other session after a password change.
    await ctx.db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL', [ctx.actor.userId, req.sessionId]);
    await audit(ctx, 'auth.password_changed', 'user', ctx.actor.userId, null, null);
  });

  r.post('/api/auth/mfa/setup', {}, async (ctx) => {
    const secret = generateTotpSecret();
    await ctx.db.query('UPDATE users SET mfa_secret_enc = $2 WHERE id = $1 AND mfa_enabled = false', [ctx.actor.userId, encrypt(secret)]);
    const label = encodeURIComponent(`AIEC:${ctx.actor.email}`);
    return { secret, otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=AIEC` };
  });

  r.post('/api/auth/mfa/enable', {}, async (ctx, req) => {
    const { code } = parse(z.object({ code: z.string().regex(/^\d{6}$/) }), req.body);
    const u = await one<any>(ctx.db, 'SELECT mfa_secret_enc FROM users WHERE id = $1', [ctx.actor.userId]);
    if (!u.mfa_secret_enc || !verifyTotp(decrypt(u.mfa_secret_enc), code)) throw badRequest('Invalid verification code');
    await ctx.db.query('UPDATE users SET mfa_enabled = true WHERE id = $1', [ctx.actor.userId]);
    await audit(ctx, 'auth.mfa_enabled', 'user', ctx.actor.userId, null, null);
  });

  r.post('/api/auth/mfa/disable', {}, async (ctx, req) => {
    const { code } = parse(z.object({ code: z.string().regex(/^\d{6}$/) }), req.body);
    const u = await one<any>(ctx.db, 'SELECT mfa_secret_enc, mfa_enabled FROM users WHERE id = $1', [ctx.actor.userId]);
    if (!u.mfa_enabled || !verifyTotp(decrypt(u.mfa_secret_enc), code)) throw badRequest('Invalid verification code');
    await ctx.db.query('UPDATE users SET mfa_enabled = false, mfa_secret_enc = NULL WHERE id = $1', [ctx.actor.userId]);
    await audit(ctx, 'auth.mfa_disabled', 'user', ctx.actor.userId, null, null);
  });
}
