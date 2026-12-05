import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import type { Ctx } from '../lib/ctx.js';
import { parse, type Router } from '../http/router.js';
import { sendViaChannel } from './integrations.js';

const CHANNELS = ['in_app', 'email', 'whatsapp', 'sms'] as const;
/** External channels attempted by default when the user has not set a preference. */
const DEFAULT_EXTERNAL = new Set(['email']);

/**
 * Background delivery of a notification to external channels (job: deliver_notification).
 * Every attempt is recorded; a channel without a tested integration is recorded as
 * "not_configured" — the message is never reported as sent.
 */
export async function deliverNotification(ctx: Ctx, payload: { userId: string; type: string; title: string; body?: string | null }) {
  const user = await maybeOne(ctx.db, 'SELECT id, email, phone, status FROM users WHERE id = $1', [payload.userId]);
  if (!user || user.status !== 'active') return { skipped: 'inactive user' };
  const prefs = await rows(ctx.db, 'SELECT channel, enabled FROM notification_preferences WHERE user_id = $1 AND notification_type IN ($2, $3)', [user.id, payload.type, '*']);
  const notification = await maybeOne(ctx.db, `SELECT id FROM notifications WHERE user_id = $1 AND type = $2 AND title = $3 ORDER BY created_at DESC LIMIT 1`, [user.id, payload.type, payload.title]);
  const results: Record<string, string> = {};
  for (const channel of ['email', 'whatsapp', 'sms'] as const) {
    const pref = prefs.find((p) => p.channel === channel);
    const enabled = pref ? pref.enabled : DEFAULT_EXTERNAL.has(channel);
    if (!enabled) continue;
    const to = channel === 'email' ? user.email : user.phone;
    if (!to) continue;
    const r = await sendViaChannel(ctx, channel, { to, subject: payload.title, text: [payload.title, payload.body].filter(Boolean).join('\n\n') });
    await ctx.db.query(`INSERT INTO notification_deliveries (org_id, notification_id, channel, recipient, status, provider_reference, error, attempts) VALUES ($1,$2,$3,$4,$5,$6,$7,1)`,
      [ctx.actor.orgId, notification?.id ?? null, channel, to.replace(/.(?=.{4})/g, '•'), r.status, r.reference ?? null, r.error ?? null]);
    results[channel] = r.status;
    if (r.status === 'failed') throw new Error(`${channel} delivery failed: ${r.error}`); // retried by the job runner
  }
  return results;
}

export function registerNotificationRoutes(r: Router) {
  r.get('/api/notifications', {}, async (ctx, req) => {
    const q = req.query as { unread?: string; limit?: string; before?: string };
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 30));
    const list = await rows(ctx.db, `SELECT * FROM notifications WHERE user_id = $1 AND ($2::boolean IS NOT TRUE OR read_at IS NULL) AND ($3::timestamptz IS NULL OR created_at < $3)
      ORDER BY created_at DESC LIMIT $4`, [ctx.actor.userId, q.unread === 'true', q.before ?? null, limit]);
    const unread = await one(ctx.db, 'SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL', [ctx.actor.userId]);
    return { rows: list, unread: unread.n };
  });

  r.post('/api/notifications/:id/read', {}, async (ctx, req) => {
    await ctx.db.query('UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND user_id = $2', [(req.params as any).id, ctx.actor.userId]);
  });

  r.post('/api/notifications/read-all', {}, async (ctx) => {
    const res = await ctx.db.query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [ctx.actor.userId]);
    return { updated: res.rowCount };
  });

  r.get('/api/notification-preferences', {}, async (ctx) => {
    const prefs = await rows(ctx.db, 'SELECT notification_type, channel, enabled FROM notification_preferences WHERE user_id = $1', [ctx.actor.userId]);
    const configured = await rows(ctx.db, `SELECT kind FROM integrations WHERE enabled AND status = 'test_passed'`).catch(() => []);
    return { preferences: prefs, channels: CHANNELS, defaults: { email: true, whatsapp: false, sms: false, in_app: true }, live_channels: configured.map((c) => c.kind) };
  });

  r.put('/api/notification-preferences', {}, async (ctx, req) => {
    const b = parse(z.object({ items: z.array(z.object({ notification_type: z.string().max(80), channel: z.enum(CHANNELS), enabled: z.boolean() })).max(200) }), req.body);
    for (const it of b.items) {
      if (it.channel === 'in_app' && !it.enabled) continue; // in-app is always kept (audit of what was notified)
      await ctx.db.query(`INSERT INTO notification_preferences (user_id, org_id, notification_type, channel, enabled) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (user_id, notification_type, channel) DO UPDATE SET enabled = EXCLUDED.enabled`, [ctx.actor.userId, ctx.actor.orgId, it.notification_type, it.channel, it.enabled]);
    }
    return { saved: b.items.length };
  });
}
