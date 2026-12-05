import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import { audit, emit, logActivity, lockOr404, nextNumber, notify, usersWithPermission } from '../lib/core.js';
import { hasPerm, type Ctx } from '../lib/ctx.js';
import { conflict, forbidden, notFound } from '../lib/errors.js';
import { parse, runList, type Router } from '../http/router.js';

export type ApprovalType =
  | 'quotation_discount' | 'quotation_approval' | 'price_exception' | 'partner_onboarding' | 'partner_assignment'
  | 'partner_tier_change' | 'project_scope_change' | 'installation_milestone' | 'inspection_exception' | 'payment_adjustment'
  | 'commission_approval' | 'commission_payout' | 'refund' | 'amc_discount' | 'lead_transfer';

export interface Approval {
  id: string;
  org_id: string;
  number: string;
  type: ApprovalType;
  entity_type: string;
  entity_id: string;
  title: string;
  requested_change: any;
  reason: string | null;
  required_permission: string;
  status: string;
  requested_by: string;
  decided_by: string | null;
  decision_comment: string | null;
  partner_id: string | null;
}

export interface ApprovalHandler {
  onApprove: (ctx: Ctx, approval: Approval) => Promise<void>;
  onReject?: (ctx: Ctx, approval: Approval) => Promise<void>;
}

const handlers = new Map<ApprovalType, ApprovalHandler>();
export function registerApprovalHandler(type: ApprovalType, handler: ApprovalHandler) {
  handlers.set(type, handler);
}

export interface ApprovalRequest {
  type: ApprovalType;
  entityType: string;
  entityId: string;
  title: string;
  requiredPermission: string;
  requestedChange?: Record<string, unknown>;
  reason?: string | null;
  thresholdInfo?: Record<string, unknown> | null;
  partnerId?: string | null;
  supportingDocumentIds?: string[];
}

