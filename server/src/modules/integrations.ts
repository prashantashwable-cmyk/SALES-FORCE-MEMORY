import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getAppPool, maybeOne, one, rows } from '../db/pool.js';
import { decrypt, encrypt, randomToken } from '../lib/crypto.js';
import { audit } from '../lib/core.js';
import { runInContext, systemActor, type Ctx } from '../lib/ctx.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { parse, type Router } from '../http/router.js';

/**
 * Integration adapters. An integration is only "test_passed" after a real request to the
 * provider succeeded; messages are only "accepted" when the provider acknowledged them.
 * Kinds without an adapter in this build are reported as such — never simulated.
 */
interface Adapter {
  kind: string;
  provider: string;
  label: string;
  configFields: { key: string; label: string; required: boolean }[];
  secretFields: { key: string; label: string; required: boolean }[];
  test: (cfg: Record<string, any>, sec: Record<string, any>) => Promise<{ ok: boolean; status?: number; detail: string }>;
  send?: (cfg: Record<string, any>, sec: Record<string, any>, msg: OutboundMessage) => Promise<{ ok: boolean; status?: number; reference?: string; detail: string }>;
}

export interface OutboundMessage {
  to: string;
  subject?: string;
  text: string;
  event?: Record<string, unknown>;
}

const TIMEOUT_MS = 10_000;

async function http(url: string, init: RequestInit): Promise<{ status: number; body: any }> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: ctl.signal });
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, body };
  } finally {
    clearTimeout(t);
  }
}

