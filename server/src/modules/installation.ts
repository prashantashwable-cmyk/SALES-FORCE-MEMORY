import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { maybeOne, one, rows } from '../db/pool.js';
import { assertEntityAccess } from '../lib/access.js';
import { audit, emit, lockOr404, logActivity, notify, today, usersWithPermission } from '../lib/core.js';
import { elevated, hasPerm, requirePerm, type Ctx } from '../lib/ctx.js';
import { badRequest, conflict, forbidden, notFound, ruleViolation } from '../lib/errors.js';
import { parse, type Router } from '../http/router.js';
import { registerApprovalHandler, requestApproval, type Approval } from './approvals.js';
import { signedFileUrl } from './documents.js';
import { triggerPaymentMilestones } from './finance.js';
import { projectGuards, setProjectStatus } from './projects.js';

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const ACTIVE_STATUSES = ['project_planning', 'technical_approval', 'site_readiness_pending', 'material_planning', 'material_procurement',
  'installation_scheduled', 'installation_in_progress', 'quality_inspection', 'rectification', 'commissioning', 'customer_handover'];
const RECTIFIABLE = ['installation_scheduled', 'installation_in_progress', 'quality_inspection', 'commissioning', 'customer_handover'];

/** Field users must be staffed on the project; partner admins/internal managers see all of theirs. */
async function assertFieldAccess(ctx: Ctx, projectId: string) {
  await assertEntityAccess(ctx, 'project', projectId);
  const p = await one(ctx.db, 'SELECT id, status, partner_id, number, project_manager_id FROM projects WHERE id = $1', [projectId]);
  if (!ACTIVE_STATUSES.includes(p.status)) throw conflict(`Field work is not open while the project is ${p.status}`);
  return p;
}

async function milestoneWithProject(ctx: Ctx, milestoneId: string, lock = true) {
  const m = lock ? await lockOr404<any>(ctx, 'project_milestones', milestoneId, 'Milestone') : await one(ctx.db, 'SELECT * FROM project_milestones WHERE id = $1', [milestoneId]);
  const p = await assertFieldAccess(ctx, m.project_id);
  return { m, p };
}

export async function startMilestone(ctx: Ctx, milestoneId: string) {
  requirePerm(ctx, 'installation.execute', 'projects.manage');
  const { m, p } = await milestoneWithProject(ctx, milestoneId);
  if (!['pending', 'scheduled', 'rejected', 'blocked'].includes(m.status)) throw conflict(`Milestone is ${m.status}`);
  if (m.phase !== 'installation' || !['site_inspection', 'site_readiness', 'material_delivery', 'material_inspection'].includes(m.key)) {
    // Physical installation requires a partner on the project.
    if (!p.partner_id) throw ruleViolation('A licensed partner must accept the project before installation work starts');
  }
  await ctx.db.query(`UPDATE project_milestones SET status = 'in_progress', actual_start = COALESCE(actual_start, current_date), rejection_reason = NULL WHERE id = $1`, [milestoneId]);
  await audit(ctx, 'milestone.started', 'project', p.id, { milestone: m.key, status: m.status }, { status: 'in_progress' });
  await logActivity(ctx, 'project', p.id, 'stage_change', `Started: ${m.name}`, { partnerVisible: true });
  if (p.status === 'installation_scheduled' && m.phase === 'installation') {
    await elevated(ctx, (e) => setProjectStatus(e, p.id, 'installation_in_progress', `Work started on ${m.name}`));
  }
}

export async function submitMilestone(ctx: Ctx, milestoneId: string, notes?: string | null) {
  requirePerm(ctx, 'installation.execute', 'projects.manage');
  const { m, p } = await milestoneWithProject(ctx, milestoneId);
  if (m.status !== 'in_progress') throw conflict('Only in-progress milestones can be submitted');
  const openChecks = await one(ctx.db, 'SELECT count(*)::int AS n FROM installation_checklists WHERE milestone_id = $1 AND required AND NOT checked', [milestoneId]);
  const photos = await one(ctx.db, `SELECT count(*)::int AS n FROM installation_evidence WHERE milestone_id = $1 AND kind = 'photo' AND removed_at IS NULL`, [milestoneId]);
  const unmet: string[] = [];
  if (openChecks.n) unmet.push(`${openChecks.n} required checklist item(s) not completed`);
  if (photos.n < m.min_photos) unmet.push(`At least ${m.min_photos} photo(s) required (${photos.n} uploaded)`);
  if (unmet.length) throw ruleViolation('Milestone cannot be submitted', { unmet });
  await ctx.db.query(`UPDATE project_milestones SET status = 'submitted', submitted_by = $2, submitted_at = now() WHERE id = $1`, [milestoneId, ctx.actor.userId]);
  await audit(ctx, 'milestone.submitted', 'project', p.id, { milestone: m.key }, { status: 'submitted', photos: photos.n, notes: notes ?? null });
  await logActivity(ctx, 'project', p.id, 'stage_change', `Submitted for approval: ${m.name}`, { body: notes ?? null, partnerVisible: true });
  const approvers = await usersWithPermission(ctx, 'installation.approve_milestone');
  const reviewers = m.requires_inspection ? [...approvers, ...(await usersWithPermission(ctx, 'inspections.perform'))] : approvers;
  await notify(ctx, [...new Set(reviewers)].filter((u) => u !== ctx.actor.userId), 'milestone.submitted', `${p.number}: ${m.name} submitted for approval`, { entityType: 'project', entityId: p.id });
  await emit(ctx, 'milestone.submitted', 'project', p.id, { milestone: m.key, project_number: p.number, name: m.name });
}

