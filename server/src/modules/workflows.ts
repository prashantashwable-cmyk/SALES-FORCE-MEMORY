import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import { audit, notify, usersWithPermission } from '../lib/core.js';
import type { Ctx } from '../lib/ctx.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { parse, runList, type Router } from '../http/router.js';
import { sendViaChannel } from './integrations.js';

// ---------------------------------------------------------------------------
// Condition evaluation (pure, unit-tested)
// ---------------------------------------------------------------------------
export type Rule = { field: string; operator: string; value?: unknown };
export type Group = { op: 'and' | 'or'; rules: (Rule | Group)[] };

const OPERATORS = ['equals', 'not_equals', 'gt', 'gte', 'lt', 'lte', 'contains', 'in', 'is_empty', 'is_not_empty'] as const;

function getPath(obj: Record<string, any>, path: string): any {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

export function evaluateRule(rule: Rule, data: Record<string, any>): boolean {
  const v = getPath(data, rule.field);
  const t = rule.value;
  const num = (x: unknown) => (typeof x === 'number' ? x : Number(x));
  switch (rule.operator) {
    case 'equals': return String(v ?? '') === String(t ?? '');
    case 'not_equals': return String(v ?? '') !== String(t ?? '');
    case 'gt': return v != null && num(v) > num(t);
    case 'gte': return v != null && num(v) >= num(t);
    case 'lt': return v != null && num(v) < num(t);
    case 'lte': return v != null && num(v) <= num(t);
    case 'contains': return String(v ?? '').toLowerCase().includes(String(t ?? '').toLowerCase());
    case 'in': return Array.isArray(t) ? t.map(String).includes(String(v)) : String(t ?? '').split(',').map((s) => s.trim()).includes(String(v));
    case 'is_empty': return v == null || v === '';
    case 'is_not_empty': return !(v == null || v === '');
    default: throw new Error(`Unknown operator ${rule.operator}`);
  }
}

export function evaluateConditions(group: Group | undefined, data: Record<string, any>): boolean {
  if (!group || !group.rules?.length) return true;
  const results = group.rules.map((r) => ('rules' in r ? evaluateConditions(r as Group, data) : evaluateRule(r as Rule, data)));
  return group.op === 'or' ? results.some(Boolean) : results.every(Boolean);
}

export function renderTemplate(tpl: string, data: Record<string, any>): string {
  return String(tpl ?? '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, k) => {
    const v = getPath(data, k);
    return v == null ? '' : String(v);
  });
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
/** Fields automations may set directly. Lifecycle fields (stages, money, approvals) are never automatable. */
const UPDATABLE: Record<string, { table: string; fields: Record<string, (v: unknown) => boolean> }> = {
  lead: { table: 'leads', fields: { priority: (v) => ['low', 'medium', 'high', 'urgent'].includes(String(v)), next_follow_up_at: (v) => !Number.isNaN(Date.parse(String(v))) } },
  service_ticket: { table: 'service_tickets', fields: { severity: (v) => ['low', 'medium', 'high', 'critical'].includes(String(v)) } },
  opportunity: { table: 'opportunities', fields: { decision_status: (v) => typeof v === 'string' && v.length <= 60 } },
};

const ENTITY_LOADERS: Record<string, string> = {
  lead: `SELECT l.*, s.name AS source_name FROM leads l LEFT JOIN lead_sources s ON s.id = l.source_id WHERE l.id = $1`,
  opportunity: 'SELECT * FROM opportunities WHERE id = $1',
  quotation: `SELECT q.*, v.total, v.discount_pct FROM quotations q LEFT JOIN quotation_versions v ON v.id = q.current_version_id WHERE q.id = $1`,
  project: 'SELECT * FROM projects WHERE id = $1',
  payment: 'SELECT * FROM payments WHERE id = $1',
  payment_milestone: `SELECT m.*, p.number AS project_number, p.project_manager_id FROM payment_milestones m JOIN projects p ON p.id = m.project_id WHERE m.id = $1`,
  service_ticket: 'SELECT * FROM service_tickets WHERE id = $1',
  partner: 'SELECT id, number, legal_name, stage, tier, compliance_status, performance_score, city, state FROM partners WHERE id = $1',
  commission_entry: 'SELECT * FROM commission_entries WHERE id = $1',
  document: 'SELECT id, number, title, category, status, project_id, partner_id, expires_on FROM documents WHERE id = $1',
  approval: 'SELECT id, number, type, title, status, entity_type, entity_id, requested_by FROM approvals WHERE id = $1',
};

export const ACTION_TYPES = ['update_field', 'notify_permission', 'notify_user', 'create_task', 'send_message', 'delay'] as const;

const actionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('update_field'), field: z.string(), value: z.any() }),
  z.object({ type: z.literal('notify_permission'), permission: z.string(), title: z.string().min(1).max(200), body: z.string().max(1000).optional() }),
  z.object({ type: z.literal('notify_user'), user_field: z.string(), title: z.string().min(1).max(200), body: z.string().max(1000).optional() }),
  z.object({ type: z.literal('create_task'), subject: z.string().min(1).max(200), due_in_hours: z.coerce.number().min(0).max(24 * 90), assign_to: z.string().default('owner') }),
  z.object({ type: z.literal('send_message'), channel: z.enum(['email', 'whatsapp', 'sms']), to_field: z.string(), text: z.string().min(1).max(2000), subject: z.string().max(200).optional() }),
  z.object({ type: z.literal('delay'), hours: z.coerce.number().min(0.01).max(24 * 30) }),
]);
type Action = z.infer<typeof actionSchema>;

