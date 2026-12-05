import { getAppPool, maybeOne, rows } from '../db/pool.js';
import { emit, notify, today, usersWithPermission } from '../lib/core.js';
import { runInContext, setPostCommitHook, systemActor, type Ctx } from '../lib/ctx.js';
import { getSetting } from '../lib/settings.js';
import { forwardEventToWebhooks } from '../modules/integrations.js';
import { deliverNotification } from '../modules/notifications.js';
import { processEvent, resumeExecution } from '../modules/workflows.js';
import { recomputeMilestone } from '../modules/finance.js';
import { generatePmSchedules } from '../modules/maintenance.js';
import { recomputeCompliance } from '../modules/partners.js';

type JobHandler = (ctx: Ctx, payload: any) => Promise<unknown>;

const JOB_HANDLERS: Record<string, JobHandler> = {
  deliver_notification: (ctx, p) => deliverNotification(ctx, p),
  workflow_resume: (ctx, p) => resumeExecution(ctx, p.executionId, p.from),
};

/** Exponential backoff: 1, 4, 9, 16 ... minutes. */
const backoffMinutes = (attempt: number) => Math.min(60, attempt * attempt);

/** Claims due jobs and runs each in its own org-scoped transaction. Returns jobs processed. */
export async function runDueJobs(limit = 20): Promise<number> {
  const pool = getAppPool();
  const claimed = (await pool.query('SELECT * FROM system_claim_jobs($1)', [limit])).rows;
  for (const job of claimed) {
    const handler = JOB_HANDLERS[job.type];
    try {
      if (!handler) throw new Error(`No handler for job type ${job.type}`);
      if (!job.org_id) throw new Error('Job has no organization');
      await runInContext(systemActor(job.org_id), (ctx) => handler(ctx, job.payload));
      await runInContext(systemActor(job.org_id), (ctx) => ctx.db.query(`UPDATE jobs SET status = 'succeeded', finished_at = now(), last_error = NULL WHERE id = $1`, [job.id]));
    } catch (err: any) {
      const dead = job.attempts >= job.max_attempts || !handler;
      const msg = String(err?.message ?? err).slice(0, 2000);
      console.error(`[jobs] ${job.type} ${job.id} attempt ${job.attempts} failed: ${msg}`);
      if (job.org_id) {
        await runInContext(systemActor(job.org_id), (ctx) => ctx.db.query(
          `UPDATE jobs SET status = $2, last_error = $3, run_at = now() + make_interval(mins => $4), locked_at = NULL, finished_at = CASE WHEN $2 = 'dead' THEN now() END WHERE id = $1`,
          [job.id, dead ? 'dead' : 'pending', msg, backoffMinutes(job.attempts)])).catch((e) => console.error('[jobs] could not record failure', e));
      }
    }
  }
  return claimed.length;
}

/** Runs workflows and outbound webhooks for one domain event (exactly once per workflow version). */
export async function processDomainEvent(eventId: string, orgId: string) {
  await runInContext(systemActor(orgId), async (ctx) => {
    const ev = await maybeOne(ctx.db, 'SELECT * FROM domain_events WHERE id = $1', [eventId]);
    if (!ev || ev.processed_at) return;
    await processEvent(ctx, eventId);
    await forwardEventToWebhooks(ctx, ev);
  });
}

export async function processPendingEvents(limit = 100): Promise<number> {
  const pending = (await getAppPool().query('SELECT * FROM system_pending_events($1)', [limit])).rows;
  for (const ev of pending) {
    try {
      await processDomainEvent(ev.id, ev.org_id);
    } catch (err) {
      console.error(`[events] ${ev.id} failed`, err);
    }
  }
  return pending.length;
}

// ---------------------------------------------------------------------------
// Daily / periodic sweeps (idempotent: safe to run every cycle)
// ---------------------------------------------------------------------------
async function sweepQuotations(ctx: Ctx) {
  const expired = await rows(ctx.db, `UPDATE quotations SET status = 'expired' WHERE status = 'issued' AND valid_until < current_date RETURNING id, number, owner_id`);
  for (const q of expired) {
    await emit(ctx, 'quotation.expired', 'quotation', q.id, { number: q.number });
    if (q.owner_id) await notify(ctx, [q.owner_id], 'quotation.expired', `Quotation ${q.number} has expired`, { entityType: 'quotation', entityId: q.id, dedupeKey: `qexp:${q.id}` });
  }
  return expired.length;
}