export async function requestApproval(ctx: Ctx, req: ApprovalRequest): Promise<Approval> {
  if (!ctx.actor.userId) throw forbidden('System cannot request approvals');
  const number = await nextNumber(ctx, 'approval', 'APR');
  const a = await one<Approval>(
    ctx.db,
    `INSERT INTO approvals (org_id, number, type, entity_type, entity_id, title, requested_change, reason, required_permission,
       threshold_info, requested_by, partner_id, supporting_document_ids)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [
      ctx.actor.orgId, number, req.type, req.entityType, req.entityId, req.title, JSON.stringify(req.requestedChange ?? {}),
      req.reason ?? null, req.requiredPermission, req.thresholdInfo ? JSON.stringify(req.thresholdInfo) : null,
      ctx.actor.userId, req.partnerId ?? null, req.supportingDocumentIds ?? [],
    ],
  );
  await ctx.db.query(`INSERT INTO approval_history (org_id, approval_id, action, actor_id, comment) VALUES ($1,$2,'submitted',$3,$4)`, [
    ctx.actor.orgId, a.id, ctx.actor.userId, req.reason ?? null,
  ]);
  await audit(ctx, 'approval.requested', 'approval', a.id, null, { type: a.type, entity_type: a.entity_type, entity_id: a.entity_id });
  await logActivity(ctx, req.entityType, req.entityId, 'approval', `Approval requested: ${req.title}`, { metadata: { approval_id: a.id, number } });
  const approvers = (await usersWithPermission(ctx, req.requiredPermission)).filter((u) => u !== ctx.actor.userId);
  await notify(ctx, approvers, 'approval.requested', `Approval needed: ${req.title}`, { entityType: 'approval', entityId: a.id, body: req.reason ?? undefined });
  await emit(ctx, 'approval.requested', 'approval', a.id, { type: a.type, title: a.title });
  return a;
}

/** Decide an approval. Enforces authority (required permission) and segregation of duties. */
export async function decideApproval(ctx: Ctx, id: string, decision: 'approved' | 'rejected', comment: string | null): Promise<Approval> {
  const a = await lockOr404<Approval>(ctx, 'approvals', id, 'Approval');
  if (!['submitted', 'under_review'].includes(a.status)) throw conflict(`Approval is already ${a.status}`);
  if (!hasPerm(ctx, a.required_permission)) throw forbidden(`This approval requires the "${a.required_permission}" authority`);
  if (a.requested_by === ctx.actor.userId) throw forbidden('You cannot decide your own approval request');
  const updated = await one<Approval>(
    ctx.db,
    `UPDATE approvals SET status = $2, decided_by = $3, decided_at = now(), decision_comment = $4 WHERE id = $1 RETURNING *`,
    [id, decision, ctx.actor.userId, comment],
  );
  await ctx.db.query(`INSERT INTO approval_history (org_id, approval_id, action, actor_id, comment) VALUES ($1,$2,$3,$4,$5)`, [
    ctx.actor.orgId, id, decision, ctx.actor.userId, comment,
  ]);
  await audit(ctx, `approval.${decision}`, 'approval', id, { status: a.status }, { status: decision, comment }, { approvalId: id });
  const handler = handlers.get(a.type);
  if (handler) {
    if (decision === 'approved') await handler.onApprove(ctx, updated);
    else await handler.onReject?.(ctx, updated);
  }
  await logActivity(ctx, a.entity_type, a.entity_id, 'approval', `Approval ${decision}: ${a.title}`, {
    body: comment, metadata: { approval_id: id, number: a.number },
  });
  await notify(ctx, [a.requested_by], `approval.${decision}`, `${a.title} — ${decision}`, { entityType: 'approval', entityId: id, body: comment ?? undefined });
  await emit(ctx, `approval.${decision}`, 'approval', id, { type: a.type, entity_type: a.entity_type, entity_id: a.entity_id });
  return updated;
}

export async function cancelOpenApprovals(ctx: Ctx, entityType: string, entityId: string, reason: string) {
  const open = await rows<{ id: string }>(
    ctx.db,
    `UPDATE approvals SET status = 'cancelled', decision_comment = $3 WHERE entity_type = $1 AND entity_id = $2
     AND status IN ('submitted','under_review') RETURNING id`,
    [entityType, entityId, reason],
  );
  for (const o of open) {
    await ctx.db.query(`INSERT INTO approval_history (org_id, approval_id, action, actor_id, comment) VALUES ($1,$2,'cancelled',$3,$4)`, [
      ctx.actor.orgId, o.id, ctx.actor.userId, reason,
    ]);
  }
}

export function registerApprovalRoutes(r: Router) {
  r.get('/api/approvals', { perm: 'approvals.view', internal: true }, async (ctx, req) => {
    const q = req.query as Record<string, string>;
    const perms = [...ctx.actor.permissions];
    const scope = q.box === 'mine'
      ? { sql: 'a.requested_by = $1', params: [ctx.actor.userId] }
      : q.box === 'all' && hasPerm(ctx, 'audit.view')
        ? { sql: 'true', params: [] }
        : { sql: '(a.required_permission = ANY($1) AND a.requested_by <> $2) OR a.requested_by = $2', params: [perms, ctx.actor.userId] };
    const result = await runList(ctx, {
      from: 'approvals a JOIN users ru ON ru.id = a.requested_by LEFT JOIN users du ON du.id = a.decided_by',
      select: 'a.*, ru.name AS requested_by_name, du.name AS decided_by_name',
      search: ['a.number', 'a.title'],
      filters: { status: 'a.status', type: 'a.type', entity_type: 'a.entity_type', entity_id: 'a.entity_id' },
      sorts: { created_at: 'a.created_at', number: 'a.number', status: 'a.status' },
      defaultSort: 'a.created_at',
      where: [scope],
    }, q);
    result.rows = result.rows.map((a: any) => ({
      ...a,
      can_decide: hasPerm(ctx, a.required_permission) && a.requested_by !== ctx.actor.userId && ['submitted', 'under_review'].includes(a.status),
    }));
    return result;
  });

  r.get('/api/approvals/:id', { perm: 'approvals.view', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const a = await maybeOne(ctx.db, `SELECT a.*, ru.name AS requested_by_name, du.name AS decided_by_name FROM approvals a
      JOIN users ru ON ru.id = a.requested_by LEFT JOIN users du ON du.id = a.decided_by WHERE a.id = $1`, [id]);
    if (!a) throw notFound('Approval');
    const history = await rows(ctx.db, `SELECT h.*, u.name AS actor_name FROM approval_history h LEFT JOIN users u ON u.id = h.actor_id
      WHERE h.approval_id = $1 ORDER BY h.created_at`, [id]);
    const canDecide = hasPerm(ctx, a.required_permission) && a.requested_by !== ctx.actor.userId && ['submitted', 'under_review'].includes(a.status);
    return { ...a, history, can_decide: canDecide };
  });

  r.post('/api/approvals/:id/decide', { perm: 'approvals.view', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ decision: z.enum(['approved', 'rejected']), comment: z.string().max(2000).optional() }), req.body);
    if (body.decision === 'rejected' && !body.comment) throw conflict('A reason is required to reject');
    return decideApproval(ctx, id, body.decision, body.comment ?? null);
  });

  r.post('/api/approvals/:id/review', { perm: 'approvals.view', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const a = await lockOr404<Approval>(ctx, 'approvals', id, 'Approval');
    if (!hasPerm(ctx, a.required_permission)) throw forbidden();
    if (a.status !== 'submitted') throw conflict(`Approval is ${a.status}`);
    await ctx.db.query(`UPDATE approvals SET status = 'under_review', current_owner_id = $2 WHERE id = $1`, [id, ctx.actor.userId]);
    await ctx.db.query(`INSERT INTO approval_history (org_id, approval_id, action, actor_id) VALUES ($1,$2,'under_review',$3)`, [ctx.actor.orgId, id, ctx.actor.userId]);
  });

  r.post('/api/approvals/:id/cancel', { perm: 'approvals.view', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { reason } = parse(z.object({ reason: z.string().min(3).max(1000) }), req.body);
    const a = await lockOr404<Approval>(ctx, 'approvals', id, 'Approval');
    if (a.requested_by !== ctx.actor.userId && !hasPerm(ctx, 'settings.manage')) throw forbidden('Only the requester can cancel');
    if (!['submitted', 'under_review', 'draft'].includes(a.status)) throw conflict(`Approval is ${a.status}`);
    await ctx.db.query(`UPDATE approvals SET status = 'cancelled', decision_comment = $2 WHERE id = $1`, [id, reason]);
    await ctx.db.query(`INSERT INTO approval_history (org_id, approval_id, action, actor_id, comment) VALUES ($1,$2,'cancelled',$3,$4)`, [ctx.actor.orgId, id, ctx.actor.userId, reason]);
    const handler = handlers.get(a.type);
    await handler?.onReject?.(ctx, { ...a, status: 'cancelled' });
    await audit(ctx, 'approval.cancelled', 'approval', id, { status: a.status }, { status: 'cancelled' }, { reason });
  });
}