export async function approveMilestone(ctx: Ctx, milestoneId: string, decision: 'approved' | 'rejected', reason?: string | null) {
  requirePerm(ctx, 'installation.approve_milestone');
  if (ctx.actor.partnerId || ctx.actor.customerId) throw forbidden('Milestones are approved by AIEC');
  const { m, p } = await milestoneWithProject(ctx, milestoneId);
  if (m.status !== 'submitted') throw conflict('Only submitted milestones can be approved or rejected');
  if (m.submitted_by === ctx.actor.userId) throw forbidden('You cannot approve a milestone you submitted');
  if (decision === 'rejected') {
    if (!reason) throw badRequest('A rejection reason is required');
    await ctx.db.query(`UPDATE project_milestones SET status = 'rejected', rejection_reason = $2 WHERE id = $1`, [milestoneId, reason]);
    await audit(ctx, 'milestone.rejected', 'project', p.id, { milestone: m.key }, { status: 'rejected', reason });
    await logActivity(ctx, 'project', p.id, 'approval', `Rework required: ${m.name}`, { body: reason, partnerVisible: true });
    await notify(ctx, [m.submitted_by], 'milestone.rejected', `${p.number}: ${m.name} needs rework`, { entityType: 'project', entityId: p.id, body: reason });
    return;
  }
  // Every mandatory checkpoint on this milestone must have passed (latest attempt).
  const pendingInsp = await rows(ctx.db, `SELECT title, result FROM inspections i WHERE milestone_id = $1 AND is_mandatory
      AND NOT EXISTS (SELECT 1 FROM inspections r WHERE r.reinspection_of = i.id) AND result <> 'passed'`, [milestoneId]);
  if (pendingInsp.length) throw ruleViolation('Mandatory inspection checkpoints must pass before approval', { unmet: pendingInsp.map((i) => `${i.title}: ${i.result}`) });
  const optionalPending = await one(ctx.db, `SELECT count(*)::int AS n FROM inspections i WHERE milestone_id = $1 AND NOT is_mandatory AND result = 'pending'
      AND NOT EXISTS (SELECT 1 FROM inspections r WHERE r.reinspection_of = i.id)`, [milestoneId]);
  if (optionalPending.n) throw ruleViolation(`${optionalPending.n} optional checkpoint(s) still pending — record or waive them through an approved exception`);
  await ctx.db.query(`UPDATE project_milestones SET status = 'approved', approved_by = $2, approved_at = now(), completed_at = now() WHERE id = $1`, [milestoneId, ctx.actor.userId]);
  await ctx.db.query(`UPDATE project_tasks SET status = 'done', completed_at = now() WHERE milestone_id = $1 AND status IN ('open','in_progress')`, [milestoneId]);
  await audit(ctx, 'milestone.approved', 'project', p.id, { milestone: m.key, status: 'submitted' }, { status: 'approved' });
  await logActivity(ctx, 'project', p.id, 'approval', `Approved: ${m.name}`, { partnerVisible: true });
  await notify(ctx, [m.submitted_by, p.project_manager_id], 'milestone.approved', `${p.number}: ${m.name} approved`, { entityType: 'project', entityId: p.id });
  await emit(ctx, 'milestone.approved', 'project', p.id, { milestone: m.key, project_number: p.number, name: m.name });
  await triggerPaymentMilestones(ctx, p.id, 'installation_milestone', m.key);
  // Automatic progression once the whole installation phase is approved.
  if (p.status === 'installation_in_progress') {
    const fresh = await one(ctx.db, 'SELECT * FROM projects WHERE id = $1', [p.id]);
    if ((await projectGuards(ctx, fresh, 'quality_inspection')).length === 0) await setProjectStatus(ctx, p.id, 'quality_inspection', 'All installation milestones approved');
  }
}