const ruleSchema: z.ZodType<any> = z.lazy(() => z.union([
  z.object({ field: z.string().min(1).max(80), operator: z.enum(OPERATORS), value: z.any().optional() }),
  z.object({ op: z.enum(['and', 'or']), rules: z.array(ruleSchema).max(30) }),
]));
const definitionSchema = z.object({
  name: z.string().min(3).max(200), description: z.string().max(2000).optional().nullable(), trigger_event: z.string().regex(/^[a-z_]+\.[a-z_]+$/),
  conditions: z.object({ op: z.enum(['and', 'or']), rules: z.array(ruleSchema).max(30) }).default({ op: 'and', rules: [] }),
  actions: z.array(actionSchema).min(1).max(20), active: z.boolean().default(true),
});

interface ExecCtx { ctx: Ctx; data: Record<string, any>; event: any; test: boolean; log: any[] }

function assigneeFrom(data: Record<string, any>, key: string): string | null {
  const map: Record<string, string> = { owner: 'owner_id', project_manager: 'project_manager_id', assignee: 'assigned_to', requester: 'requested_by' };
  const v = data[map[key] ?? key];
  return typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v) ? v : null;
}

async function runAction(x: ExecCtx, a: Action) {
  const { ctx, data, event } = x;
  switch (a.type) {
    case 'update_field': {
      const spec = UPDATABLE[event.entity_type];
      if (!spec || !spec.fields[a.field]) throw new Error(`Field ${event.entity_type}.${a.field} is not automatable`);
      const value = typeof a.value === 'string' ? renderTemplate(a.value, data) : a.value;
      if (!spec.fields[a.field](value)) throw new Error(`Invalid value for ${a.field}`);
      if (!x.test) {
        const before = await maybeOne(ctx.db, `SELECT ${a.field} AS v FROM ${spec.table} WHERE id = $1`, [event.entity_id]);
        await ctx.db.query(`UPDATE ${spec.table} SET ${a.field} = $2 WHERE id = $1`, [event.entity_id, value]);
        await audit(ctx, 'workflow.field_updated', event.entity_type, event.entity_id, { [a.field]: before?.v }, { [a.field]: value });
      }
      return `Set ${a.field} = ${value}`;
    }
    case 'notify_permission': {
      const users = await usersWithPermission(ctx, a.permission);
      if (!x.test) await notify(ctx, users, `workflow.${event.type}`, renderTemplate(a.title, data), { body: a.body ? renderTemplate(a.body, data) : undefined, entityType: event.entity_type, entityId: event.entity_id ?? undefined });
      return `Notified ${users.length} user(s) with ${a.permission}`;
    }
    case 'notify_user': {
      const uid = assigneeFrom(data, a.user_field);
      if (!uid) return `No user in ${a.user_field}; skipped`;
      if (!x.test) await notify(ctx, [uid], `workflow.${event.type}`, renderTemplate(a.title, data), { body: a.body ? renderTemplate(a.body, data) : undefined, entityType: event.entity_type, entityId: event.entity_id ?? undefined });
      return `Notified user ${uid}`;
    }
    case 'create_task': {
      const uid = assigneeFrom(data, a.assign_to);
      const due = new Date(Date.now() + a.due_in_hours * 3600e3).toISOString();
      const subject = renderTemplate(a.subject, data);
      if (!x.test) {
        await ctx.db.query(`INSERT INTO activities (org_id, entity_type, entity_id, type, subject, status, due_at, assigned_to, metadata) VALUES ($1,$2,$3,'task',$4,'open',$5,$6,$7)`,
          [ctx.actor.orgId, event.entity_type, event.entity_id, subject, due, uid, JSON.stringify({ workflow_event: event.id })]);
        if (uid) await notify(ctx, [uid], 'task.assigned', `Task: ${subject}`, { entityType: event.entity_type, entityId: event.entity_id ?? undefined });
      }
      return `Task "${subject}" due ${due}${uid ? ` for ${uid}` : ' (unassigned)'}`;
    }
    case 'send_message': {
      const to = String(getPath(data, a.to_field) ?? '');
      if (!to) return `No recipient in ${a.to_field}; skipped`;
      if (x.test) return `Would send ${a.channel} to ${to.replace(/.(?=.{4})/g, '•')}`;
      const r = await sendViaChannel(ctx, a.channel, { to, subject: a.subject ? renderTemplate(a.subject, data) : undefined, text: renderTemplate(a.text, data) });
      if (r.status === 'failed') throw new Error(`${a.channel} send failed: ${r.error}`);
      return r.status === 'accepted' ? `${a.channel} accepted by provider${r.reference ? ` (${r.reference})` : ''}` : `${a.channel} not configured — message NOT sent`;
    }
    case 'delay':
      return `Delay ${a.hours}h`;
  }
}