function assertHttpsOrLocal(url: string) {
  const u = new URL(url);
  const local = ['localhost', '127.0.0.1', '::1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) throw badRequest('Integration URLs must use HTTPS');
}

export function signWebhook(secret: string, timestamp: string, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

const ADAPTERS: Adapter[] = [
  {
    kind: 'webhook', provider: 'generic_webhook', label: 'Signed outbound webhook',
    configFields: [{ key: 'url', label: 'Endpoint URL', required: true }, { key: 'events', label: 'Event types (comma separated, blank = all)', required: false }],
    secretFields: [{ key: 'signing_secret', label: 'Signing secret', required: true }],
    test: async (cfg, sec) => {
      assertHttpsOrLocal(cfg.url);
      const body = JSON.stringify({ type: 'aiec.ping', at: new Date().toISOString() });
      const ts = String(Math.floor(Date.now() / 1000));
      const r = await http(cfg.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aiec-timestamp': ts, 'x-aiec-signature': signWebhook(sec.signing_secret, ts, body) }, body });
      return { ok: r.status >= 200 && r.status < 300, status: r.status, detail: `Endpoint answered HTTP ${r.status}` };
    },
    send: async (cfg, sec, msg) => {
      assertHttpsOrLocal(cfg.url);
      const body = JSON.stringify(msg.event ?? { text: msg.text });
      const ts = String(Math.floor(Date.now() / 1000));
      const r = await http(cfg.url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aiec-timestamp': ts, 'x-aiec-signature': signWebhook(sec.signing_secret, ts, body) }, body });
      return { ok: r.status >= 200 && r.status < 300, status: r.status, detail: `HTTP ${r.status}` };
    },
  },
  {
    kind: 'whatsapp', provider: 'meta_cloud_api', label: 'WhatsApp Business Cloud API',
    configFields: [{ key: 'phone_number_id', label: 'Phone number ID', required: true }, { key: 'api_version', label: 'Graph API version (e.g. v21.0)', required: true }],
    secretFields: [{ key: 'access_token', label: 'Permanent access token', required: true }],
    test: async (cfg, sec) => {
      const r = await http(`https://graph.facebook.com/${encodeURIComponent(cfg.api_version)}/${encodeURIComponent(cfg.phone_number_id)}`, { headers: { authorization: `Bearer ${sec.access_token}` } });
      return { ok: r.status === 200, status: r.status, detail: r.status === 200 ? `Verified number ${r.body?.display_phone_number ?? ''}` : `Graph API HTTP ${r.status}: ${JSON.stringify(r.body?.error?.message ?? r.body).slice(0, 200)}` };
    },
    send: async (cfg, sec, msg) => {
      const r = await http(`https://graph.facebook.com/${encodeURIComponent(cfg.api_version)}/${encodeURIComponent(cfg.phone_number_id)}/messages`, {
        method: 'POST', headers: { authorization: `Bearer ${sec.access_token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: msg.to.replace(/[^\d]/g, ''), type: 'text', text: { body: msg.text.slice(0, 4000) } }),
      });
      const ref = r.body?.messages?.[0]?.id;
      return { ok: r.status === 200 && !!ref, status: r.status, reference: ref, detail: ref ? 'Accepted by WhatsApp' : `HTTP ${r.status}` };
    },
  },
  {
    kind: 'email', provider: 'sendgrid', label: 'Email (SendGrid API)',
    configFields: [{ key: 'from_email', label: 'From address', required: true }, { key: 'from_name', label: 'From name', required: false }],
    secretFields: [{ key: 'api_key', label: 'API key', required: true }],
    test: async (_cfg, sec) => {
      const r = await http('https://api.sendgrid.com/v3/scopes', { headers: { authorization: `Bearer ${sec.api_key}` } });
      return { ok: r.status === 200, status: r.status, detail: r.status === 200 ? 'API key accepted' : `SendGrid HTTP ${r.status}` };
    },
    send: async (cfg, sec, msg) => {
      const r = await http('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST', headers: { authorization: `Bearer ${sec.api_key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ personalizations: [{ to: [{ email: msg.to }] }], from: { email: cfg.from_email, name: cfg.from_name || undefined }, subject: msg.subject ?? 'AIEC notification', content: [{ type: 'text/plain', value: msg.text }] }),
      });
      return { ok: r.status === 202, status: r.status, detail: r.status === 202 ? 'Accepted by SendGrid' : `HTTP ${r.status}` };
    },
  },
  {
    kind: 'payment_gateway', provider: 'razorpay', label: 'Razorpay (gateway confirmations)',
    configFields: [{ key: 'key_id', label: 'Key ID', required: true }],
    secretFields: [{ key: 'key_secret', label: 'Key secret', required: true }, { key: 'webhook_secret', label: 'Webhook secret', required: true }],
    test: async (cfg, sec) => {
      const r = await http('https://api.razorpay.com/v1/payments?count=1', { headers: { authorization: `Basic ${Buffer.from(`${cfg.key_id}:${sec.key_secret}`).toString('base64')}` } });
      return { ok: r.status === 200, status: r.status, detail: r.status === 200 ? 'Credentials accepted' : `Razorpay HTTP ${r.status}` };
    },
  },
];

export const KNOWN_KINDS = ['whatsapp', 'email', 'sms', 'push', 'payment_gateway', 'accounting', 'maps', 'esign', 'storage', 'webhook'];

function adapterFor(kind: string, provider: string) {
  return ADAPTERS.find((a) => a.kind === kind && a.provider === provider);
}

function secretsOf(row: any): Record<string, any> {
  return row.secrets_enc ? JSON.parse(decrypt(row.secrets_enc)) : {};
}

async function logCall(ctx: Ctx, integrationId: string, direction: 'outbound' | 'inbound', operation: string, success: boolean, extra: { status?: number; error?: string; request?: unknown; response?: unknown; ms?: number }) {
  await ctx.db.query(`INSERT INTO integration_logs (org_id, integration_id, direction, operation, request, response, status_code, success, error, duration_ms)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [ctx.actor.orgId, integrationId, direction, operation, extra.request ? JSON.stringify(extra.request) : null, extra.response ? JSON.stringify(extra.response) : null,
      extra.status ?? null, success, extra.error ?? null, extra.ms ?? null]);
}

/** Sends through the org's tested integration for a channel. Returns null when no usable integration exists. */
export async function sendViaChannel(ctx: Ctx, kind: string, msg: OutboundMessage): Promise<{ status: 'accepted' | 'failed' | 'not_configured'; reference?: string; error?: string; integrationId?: string }> {
  const row = await maybeOne(ctx.db, `SELECT * FROM integrations WHERE kind = $1 AND enabled AND status = 'test_passed' ORDER BY updated_at DESC LIMIT 1`, [kind]);
  if (!row) return { status: 'not_configured' };
  const ad = adapterFor(row.kind, row.provider);
  if (!ad?.send) return { status: 'not_configured' };
  const t0 = Date.now();
  try {
    const r = await ad.send(row.config, secretsOf(row), msg);
    await logCall(ctx, row.id, 'outbound', 'send', r.ok, { status: r.status, error: r.ok ? undefined : r.detail, request: { to: msg.to.replace(/.(?=.{4})/g, '•') }, ms: Date.now() - t0 });
    return r.ok ? { status: 'accepted', reference: r.reference, integrationId: row.id } : { status: 'failed', error: r.detail, integrationId: row.id };
  } catch (err: any) {
    await logCall(ctx, row.id, 'outbound', 'send', false, { error: String(err?.message ?? err), ms: Date.now() - t0 });
    return { status: 'failed', error: String(err?.message ?? err), integrationId: row.id };
  }
}

/** Forwards a domain event to every enabled, tested webhook subscribed to it. */
export async function forwardEventToWebhooks(ctx: Ctx, event: { id: string; type: string; entity_type: string; entity_id: string | null; payload: any; created_at: string }) {
  const hooks = await rows(ctx.db, `SELECT * FROM integrations WHERE kind = 'webhook' AND enabled AND status = 'test_passed'`);
  for (const h of hooks) {
    const events = String(h.config.events ?? '').split(',').map((s: string) => s.trim()).filter(Boolean);
    if (events.length && !events.includes(event.type)) continue;
    const ad = adapterFor('webhook', h.provider);
    if (!ad?.send) continue;
    const t0 = Date.now();
    try {
      const r = await ad.send(h.config, secretsOf(h), { to: h.config.url, text: event.type, event: { id: event.id, type: event.type, entity_type: event.entity_type, entity_id: event.entity_id, data: event.payload, occurred_at: event.created_at } });
      await logCall(ctx, h.id, 'outbound', `event:${event.type}`, r.ok, { status: r.status, error: r.ok ? undefined : r.detail, ms: Date.now() - t0 });
    } catch (err: any) {
      await logCall(ctx, h.id, 'outbound', `event:${event.type}`, false, { error: String(err?.message ?? err), ms: Date.now() - t0 });
    }
  }
}

function verifyRazorpaySignature(secret: string, rawBody: string, signature: string): boolean {
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature || '');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function registerIntegrationRoutes(app: FastifyInstance, r: Router) {
  r.get('/api/integrations', { perm: 'integrations.manage', internal: true }, async (ctx) => {
    const configured = await rows(ctx.db, `SELECT id, kind, provider, display_name, config, enabled, status, last_tested_at, last_test_result, created_at, updated_at,
        (secrets_enc IS NOT NULL) AS has_secrets FROM integrations ORDER BY kind, provider`);
    return {
      configured,
      available: ADAPTERS.map((a) => ({ kind: a.kind, provider: a.provider, label: a.label, config_fields: a.configFields, secret_fields: a.secretFields, can_send: !!a.send })),
      unsupported_kinds: KNOWN_KINDS.filter((k) => !ADAPTERS.some((a) => a.kind === k)),
    };
  });

  r.put('/api/integrations', { perm: 'integrations.manage', internal: true }, async (ctx, req) => {
    const b = parse(z.object({ kind: z.string(), provider: z.string(), display_name: z.string().min(2).max(100), config: z.record(z.string().max(500)).default({}),
      secrets: z.record(z.string().max(4000)).optional() }), req.body);
    const ad = adapterFor(b.kind, b.provider);
    if (!ad) throw badRequest('No adapter for this provider in this build');
    for (const f of ad.configFields) if (f.required && !b.config[f.key]) throw badRequest(`${f.label} is required`);
    if (b.config.url) assertHttpsOrLocal(b.config.url);
    const existing = await maybeOne(ctx.db, 'SELECT * FROM integrations WHERE kind = $1 AND provider = $2', [b.kind, b.provider]);
    const mergedSecrets = { ...(existing ? secretsOf(existing) : {}), ...(b.secrets ?? {}) };
    for (const f of ad.secretFields) if (f.required && !mergedSecrets[f.key]) throw badRequest(`${f.label} is required`);
    const enc = encrypt(JSON.stringify(mergedSecrets));
    // Any configuration change invalidates the previous test result.
    const row = await one(ctx.db, `INSERT INTO integrations (org_id, kind, provider, display_name, config, secrets_enc, status, enabled)
      VALUES ($1,$2,$3,$4,$5,$6,'configured',false)
      ON CONFLICT (org_id, kind, provider) DO UPDATE SET display_name = EXCLUDED.display_name, config = EXCLUDED.config, secrets_enc = EXCLUDED.secrets_enc,
        status = 'configured', enabled = false, last_test_result = NULL RETURNING id, kind, provider, status`,
      [ctx.actor.orgId, b.kind, b.provider, b.display_name, JSON.stringify(b.config), enc]);
    await audit(ctx, 'integration.configured', 'integration', row.id, null, { kind: b.kind, provider: b.provider, config: b.config, secrets_updated: Object.keys(b.secrets ?? {}) });
    return row;
  });

  r.post('/api/integrations/:id/test', { perm: 'integrations.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const row = await maybeOne(ctx.db, 'SELECT * FROM integrations WHERE id = $1 FOR UPDATE', [id]);
    if (!row) throw notFound('Integration');
    const ad = adapterFor(row.kind, row.provider);
    if (!ad) throw conflict('No adapter for this provider in this build');
    const t0 = Date.now();
    let result: { ok: boolean; status?: number; detail: string };
    try {
      result = await ad.test(row.config, secretsOf(row));
    } catch (err: any) {
      result = { ok: false, detail: `Request failed: ${String(err?.cause?.code ?? err?.message ?? err)}` };
    }
    await ctx.db.query(`UPDATE integrations SET status = $2, last_tested_at = now(), last_test_result = $3, enabled = CASE WHEN $2 = 'test_passed' THEN enabled ELSE false END WHERE id = $1`,
      [id, result.ok ? 'test_passed' : 'test_failed', result.detail]);
    await logCall(ctx, id, 'outbound', 'test', result.ok, { status: result.status, error: result.ok ? undefined : result.detail, ms: Date.now() - t0 });
    await audit(ctx, 'integration.tested', 'integration', id, { status: row.status }, { status: result.ok ? 'test_passed' : 'test_failed', detail: result.detail });
    return { ok: result.ok, detail: result.detail, status: result.ok ? 'test_passed' : 'test_failed' };
  });

  r.post('/api/integrations/:id/enable', { perm: 'integrations.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { enabled } = parse(z.object({ enabled: z.boolean() }), req.body);
    const row = await maybeOne(ctx.db, 'SELECT status FROM integrations WHERE id = $1', [id]);
    if (!row) throw notFound('Integration');
    if (enabled && row.status !== 'test_passed') throw conflict('Run a successful test before enabling this integration');
    await ctx.db.query('UPDATE integrations SET enabled = $2 WHERE id = $1', [id, enabled]);
    await audit(ctx, enabled ? 'integration.enabled' : 'integration.disabled', 'integration', id, null, { enabled });
  });

  r.post('/api/integrations/:id/webhook-secret', { perm: 'integrations.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const secret = randomToken(24);
    const res = await ctx.db.query('UPDATE integrations SET webhook_secret_enc = $2 WHERE id = $1', [id, encrypt(secret)]);
    if (!res.rowCount) throw notFound('Integration');
    await audit(ctx, 'integration.webhook_secret_rotated', 'integration', id, null, {});
    return { webhook_secret: secret, note: 'Shown once. Configure it at the provider; inbound calls are rejected unless signed with it.' };
  });

  r.get('/api/integrations/:id/logs', { perm: 'integrations.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    return rows(ctx.db, 'SELECT id, direction, operation, status_code, success, error, duration_ms, created_at FROM integration_logs WHERE integration_id = $1 ORDER BY id DESC LIMIT 200', [id]);
  });

  r.get('/api/notification-deliveries', { perm: 'integrations.manage', internal: true }, async (ctx, req) => {
    const q = req.query as { status?: string };
    return rows(ctx.db, `SELECT d.id, d.channel, d.status, d.provider_reference, d.error, d.attempts, d.created_at, n.title, u.name AS user_name
      FROM notification_deliveries d LEFT JOIN notifications n ON n.id = d.notification_id LEFT JOIN users u ON u.id = n.user_id
      WHERE ($1::text IS NULL OR d.status = $1) ORDER BY d.created_at DESC LIMIT 300`, [q.status ?? null]);
  });

  // Inbound gateway webhook. Unauthenticated by design; trust comes only from the HMAC signature.
  app.post('/api/webhooks/razorpay/:orgCode', async (req, reply) => {
    const { orgCode } = req.params as { orgCode: string };
    const raw = typeof (req as any).rawBody === 'string' ? (req as any).rawBody : JSON.stringify(req.body ?? {});
    const org = await maybeOne(getAppPool(), 'SELECT id FROM system_list_orgs() WHERE code = $1', [orgCode]);
    if (!org) return reply.code(404).send({ error: { code: 'NOT_FOUND' } });
    return runInContext(systemActor(org.id), async (ctx) => {
      const row = await maybeOne(ctx.db, `SELECT * FROM integrations WHERE kind = 'payment_gateway' AND provider = 'razorpay'`);
      const secret = row ? secretsOf(row).webhook_secret : null;
      const ok = !!secret && verifyRazorpaySignature(secret, raw, String(req.headers['x-razorpay-signature'] ?? ''));
      if (row) await logCall(ctx, row.id, 'inbound', `webhook:${(req.body as any)?.event ?? 'unknown'}`, ok, { error: ok ? undefined : 'Signature verification failed' });
      if (!ok) return reply.code(401).send({ error: { code: 'INVALID_SIGNATURE', message: 'Signature verification failed' } });
      // Gateway confirmations are logged for finance; they still go through finance verification.
      return { received: true };
    });
  });
}