export async function recordInspection(ctx: Ctx, inspectionId: string, input: { result: 'passed' | 'failed'; remarks?: string | null; defects?: { classification: string; description: string }[]; evidence_file_ids?: string[] }) {
  requirePerm(ctx, 'inspections.perform');
  if (ctx.actor.partnerId || ctx.actor.customerId) throw forbidden('Inspections are performed by AIEC quality inspectors');
  const insp = await lockOr404<any>(ctx, 'inspections', inspectionId, 'Inspection');
  const p = await lockOr404<any>(ctx, 'projects', insp.project_id, 'Project');
  if (insp.result !== 'pending') throw conflict(`Inspection already recorded as ${insp.result}`);
  if (!ACTIVE_STATUSES.includes(p.status)) throw conflict(`Project is ${p.status}`);
  if (insp.milestone_id) {
    const ms = await one(ctx.db, 'SELECT status, submitted_by FROM project_milestones WHERE id = $1', [insp.milestone_id]);
    if (!['in_progress', 'submitted', 'approved'].includes(ms.status)) throw conflict('The related milestone has not started yet');
    if (ms.submitted_by === ctx.actor.userId) throw forbidden('Inspector must be independent of the person who submitted the work');
  }
  if (input.result === 'failed') {
    if (!input.remarks) throw badRequest('Remarks are required for a failed inspection');
    if (!input.defects?.length) throw badRequest('Record at least one defect for a failed inspection');
  }
  await ctx.db.query(`UPDATE inspections SET result = $2, remarks = $3, inspector_id = $4, inspected_at = now() WHERE id = $1`,
    [inspectionId, input.result, input.remarks ?? null, ctx.actor.userId]);
  for (const fileId of input.evidence_file_ids ?? []) {
    await ctx.db.query(`INSERT INTO installation_evidence (org_id, project_id, milestone_id, file_id, kind, purpose, caption, uploaded_by, captured_at)
      VALUES ($1,$2,$3,$4,'photo','inspection',$5,$6,now())`, [ctx.actor.orgId, p.id, insp.milestone_id, fileId, `Inspection: ${insp.title}`, ctx.actor.userId]);
  }
  await audit(ctx, `inspection.${input.result}`, 'project', p.id, { checkpoint: insp.checkpoint_key, result: 'pending' }, { result: input.result, remarks: input.remarks ?? null, attempt: insp.attempt });
  if (input.result === 'failed') {
    for (const d of input.defects ?? []) {
      await ctx.db.query(`INSERT INTO defects (org_id, project_id, inspection_id, classification, description, created_by) VALUES ($1,$2,$3,$4,$5,$6)`,
        [ctx.actor.orgId, p.id, inspectionId, d.classification, d.description, ctx.actor.userId]);
    }
    if (insp.milestone_id) {
      await ctx.db.query(`UPDATE project_milestones SET status = 'rejected', rejection_reason = $2 WHERE id = $1 AND status IN ('submitted','in_progress')`,
        [insp.milestone_id, `Inspection failed: ${insp.title}`]);
    }
    if (RECTIFIABLE.includes(p.status)) {
      await ctx.db.query('UPDATE projects SET resume_status = $2 WHERE id = $1', [p.id, p.status]);
      await setProjectStatus(ctx, p.id, 'rectification', `Inspection failed: ${insp.title}`);
    }
    await logActivity(ctx, 'project', p.id, 'inspection', `Inspection failed: ${insp.title}`, { body: input.remarks ?? null, partnerVisible: true });
    const partnerUsers = p.partner_id ? await rows(ctx.db, `SELECT id FROM users WHERE partner_id = $1 AND status = 'active'`, [p.partner_id]) : [];
    await notify(ctx, [p.project_manager_id, ...partnerUsers.map((u) => u.id)], 'inspection.failed', `${p.number}: inspection failed — ${insp.title}`, { entityType: 'project', entityId: p.id, body: input.remarks ?? undefined });
    await emit(ctx, 'inspection.failed', 'project', p.id, { title: insp.title, project_number: p.number, checkpoint: insp.checkpoint_key, defects: input.defects?.length ?? 0 });
  } else {
    // A passing re-inspection closes the defects raised in earlier attempts of this checkpoint.
    if (insp.reinspection_of) {
      await ctx.db.query(`WITH RECURSIVE chain AS (SELECT id, reinspection_of FROM inspections WHERE id = $1
          UNION ALL SELECT i.id, i.reinspection_of FROM inspections i JOIN chain c ON i.id = c.reinspection_of)
        UPDATE defects SET status = 'closed', closed_at = now() WHERE inspection_id IN (SELECT id FROM chain) AND status <> 'closed'`, [inspectionId]);
      await ctx.db.query(`UPDATE corrective_actions SET status = 'verified' WHERE status = 'done' AND defect_id IN (SELECT id FROM defects WHERE project_id = $1 AND status = 'closed')`, [p.id]);
    }
    await logActivity(ctx, 'project', p.id, 'inspection', `Inspection passed: ${insp.title}`, { body: input.remarks ?? null, partnerVisible: true });
    await emit(ctx, 'inspection.passed', 'project', p.id, { title: insp.title, project_number: p.number, checkpoint: insp.checkpoint_key });
    await maybeLeaveRectification(ctx, p.id);
  }
  return one(ctx.db, 'SELECT * FROM inspections WHERE id = $1', [inspectionId]);
}

/** Returns a project from rectification to where it was once all defects are closed and checkpoints re-passed. */
async function maybeLeaveRectification(ctx: Ctx, projectId: string) {
  const p = await one(ctx.db, 'SELECT * FROM projects WHERE id = $1', [projectId]);
  if (p.status !== 'rectification') return;
  const open = await one(ctx.db, `SELECT count(*)::int AS n FROM defects WHERE project_id = $1 AND status NOT IN ('verified','closed')`, [projectId]);
  const failedLatest = await one(ctx.db, `SELECT count(*)::int AS n FROM inspections i WHERE project_id = $1 AND result = 'failed'
    AND NOT EXISTS (SELECT 1 FROM inspections r WHERE r.reinspection_of = i.id AND r.result = 'passed')`, [projectId]);
  if (open.n === 0 && failedLatest.n === 0) {
    const target = p.resume_status ?? 'quality_inspection';
    await ctx.db.query('UPDATE projects SET resume_status = NULL WHERE id = $1', [projectId]);
    await setProjectStatus(ctx, projectId, target, 'Defects closed and re-inspection passed');
  }
}