async function loadData(ctx: Ctx, event: any) {
  const sql = ENTITY_LOADERS[event.entity_type];
  const row = sql && event.entity_id ? await maybeOne(ctx.db, sql, [event.entity_id]) : null;
  return { ...(row ?? {}), ...(event.payload ?? {}), event_type: event.type };
}

/** Runs actions from `from` onward; a delay schedules the remainder as a job. */
async function runActions(x: ExecCtx, wf: any, executionId: string | null, from: number): Promise<'succeeded' | 'scheduled'> {
  const actions: Action[] = wf.actions;
  for (let i = from; i < actions.length; i++) {
    const a = actions[i];
    if (a.type === 'delay' && !x.test) {
      await x.ctx.db.query(`INSERT INTO jobs (org_id, type, payload, run_at) VALUES ($1,'workflow_resume',$2, now() + make_interval(secs => $3))`,
        [x.ctx.actor.orgId, JSON.stringify({ execution_id: executionId, from: i + 1 }), a.hours * 3600]);
      x.log.push({ action: i, type: 'delay', result: `Remaining actions scheduled in ${a.hours}h` });
      return 'scheduled';
    }
    const result = await runAction(x, a);
    x.log.push({ action: i, type: a.type, result });
  }
  return 'succeeded';
}

/** Processes one domain event against all active workflows (exactly once per workflow version). */
export async function processEvent(ctx: Ctx, eventId: string) {
  const event = await maybeOne(ctx.db, 'SELECT * FROM domain_events WHERE id = $1 FOR UPDATE SKIP LOCKED', [eventId]);
  if (!event || event.processed_at) return;
  const wfs = await rows(ctx.db, 'SELECT * FROM workflow_definitions WHERE active AND trigger_event = $1', [event.type]);
  const data = wfs.length ? await loadData(ctx, event) : {};
  for (const wf of wfs) {
    const key = `${wf.id}:${wf.version}:${event.id}`;
    const ins = await ctx.db.query(`INSERT INTO workflow_executions (org_id, workflow_id, workflow_version, event_id, idempotency_key, entity_type, entity_id, mode, status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'live','running') ON CONFLICT (idempotency_key) WHERE mode = 'live' DO NOTHING RETURNING id`,
      [ctx.actor.orgId, wf.id, wf.version, event.id, key, event.entity_type, event.entity_id]);
    if (!ins.rowCount) continue;
    const execId = ins.rows[0].id;
    await ctx.db.query('SAVEPOINT wf');
    const x: ExecCtx = { ctx, data, event, test: false, log: [] };
    try {
      const matched = evaluateConditions(wf.conditions, data);
      if (!matched) {
        await ctx.db.query(`UPDATE workflow_executions SET status = 'skipped', matched = false, finished_at = now(), log = $2 WHERE id = $1`, [execId, JSON.stringify([{ result: 'Conditions not met' }])]);
        await ctx.db.query('RELEASE SAVEPOINT wf');
        continue;
      }
      const status = await runActions(x, wf, execId, 0);
      await ctx.db.query(`UPDATE workflow_executions SET status = $2, matched = true, finished_at = CASE WHEN $2 = 'succeeded' THEN now() END, log = $3 WHERE id = $1`, [execId, status, JSON.stringify(x.log)]);
      await ctx.db.query('RELEASE SAVEPOINT wf');
    } catch (err: any) {
      await ctx.db.query('ROLLBACK TO SAVEPOINT wf');
      await ctx.db.query(`UPDATE workflow_executions SET status = 'failed', matched = true, error = $2, log = $3, finished_at = now() WHERE id = $1`,
        [execId, String(err?.message ?? err).slice(0, 2000), JSON.stringify(x.log)]);
    }
  }
  await ctx.db.query('UPDATE domain_events SET processed_at = now() WHERE id = $1', [eventId]);
}