async function sweepFollowUps(ctx: Ctx) {
  const overdue = await rows(ctx.db, `SELECT l.id, l.number, l.customer_name, l.owner_id FROM leads l JOIN lead_stages s ON s.key = l.stage_key AND s.org_id = l.org_id
    WHERE NOT s.is_closed AND l.archived_at IS NULL AND l.owner_id IS NOT NULL AND l.next_follow_up_at < now()`);
  for (const l of overdue) {
    await notify(ctx, [l.owner_id], 'lead.follow_up_overdue', `Follow-up overdue: ${l.number} · ${l.customer_name}`,
      { entityType: 'lead', entityId: l.id, dedupeKey: `fu:${l.id}:${today()}` });
  }
  return overdue.length;
}

async function sweepPayments(ctx: Ctx) {
  const candidates = await rows(ctx.db, `SELECT m.id, m.status, m.name, p.number, p.id AS project_id FROM payment_milestones m JOIN projects p ON p.id = m.project_id
    WHERE m.due_date IS NOT NULL AND m.status IN ('due','partially_paid') AND p.status <> 'cancelled'`);
  let n = 0;
  for (const m of candidates) {
    const status = await recomputeMilestone(ctx, m.id);
    if (status === 'overdue' && m.status !== 'overdue') {
      n++;
      await emit(ctx, 'payment_milestone.overdue', 'payment_milestone', m.id, { project_id: m.project_id, name: m.name });
      const finance = await usersWithPermission(ctx, 'finance.view');
      await notify(ctx, finance, 'payment.overdue', `Payment overdue: ${m.number} · ${m.name}`, { entityType: 'project', entityId: m.project_id, dedupeKey: `pod:${m.id}` });
    }
  }
  return n;
}

async function sweepAmc(ctx: Ctx) {
  // Reminders at each configured threshold (e.g. 60, 30, 7 days before expiry), each sent once.
  const cfg = await getSetting<number[] | number>(ctx.db, ctx.actor.orgId, 'amc.renewal_reminder_days');
  const thresholds = (Array.isArray(cfg) ? cfg : [cfg]).map(Number).filter((n) => n > 0).sort((a, b) => b - a);
  const candidates = await rows(ctx.db, `SELECT id, number, customer_id, end_date, end_date - current_date AS days_left FROM amc_contracts m WHERE status = 'active'
    AND end_date - current_date <= $1::int AND NOT EXISTS (SELECT 1 FROM amc_contracts r WHERE r.renewed_from = m.id AND r.status <> 'cancelled')`, [thresholds[0] ?? 0]);
  const managers = candidates.length ? await usersWithPermission(ctx, 'maintenance.manage') : [];
  const due: any[] = [];
  for (const m of candidates) {
    const threshold = [...thresholds].reverse().find((t) => Number(m.days_left) <= t) ?? thresholds[0];
    due.push(m);
    await emit(ctx, 'amc.renewal_due', 'amc_contract', m.id, { number: m.number, end_date: m.end_date, threshold_days: threshold });
    const cust = await rows(ctx.db, `SELECT id FROM users WHERE customer_id = $1 AND status = 'active'`, [m.customer_id]);
    // dedupe per contract and threshold: notify() ignores repeats of the same key
    await notify(ctx, [...managers, ...cust.map((c) => c.id)], 'amc.renewal_due', `AMC ${m.number} expires on ${m.end_date} (${m.days_left} days)`,
      { entityType: 'amc_contract', entityId: m.id, dedupeKey: `amcr:${m.id}:${threshold}` });
    await ctx.db.query('UPDATE amc_contracts SET renewal_reminder_sent_at = now() WHERE id = $1', [m.id]);
  }
  const expired = await rows(ctx.db, `UPDATE amc_contracts SET status = 'expired' WHERE status = 'active' AND end_date < current_date RETURNING id, number`);
  for (const m of expired) await emit(ctx, 'amc.expired', 'amc_contract', m.id, { number: m.number });
  // Rolling preventive-maintenance horizon for every active contract.
  for (const amc of await rows(ctx.db, `SELECT * FROM amc_contracts WHERE status = 'active'`)) await generatePmSchedules(ctx, amc);
  const pmOverdue = await rows(ctx.db, `UPDATE preventive_maintenance_schedules SET status = 'overdue', escalated_at = now()
    WHERE status IN ('planned','scheduled') AND due_date < current_date RETURNING id, asset_id`);
  if (pmOverdue.length) {
    await notify(ctx, managers.length ? managers : await usersWithPermission(ctx, 'maintenance.manage'), 'pm.overdue',
      `${pmOverdue.length} preventive maintenance visit(s) became overdue`, { dedupeKey: `pmo:${today()}` });
  }
  await ctx.db.query(`UPDATE warranties SET status = 'expired' WHERE status = 'active' AND end_date < current_date`);
  return { reminders: due.length, expired: expired.length, pm_overdue: pmOverdue.length };
}