registerApprovalHandler('inspection_exception', {
  onApprove: async (ctx, a: Approval) => {
    const insp = await lockOr404<any>(ctx, 'inspections', a.entity_id, 'Inspection');
    if (insp.is_mandatory) throw ruleViolation('Mandatory checkpoints can never be waived');
    if (insp.result !== 'pending') throw conflict(`Inspection is already ${insp.result}`);
    await ctx.db.query(`UPDATE inspections SET result = 'waived', remarks = $2, inspected_at = now(), waiver_approval_id = $3 WHERE id = $1`, [insp.id, a.reason, a.id]);
    await audit(ctx, 'inspection.waived', 'project', insp.project_id, { result: 'pending' }, { result: 'waived', checkpoint: insp.checkpoint_key }, { approvalId: a.id });
    await logActivity(ctx, 'project', insp.project_id, 'inspection', `Optional checkpoint waived: ${insp.title}`, { body: a.reason, partnerVisible: true });
  },
});

export function registerInstallationRoutes(_app: FastifyInstance, r: Router) {
  // Field worklist for technicians, partner admins and inspectors.
  r.get('/api/my-work', { perm: ['installation.execute', 'inspections.perform', 'projects.manage', 'installation.approve_milestone'] }, async (ctx) => {
    const uid = ctx.actor.userId;
    const staffed = hasPerm(ctx, 'projects.view_all') || hasPerm(ctx, 'partner_portal.access')
      ? `p.status NOT IN ('project_completed','cancelled')`
      : `p.status NOT IN ('project_completed','cancelled') AND (p.id IN (SELECT project_id FROM project_team WHERE user_id = $1) OR p.project_manager_id = $1)`;
    const params = staffed.includes('$1') ? [uid] : [];
    const projects = await rows(ctx.db, `SELECT p.id, p.number, p.name, p.status, p.city, p.site_address, p.target_completion,
        (SELECT json_agg(json_build_object('id', m.id, 'name', m.name, 'status', m.status, 'planned_end', m.planned_end) ORDER BY m.sequence)
           FROM project_milestones m WHERE m.project_id = p.id AND m.status IN ('in_progress','rejected','scheduled','pending','blocked')) AS open_milestones
      FROM projects p WHERE ${staffed} ORDER BY p.target_completion NULLS LAST LIMIT 100`, params);
    const submitted = hasPerm(ctx, 'installation.approve_milestone') && !ctx.actor.partnerId
      ? await rows(ctx.db, `SELECT m.id, m.name, m.submitted_at, m.requires_inspection, p.id AS project_id, p.number AS project_number, u.name AS submitted_by_name
          FROM project_milestones m JOIN projects p ON p.id = m.project_id LEFT JOIN users u ON u.id = m.submitted_by
          WHERE m.status = 'submitted' ORDER BY m.submitted_at LIMIT 100`) : [];
    const inspections = hasPerm(ctx, 'inspections.perform') && !ctx.actor.partnerId
      ? await rows(ctx.db, `SELECT i.id, i.title, i.due_date, i.attempt, i.is_mandatory, p.id AS project_id, p.number AS project_number, m.name AS milestone_name, m.status AS milestone_status
          FROM inspections i JOIN projects p ON p.id = i.project_id LEFT JOIN project_milestones m ON m.id = i.milestone_id
          WHERE i.result = 'pending' AND m.status IN ('in_progress','submitted') AND p.status NOT IN ('project_completed','cancelled')
          ORDER BY i.due_date NULLS LAST LIMIT 100`) : [];
    const actions = await rows(ctx.db, `SELECT ca.*, d.description AS defect, d.classification, p.number AS project_number, p.id AS project_id
      FROM corrective_actions ca JOIN defects d ON d.id = ca.defect_id JOIN projects p ON p.id = d.project_id
      WHERE ca.status = 'open' AND (ca.responsible_id = $1 OR $2::boolean) ORDER BY ca.due_date NULLS LAST LIMIT 100`, [uid, hasPerm(ctx, 'partner_portal.manage_team') || hasPerm(ctx, 'projects.manage')]);
    const tasks = await rows(ctx.db, `SELECT t.*, p.number AS project_number FROM project_tasks t JOIN projects p ON p.id = t.project_id
      WHERE t.assigned_to = $1 AND t.status IN ('open','in_progress','blocked') ORDER BY t.due_date NULLS LAST LIMIT 100`, [uid]);
    return { projects, submitted, inspections, corrective_actions: actions, tasks };
  });

  r.post('/api/milestones/:id/start', { perm: ['installation.execute', 'projects.manage'] }, async (ctx, req) => {
    await startMilestone(ctx, (req.params as any).id);
    return { ok: true };
  });

  r.post('/api/milestones/:id/schedule', { perm: ['projects.manage', 'partner_portal.manage_team'] }, async (ctx, req) => {
    const body = parse(z.object({ planned_start: DATE, planned_end: DATE }), req.body);
    if (body.planned_end < body.planned_start) throw badRequest('End must be after start');
    const { m, p } = await milestoneWithProject(ctx, (req.params as any).id);
    if (['submitted', 'approved'].includes(m.status)) throw conflict(`Milestone is ${m.status}`);
    await ctx.db.query(`UPDATE project_milestones SET planned_start = $2, planned_end = $3, status = CASE WHEN status = 'pending' THEN 'scheduled' ELSE status END WHERE id = $1`,
      [m.id, body.planned_start, body.planned_end]);
    await audit(ctx, 'milestone.scheduled', 'project', p.id, { milestone: m.key, planned_start: m.planned_start, planned_end: m.planned_end }, body);
    return { ok: true };
  });

  r.post('/api/milestones/:id/submit', { perm: ['installation.execute', 'projects.manage'] }, async (ctx, req) => {
    const { notes } = parse(z.object({ notes: z.string().max(4000).optional().nullable() }), req.body ?? {});
    await submitMilestone(ctx, (req.params as any).id, notes);
    return { ok: true };
  });

  r.post('/api/milestones/:id/decision', { perm: 'installation.approve_milestone', internal: true }, async (ctx, req) => {
    const body = parse(z.object({ decision: z.enum(['approved', 'rejected']), reason: z.string().max(2000).optional().nullable() }), req.body);
    await approveMilestone(ctx, (req.params as any).id, body.decision, body.reason);
    return { ok: true };
  });

  r.put('/api/checklist-items/:id', { perm: ['installation.execute', 'projects.manage'] }, async (ctx, req) => {
    const body = parse(z.object({ checked: z.boolean(), remarks: z.string().max(1000).optional().nullable() }), req.body);
    const item = await lockOr404<any>(ctx, 'installation_checklists', (req.params as any).id, 'Checklist item');
    const { m } = await milestoneWithProject(ctx, item.milestone_id, false);
    if (!['in_progress', 'rejected'].includes(m.status)) throw conflict('Checklist can only change while the milestone is in progress');
    await ctx.db.query(`UPDATE installation_checklists SET checked = $2, remarks = $3, checked_by = CASE WHEN $2 THEN $4::uuid END, checked_at = CASE WHEN $2 THEN now() END WHERE id = $1`,
      [item.id, body.checked, body.remarks ?? null, ctx.actor.userId]);
    await audit(ctx, 'checklist.updated', 'project', item.project_id, { item: item.item, checked: item.checked }, { checked: body.checked });
    return one(ctx.db, 'SELECT * FROM installation_checklists WHERE id = $1', [item.id]);
  });

  // Evidence: files are uploaded first (/api/files), then attached. client_ref makes offline replays idempotent.
  r.post('/api/projects/:id/evidence', { perm: ['installation.execute', 'projects.manage', 'inspections.perform'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({
      file_id: z.string().uuid(), milestone_id: z.string().uuid().optional().nullable(), kind: z.enum(['photo', 'video', 'document']).default('photo'),
      purpose: z.enum(['progress', 'inspection', 'rectification', 'handover', 'blocker']).default('progress'), caption: z.string().max(500).optional().nullable(),
      captured_at: z.string().datetime({ offset: true }).optional().nullable(), latitude: z.coerce.number().min(-90).max(90).optional().nullable(),
      longitude: z.coerce.number().min(-180).max(180).optional().nullable(), client_ref: z.string().max(80).optional().nullable(),
    }), req.body);
    if (body.client_ref) {
      const dup = await maybeOne(ctx.db, 'SELECT * FROM installation_evidence WHERE client_ref = $1', [body.client_ref]);
      if (dup) return { ...dup, duplicate: true };
    }
    const p = await assertFieldAccess(ctx, id);
    const file = await maybeOne(ctx.db, 'SELECT id, mime_type FROM files WHERE id = $1', [body.file_id]);
    if (!file) throw notFound('File');
    if (body.kind === 'photo' && !String(file.mime_type).startsWith('image/')) throw badRequest('Photo evidence must be an image');
    if (body.milestone_id) {
      const m = await maybeOne(ctx.db, 'SELECT status FROM project_milestones WHERE id = $1 AND project_id = $2', [body.milestone_id, id]);
      if (!m) throw badRequest('Milestone does not belong to this project');
      if (m.status === 'approved') throw conflict('Milestone is already approved; attach evidence to a later stage');
    }
    const eid = (await one(ctx.db, 'SELECT gen_random_uuid() AS id')).id;
    await ctx.db.query(`INSERT INTO installation_evidence (id, org_id, project_id, milestone_id, file_id, kind, purpose, caption, captured_at, latitude, longitude, uploaded_by, client_ref)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [eid, ctx.actor.orgId, id, body.milestone_id ?? null, body.file_id, body.kind, body.purpose, body.caption ?? null, body.captured_at ?? new Date().toISOString(),
        body.latitude ?? null, body.longitude ?? null, ctx.actor.userId, body.client_ref ?? null]);
    await audit(ctx, 'evidence.uploaded', 'project', id, null, { evidence_id: eid, milestone_id: body.milestone_id ?? null, kind: body.kind, purpose: body.purpose });
    await logActivity(ctx, 'project', id, 'document_upload', `${body.kind === 'photo' ? 'Photo' : 'Evidence'} uploaded${body.caption ? `: ${body.caption}` : ''}`, { partnerVisible: true, metadata: { evidence_id: eid } });
    void p;
    return one(ctx.db, 'SELECT * FROM installation_evidence WHERE id = $1', [eid]);
  });

  r.get('/api/projects/:id/evidence', { perm: ['projects.view_all', 'projects.view_assigned'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    await assertEntityAccess(ctx, 'project', id);
    const q = req.query as { milestone_id?: string; include_removed?: string };
    const list = await rows(ctx.db, `SELECT e.*, f.filename, f.mime_type, f.storage_key, u.name AS uploaded_by_name, m.name AS milestone_name
      FROM installation_evidence e JOIN files f ON f.id = e.file_id LEFT JOIN users u ON u.id = e.uploaded_by LEFT JOIN project_milestones m ON m.id = e.milestone_id
      WHERE e.project_id = $1 AND ($2::uuid IS NULL OR e.milestone_id = $2) AND ($3::boolean OR e.removed_at IS NULL) ORDER BY e.created_at DESC LIMIT 500`,
      [id, q.milestone_id ?? null, q.include_removed === 'true']);
    return list.map(({ storage_key, ...e }) => ({ ...e, url: signedFileUrl(ctx, { id: e.file_id, storage_key, filename: e.filename, mime_type: e.mime_type }) }));
  });

  r.post('/api/evidence/:id/remove', { perm: ['installation.execute', 'projects.manage'] }, async (ctx, req) => {
    const { reason } = parse(z.object({ reason: z.string().min(5).max(1000) }), req.body);
    const e = await lockOr404<any>(ctx, 'installation_evidence', (req.params as any).id, 'Evidence');
    await assertEntityAccess(ctx, 'project', e.project_id);
    if (e.removed_at) throw conflict('Already removed');
    if (e.uploaded_by !== ctx.actor.userId && !hasPerm(ctx, 'projects.manage')) throw forbidden('Only the uploader or a project manager can remove evidence');
    if (e.milestone_id) {
      const m = await one(ctx.db, 'SELECT status FROM project_milestones WHERE id = $1', [e.milestone_id]);
      if (m.status === 'approved') throw conflict('Evidence of an approved milestone is locked');
    }
    await ctx.db.query('UPDATE installation_evidence SET removed_at = now(), removed_by = $2, removal_reason = $3 WHERE id = $1', [e.id, ctx.actor.userId, reason]);
    await audit(ctx, 'evidence.removed', 'project', e.project_id, { evidence_id: e.id }, { removed: true }, { reason });
  });

  // Inspections -----------------------------------------------------------------
  r.post('/api/inspections/:id/record', { perm: 'inspections.perform', internal: true }, async (ctx, req) => {
    const body = parse(z.object({
      result: z.enum(['passed', 'failed']), remarks: z.string().max(4000).optional().nullable(),
      defects: z.array(z.object({ classification: z.enum(['minor', 'major', 'critical', 'safety']), description: z.string().min(3).max(2000) })).max(50).optional(),
      evidence_file_ids: z.array(z.string().uuid()).max(20).optional(),
    }), req.body);
    return recordInspection(ctx, (req.params as any).id, body);
  });

  r.post('/api/inspections/:id/assign', { perm: ['projects.manage', 'inspections.perform'], internal: true }, async (ctx, req) => {
    const body = parse(z.object({ inspector_id: z.string().uuid().optional().nullable(), responsible_id: z.string().uuid().optional().nullable(), due_date: DATE.optional().nullable() }), req.body);
    const insp = await lockOr404<any>(ctx, 'inspections', (req.params as any).id, 'Inspection');
    if (insp.result !== 'pending') throw conflict('Inspection already recorded');
    await ctx.db.query('UPDATE inspections SET inspector_id = COALESCE($2, inspector_id), responsible_id = COALESCE($3, responsible_id), due_date = COALESCE($4, due_date) WHERE id = $1',
      [insp.id, body.inspector_id ?? null, body.responsible_id ?? null, body.due_date ?? null]);
    if (body.inspector_id) await notify(ctx, [body.inspector_id], 'inspection.assigned', `Inspection assigned: ${insp.title}`, { entityType: 'project', entityId: insp.project_id });
    await audit(ctx, 'inspection.assigned', 'project', insp.project_id, { inspection: insp.id }, body);
  });

  r.post('/api/inspections/:id/reinspect', { perm: ['inspections.perform', 'projects.manage'], internal: true }, async (ctx, req) => {
    const insp = await lockOr404<any>(ctx, 'inspections', (req.params as any).id, 'Inspection');
    if (insp.result !== 'failed') throw conflict('Only failed inspections can be re-inspected');
    const exists = await maybeOne(ctx.db, 'SELECT id FROM inspections WHERE reinspection_of = $1', [insp.id]);
    if (exists) throw conflict('A re-inspection already exists for this attempt');
    const open = await one(ctx.db, `SELECT count(*)::int AS n FROM defects WHERE inspection_id = $1 AND status = 'open'`, [insp.id]);
    if (open.n) throw ruleViolation(`${open.n} defect(s) are not yet rectified — complete corrective actions first`);
    const n = await one(ctx.db, `INSERT INTO inspections (org_id, project_id, milestone_id, checkpoint_key, title, expected_condition, is_mandatory, is_handover, responsible_id, due_date, attempt, reinspection_of)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [ctx.actor.orgId, insp.project_id, insp.milestone_id, insp.checkpoint_key, insp.title, insp.expected_condition, insp.is_mandatory, insp.is_handover,
        insp.responsible_id, today(), insp.attempt + 1, insp.id]);
    await audit(ctx, 'inspection.reinspection_scheduled', 'project', insp.project_id, null, { checkpoint: insp.checkpoint_key, attempt: insp.attempt + 1 });
    await logActivity(ctx, 'project', insp.project_id, 'inspection', `Re-inspection scheduled: ${insp.title} (attempt ${insp.attempt + 1})`, { partnerVisible: true });
    return n;
  });

  r.post('/api/inspections/:id/waive', { perm: ['projects.manage', 'inspections.perform'], internal: true }, async (ctx, req) => {
    const { reason } = parse(z.object({ reason: z.string().min(10).max(2000) }), req.body);
    const insp = await lockOr404<any>(ctx, 'inspections', (req.params as any).id, 'Inspection');
    if (insp.is_mandatory) throw ruleViolation('Mandatory checkpoints can never be waived');
    if (insp.result !== 'pending') throw conflict(`Inspection is already ${insp.result}`);
    return requestApproval(ctx, { type: 'inspection_exception', entityType: 'inspection', entityId: insp.id, title: `Waive optional checkpoint: ${insp.title}`,
      requiredPermission: 'installation.approve_milestone', reason, requestedChange: { result: 'waived' } });
  });

  // Defects & corrective actions -----------------------------------------------------
  r.post('/api/defects/:id/corrective-actions', { perm: ['projects.manage', 'inspections.perform', 'partner_portal.manage_team'] }, async (ctx, req) => {
    const body = parse(z.object({ action: z.string().min(3).max(2000), responsible_id: z.string().uuid().optional().nullable(), due_date: DATE.optional().nullable() }), req.body);
    const d = await lockOr404<any>(ctx, 'defects', (req.params as any).id, 'Defect');
    await assertEntityAccess(ctx, 'project', d.project_id);
    if (d.status === 'closed') throw conflict('Defect is closed');
    const id = (await one(ctx.db, 'SELECT gen_random_uuid() AS id')).id;
    await ctx.db.query(`INSERT INTO corrective_actions (id, org_id, defect_id, action, responsible_id, due_date, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, ctx.actor.orgId, d.id, body.action, body.responsible_id ?? null, body.due_date ?? null, ctx.actor.userId]);
    await audit(ctx, 'corrective_action.created', 'project', d.project_id, null, { defect_id: d.id, ...body });
    if (body.responsible_id) await notify(ctx, [body.responsible_id], 'corrective_action.assigned', `Corrective action: ${body.action}`, { entityType: 'project', entityId: d.project_id });
    return one(ctx.db, 'SELECT * FROM corrective_actions WHERE id = $1', [id]);
  });

  r.post('/api/corrective-actions/:id/complete', { perm: ['installation.execute', 'projects.manage'] }, async (ctx, req) => {
    const body = parse(z.object({ completion_notes: z.string().min(3).max(4000), evidence_id: z.string().uuid().optional().nullable() }), req.body);
    const ca = await lockOr404<any>(ctx, 'corrective_actions', (req.params as any).id, 'Corrective action');
    const d = await lockOr404<any>(ctx, 'defects', ca.defect_id, 'Defect');
    await assertEntityAccess(ctx, 'project', d.project_id);
    if (ca.status !== 'open') throw conflict(`Corrective action is ${ca.status}`);
    if (['major', 'critical', 'safety'].includes(d.classification) && !body.evidence_id) throw badRequest('Photo evidence is required to close a major/critical/safety defect action');
    await ctx.db.query(`UPDATE corrective_actions SET status = 'done', completion_notes = $2, evidence_id = $3, completed_at = now() WHERE id = $1`, [ca.id, body.completion_notes, body.evidence_id ?? null]);
    const remaining = await one(ctx.db, `SELECT count(*)::int AS n FROM corrective_actions WHERE defect_id = $1 AND status = 'open'`, [d.id]);
    if (remaining.n === 0 && d.status === 'open') await ctx.db.query(`UPDATE defects SET status = 'rectified' WHERE id = $1`, [d.id]);
    await audit(ctx, 'corrective_action.completed', 'project', d.project_id, { status: 'open' }, { status: 'done', action: ca.id });
    await logActivity(ctx, 'project', d.project_id, 'inspection', `Corrective action completed: ${ca.action}`, { body: body.completion_notes, partnerVisible: true });
    await notify(ctx, await usersWithPermission(ctx, 'inspections.perform'), 'defect.rectified', 'Defect rectified — ready for re-inspection', { entityType: 'project', entityId: d.project_id });
  });

  // Blockers / site issues / material requirements ------------------------------------
  r.post('/api/projects/:id/issues', { perm: ['installation.execute', 'projects.manage'] }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({
      type: z.enum(['blocker', 'material_requirement', 'site_issue', 'safety']), description: z.string().min(3).max(4000),
      severity: z.enum(['low', 'medium', 'high', 'critical']).default('medium'), milestone_id: z.string().uuid().optional().nullable(),
      items: z.array(z.object({ name: z.string().max(200), quantity: z.coerce.number().positive().max(100000) })).max(100).optional(), client_ref: z.string().max(80).optional().nullable(),
    }), req.body);
    if (body.client_ref) {
      const dup = await maybeOne(ctx.db, 'SELECT * FROM project_issues WHERE project_id = $1 AND client_ref = $2', [id, body.client_ref]);
      if (dup) return { ...dup, duplicate: true };
    }
    const p = await assertFieldAccess(ctx, id);
    const iid = (await one(ctx.db, 'SELECT gen_random_uuid() AS id')).id;
    await ctx.db.query(`INSERT INTO project_issues (id, org_id, project_id, milestone_id, type, description, severity, items, raised_by, client_ref) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [iid, ctx.actor.orgId, id, body.milestone_id ?? null, body.type, body.description, body.severity, body.items ? JSON.stringify(body.items) : null, ctx.actor.userId, body.client_ref ?? null]);
    if (body.type === 'blocker' && body.milestone_id) await ctx.db.query(`UPDATE project_milestones SET status = 'blocked' WHERE id = $1 AND status IN ('in_progress','scheduled','pending')`, [body.milestone_id]);
    await audit(ctx, 'project_issue.raised', 'project', id, null, { issue_id: iid, type: body.type, severity: body.severity });
    await logActivity(ctx, 'project', id, 'note', `${body.type.replace('_', ' ')} raised (${body.severity}): ${body.description.slice(0, 120)}`, { partnerVisible: true });
    await notify(ctx, [p.project_manager_id], 'project.issue', `${p.number}: ${body.type.replace('_', ' ')} raised`, { entityType: 'project', entityId: id, body: body.description });
    await emit(ctx, 'project.issue_raised', 'project', id, { type: body.type, severity: body.severity, project_number: p.number });
    return one(ctx.db, 'SELECT * FROM project_issues WHERE id = $1', [iid]);
  });

  r.post('/api/project-issues/:id/resolve', { perm: ['projects.manage', 'partner_portal.manage_team'] }, async (ctx, req) => {
    const { resolution } = parse(z.object({ resolution: z.string().min(3).max(4000) }), req.body);
    const i = await lockOr404<any>(ctx, 'project_issues', (req.params as any).id, 'Issue');
    await assertEntityAccess(ctx, 'project', i.project_id);
    if (i.status === 'resolved') throw conflict('Already resolved');
    await ctx.db.query(`UPDATE project_issues SET status = 'resolved', resolution = $2, resolved_by = $3, resolved_at = now() WHERE id = $1`, [i.id, resolution, ctx.actor.userId]);
    if (i.type === 'blocker' && i.milestone_id) {
      const other = await one(ctx.db, `SELECT count(*)::int AS n FROM project_issues WHERE milestone_id = $1 AND type = 'blocker' AND status <> 'resolved' AND id <> $2`, [i.milestone_id, i.id]);
      if (!other.n) await ctx.db.query(`UPDATE project_milestones SET status = CASE WHEN actual_start IS NULL THEN 'scheduled' ELSE 'in_progress' END WHERE id = $1 AND status = 'blocked'`, [i.milestone_id]);
    }
    await audit(ctx, 'project_issue.resolved', 'project', i.project_id, { status: i.status }, { status: 'resolved', resolution });
    await logActivity(ctx, 'project', i.project_id, 'note', `Issue resolved: ${resolution.slice(0, 120)}`, { partnerVisible: true });
  });

  // Handover ------------------------------------------------------------------------
  r.post('/api/projects/:id/handover', { perm: 'projects.manage', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({
      handover_date: DATE, customer_signatory: z.string().min(2).max(200), notes: z.string().max(4000).optional().nullable(),
      serial_numbers: z.array(z.object({ unit_index: z.coerce.number().int().min(1).max(50), controller: z.string().max(100).optional(), machine: z.string().max(100).optional(), lift_serial: z.string().min(1).max(100) })).min(1).max(50),
      certificate_document_id: z.string().uuid().optional().nullable(),
    }), req.body);
    const p = await lockOr404<any>(ctx, 'projects', id, 'Project');
    if (p.status !== 'customer_handover') throw conflict('Handover can only be recorded during the Customer Handover stage');
    if (body.handover_date > today()) throw badRequest('Handover date cannot be in the future');
    if (body.serial_numbers.length !== p.lift_count) throw badRequest(`Serial numbers required for all ${p.lift_count} unit(s)`);
    const ids = body.serial_numbers.map((s) => s.unit_index).sort((a, b) => a - b);
    if (ids.some((v, i) => v !== i + 1)) throw badRequest('Unit indexes must be 1..lift count');
    if (body.certificate_document_id) {
      const doc = await maybeOne(ctx.db, `SELECT id FROM documents WHERE id = $1 AND project_id = $2 AND category = 'handover_certificate'`, [body.certificate_document_id, id]);
      if (!doc) throw badRequest('Certificate must be a handover certificate document of this project');
    }
    const h = await one(ctx.db, `INSERT INTO handover_records (org_id, project_id, handover_date, customer_signatory, serial_numbers, notes, certificate_document_id, recorded_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (project_id) DO NOTHING RETURNING *`,
      [ctx.actor.orgId, id, body.handover_date, body.customer_signatory, JSON.stringify(body.serial_numbers), body.notes ?? null, body.certificate_document_id ?? null, ctx.actor.userId]);
    if (!h) throw conflict('Handover already recorded');
    await audit(ctx, 'project.handover_recorded', 'project', id, null, { handover_date: body.handover_date, signatory: body.customer_signatory, units: body.serial_numbers.length });
    await logActivity(ctx, 'project', id, 'stage_change', `Handover recorded — signed by ${body.customer_signatory}`, { partnerVisible: true });
    return h;
  });
}