export async function resumeExecution(ctx: Ctx, executionId: string, from: number) {
  const exe = await maybeOne(ctx.db, 'SELECT * FROM workflow_executions WHERE id = $1 FOR UPDATE', [executionId]);
  if (!exe || exe.status !== 'scheduled') return;
  const wf = await one(ctx.db, 'SELECT * FROM workflow_definitions WHERE id = $1', [exe.workflow_id]);
  const event = await one(ctx.db, 'SELECT * FROM domain_events WHERE id = $1', [exe.event_id]);
  const x: ExecCtx = { ctx, data: await loadData(ctx, event), event, test: false, log: exe.log ?? [] };
  try {
    if (!wf.active) throw new Error('Workflow was deactivated before the delayed actions ran');
    const status = await runActions(x, wf, executionId, from);
    await ctx.db.query(`UPDATE workflow_executions SET status = $2, log = $3, finished_at = CASE WHEN $2 = 'succeeded' THEN now() END WHERE id = $1`, [executionId, status, JSON.stringify(x.log)]);
  } catch (err: any) {
    await ctx.db.query(`UPDATE workflow_executions SET status = 'failed', error = $2, log = $3, finished_at = now() WHERE id = $1`, [executionId, String(err?.message ?? err), JSON.stringify(x.log)]);
  }
}