async function sweepTickets(ctx: Ctx) {
  const breached = await rows(ctx.db, `UPDATE service_tickets SET escalated_at = now() WHERE escalated_at IS NULL AND status NOT IN ('resolved','customer_confirmation','closed')
    AND (target_resolution_at < now() OR (acknowledged_at IS NULL AND target_response_at < now())) RETURNING id, number, severity`);
  if (breached.length) {
    const managers = await usersWithPermission(ctx, 'tickets.manage');
    for (const t of breached) {
      await emit(ctx, 'service_ticket.sla_breached', 'service_ticket', t.id, { number: t.number, severity: t.severity });
      await notify(ctx, managers, 'ticket.sla_breached', `SLA breached: ${t.number} (${t.severity})`, { entityType: 'service_ticket', entityId: t.id, dedupeKey: `sla:${t.id}` });
    }
  }
  return breached.length;
}

async function sweepCompliance(ctx: Ctx) {
  const noticeDays = await getSetting<number>(ctx.db, ctx.actor.orgId, 'documents.expiry_notice_days');
  const docs = await rows(ctx.db, `UPDATE documents SET expiry_notified_at = now() WHERE expires_on IS NOT NULL AND expiry_notified_at IS NULL
    AND expires_on <= current_date + $1::int AND status <> 'archived' RETURNING id, number, title, expires_on, created_by`, [noticeDays]);
  for (const d of docs) {
    await emit(ctx, 'document.expiring', 'document', d.id, { expires_on: d.expires_on });
    if (d.created_by) await notify(ctx, [d.created_by], 'document.expiring', `${d.title} expires on ${d.expires_on}`, { entityType: 'document', entityId: d.id, dedupeKey: `docx:${d.id}` });
  }
  const verifiers = await usersWithPermission(ctx, 'partners.verify');
  const licences = await rows(ctx.db, `SELECT l.id, l.licence_number, l.expiry_date, l.partner_id, p.legal_name FROM partner_licences l JOIN partners p ON p.id = l.partner_id
    WHERE l.expiry_date <= current_date + $1::int AND p.stage NOT IN ('rejected')`, [noticeDays]);
  for (const l of licences) {
    const partnerUsers = await rows(ctx.db, `SELECT id FROM users WHERE partner_id = $1 AND status = 'active'`, [l.partner_id]);
    await notify(ctx, [...verifiers, ...partnerUsers.map((u) => u.id)], 'licence.expiring', `Licence ${l.licence_number} (${l.legal_name}) expires on ${l.expiry_date}`,
      { entityType: 'partner', entityId: l.partner_id, dedupeKey: `lic:${l.id}:${l.expiry_date}` });
  }
  const partners = await rows(ctx.db, `SELECT id FROM partners WHERE stage IN ('approved','active','suspended')`);
  for (const p of partners) await recomputeCompliance(ctx, p.id);
  return { documents: docs.length, licences: licences.length };
}

const SWEEPS: Record<string, (ctx: Ctx) => Promise<unknown>> = {
  quotations: sweepQuotations,
  follow_ups: sweepFollowUps,
  payments: sweepPayments,
  amc: sweepAmc,
  tickets: sweepTickets,
  compliance: sweepCompliance,
};

/** Runs every sweep for every organization; each sweep is its own transaction. */
export async function runSweeps(only?: string[]) {
  const orgs = (await getAppPool().query('SELECT * FROM system_list_orgs()')).rows;
  const results: Record<string, Record<string, unknown>> = {};
  for (const org of orgs) {
    results[org.code] = {};
    for (const [name, fn] of Object.entries(SWEEPS)) {
      if (only && !only.includes(name)) continue;
      try {
        results[org.code][name] = await runInContext(systemActor(org.id), fn);
      } catch (err: any) {
        results[org.code][name] = { error: String(err?.message ?? err) };
        console.error(`[sweep] ${org.code}/${name} failed`, err);
      }
    }
  }
  return results;
}

let timers: NodeJS.Timeout[] = [];
let busy = false;

export function startScheduler(opts: { intervalMs: number; sweepIntervalMs?: number }) {
  // Events emitted by a request are processed right after its transaction commits.
  setPostCommitHook((ids, orgId) => {
    setImmediate(async () => {
      for (const id of ids) await processDomainEvent(id, orgId).catch((e) => console.error('[events] immediate processing failed', e));
    });
  });
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await processPendingEvents();
      await runDueJobs();
    } catch (err) {
      console.error('[scheduler] tick failed', err);
    } finally {
      busy = false;
    }
  };
  timers.push(setInterval(tick, opts.intervalMs));
  const sweep = () => runSweeps().catch((e) => console.error('[scheduler] sweeps failed', e));
  timers.push(setInterval(sweep, opts.sweepIntervalMs ?? 60 * 60 * 1000));
  setTimeout(tick, 1000);
  setTimeout(sweep, 5000);
}

export function stopScheduler() {
  timers.forEach(clearInterval);
  timers = [];
  setPostCommitHook(null);
}