export function registerWorkflowRoutes(r: Router) {
  r.get('/api/workflows', { perm: 'workflows.manage', internal: true }, async (ctx) => rows(ctx.db, `SELECT w.*,
      (SELECT count(*)::int FROM workflow_executions e WHERE e.workflow_id = w.id AND e.mode = 'live') AS executions,
      (SELECT count(*)::int FROM workflow_executions e WHERE e.workflow_id = w.id AND e.status = 'failed') AS failures,
      (SELECT max(created_at) FROM workflow_executions e WHERE e.workflow_id = w.id) AS last_run
    FROM workflow_definitions w ORDER BY w.name`));

  r.get('/api/workflow-meta', { perm: 'workflows.manage', internal: true }, async () => ({
    operators: OPERATORS, action_types: ACTION_TYPES,
    updatable_fields: Object.fromEntries(Object.entries(UPDATABLE).map(([k, v]) => [k, Object.keys(v.fields)])),
    events: ['lead.created', 'lead.assigned', 'lead.stage_changed', 'lead.converted', 'opportunity.created', 'opportunity.stage_changed', 'quotation.created', 'quotation.submitted',
      'quotation.issued', 'quotation.accepted', 'quotation.rejected', 'quotation.expired', 'approval.requested', 'approval.approved', 'approval.rejected', 'partner.created',
      'partner.stage_changed', 'partner.assignment_requested', 'partner.assignment_accepted', 'partner.assignment_rejected', 'partner.licence_expiring', 'project.created',
      'project.status_changed', 'project.completed', 'project.issue_raised', 'milestone.submitted', 'milestone.approved', 'inspection.failed', 'inspection.passed',
      'payment_milestone.due', 'payment_milestone.overdue', 'payment.proof_submitted', 'payment.verified', 'payment.rejected', 'payment.refunded', 'commission.accrued',
      'commission.disputed', 'payout.paid', 'asset.created', 'amc.activated', 'amc.expiring', 'service_ticket.created', 'service_ticket.resolved', 'service_ticket.closed',
      'service_ticket.reopened', 'service_ticket.sla_breached', 'document.uploaded', 'document.expiring', 'lead.follow_up_overdue'],
  }));

  r.get('/api/workflows/:id', { perm: 'workflows.manage', internal: true }, async (ctx, req) => {
    const wf = await maybeOne(ctx.db, 'SELECT * FROM workflow_definitions WHERE id = $1', [(req.params as any).id]);
    if (!wf) throw notFound('Workflow');
    return wf;
  });

  r.post('/api/workflows', { perm: 'workflows.manage', internal: true }, async (ctx, req) => {
    const b = parse(definitionSchema, req.body);
    const wf = await one(ctx.db, `INSERT INTO workflow_definitions (org_id, name, description, trigger_event, conditions, actions, active, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [ctx.actor.orgId, b.name, b.description ?? null, b.trigger_event, JSON.stringify(b.conditions), JSON.stringify(b.actions), b.active, ctx.actor.userId]);
    await audit(ctx, 'workflow.created', 'workflow', wf.id, null, b);
    return wf;
  });

  // Editing creates a new version; executions record which version ran.
  r.put('/api/workflows/:id', { perm: 'workflows.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(definitionSchema, req.body);
    const before = await maybeOne(ctx.db, 'SELECT * FROM workflow_definitions WHERE id = $1 FOR UPDATE', [id]);
    if (!before) throw notFound('Workflow');
    const wf = await one(ctx.db, `UPDATE workflow_definitions SET name = $2, description = $3, trigger_event = $4, conditions = $5, actions = $6, active = $7, version = version + 1 WHERE id = $1 RETURNING *`,
      [id, b.name, b.description ?? null, b.trigger_event, JSON.stringify(b.conditions), JSON.stringify(b.actions), b.active]);
    await audit(ctx, 'workflow.updated', 'workflow', id, { version: before.version, conditions: before.conditions, actions: before.actions }, { version: wf.version, ...b });
    return wf;
  });

  r.post('/api/workflows/:id/active', { perm: 'workflows.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { active } = parse(z.object({ active: z.boolean() }), req.body);
    const res = await ctx.db.query('UPDATE workflow_definitions SET active = $2 WHERE id = $1', [id, active]);
    if (!res.rowCount) throw notFound('Workflow');
    await audit(ctx, active ? 'workflow.activated' : 'workflow.deactivated', 'workflow', id, null, { active });
  });

  // Test mode: evaluates against a sample payload or a real record, performing no writes.
  r.post('/api/workflows/:id/test', { perm: 'workflows.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const b = parse(z.object({ entity_id: z.string().uuid().optional().nullable(), payload: z.record(z.any()).default({}) }), req.body);
    const wf = await maybeOne(ctx.db, 'SELECT * FROM workflow_definitions WHERE id = $1', [id]);
    if (!wf) throw notFound('Workflow');
    const event = { id: null, type: wf.trigger_event, entity_type: wf.trigger_event.split('.')[0], entity_id: b.entity_id ?? null, payload: b.payload };
    const data = await loadData(ctx, event);
    const matched = evaluateConditions(wf.conditions, data);
    const x: ExecCtx = { ctx, data, event, test: true, log: [] };
    let error: string | null = null;
    if (matched) {
      try {
        await runActions(x, wf, null, 0);
      } catch (err: any) {
        error = String(err?.message ?? err);
      }
    }
    await ctx.db.query(`INSERT INTO workflow_executions (org_id, workflow_id, workflow_version, idempotency_key, entity_type, entity_id, mode, status, matched, log, error, finished_at)
      VALUES ($1,$2,$3,$4,$5,$6,'test',$7,$8,$9,$10,now())`,
      [ctx.actor.orgId, wf.id, wf.version, `test:${wf.id}:${Date.now()}`, event.entity_type, b.entity_id ?? null, error ? 'failed' : matched ? 'succeeded' : 'skipped', matched, JSON.stringify(x.log), error]);
    return { matched, log: x.log, error, data_preview: Object.fromEntries(Object.entries(data).slice(0, 40)) };
  });

  r.get('/api/workflow-executions', { perm: 'workflows.manage', internal: true }, async (ctx, req) => runList(ctx, {
    from: 'workflow_executions e JOIN workflow_definitions w ON w.id = e.workflow_id LEFT JOIN domain_events ev ON ev.id = e.event_id',
    select: 'e.*, w.name AS workflow_name, ev.type AS event_type',
    search: ['w.name', 'ev.type'], filters: { status: 'e.status', workflow_id: 'e.workflow_id', mode: 'e.mode' },
    sorts: { created_at: 'e.created_at' }, defaultSort: 'e.created_at',
  }, req.query as any));

  r.post('/api/workflow-executions/:id/retry', { perm: 'workflows.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const exe = await maybeOne(ctx.db, 'SELECT * FROM workflow_executions WHERE id = $1 FOR UPDATE', [id]);
    if (!exe) throw notFound('Execution');
    if (exe.status !== 'failed' || exe.mode !== 'live') throw conflict('Only failed live executions can be retried');
    const wf = await one(ctx.db, 'SELECT * FROM workflow_definitions WHERE id = $1', [exe.workflow_id]);
    const event = await maybeOne(ctx.db, 'SELECT * FROM domain_events WHERE id = $1', [exe.event_id]);
    if (!event) throw badRequest('Original event not found');
    const x: ExecCtx = { ctx, data: await loadData(ctx, event), event, test: false, log: [] };
    await ctx.db.query('SAVEPOINT wfretry');
    try {
      const status = await runActions(x, wf, id, 0);
      await ctx.db.query(`UPDATE workflow_executions SET status = $2, attempts = attempts + 1, error = NULL, log = $3, finished_at = now() WHERE id = $1`, [id, status, JSON.stringify(x.log)]);
      await ctx.db.query('RELEASE SAVEPOINT wfretry');
    } catch (err: any) {
      await ctx.db.query('ROLLBACK TO SAVEPOINT wfretry');
      await ctx.db.query(`UPDATE workflow_executions SET attempts = attempts + 1, error = $2, finished_at = now() WHERE id = $1`, [id, String(err?.message ?? err)]);
    }
    await audit(ctx, 'workflow.retried', 'workflow', wf.id, null, { execution_id: id });
    return one(ctx.db, 'SELECT * FROM workflow_executions WHERE id = $1', [id]);
  });
}
