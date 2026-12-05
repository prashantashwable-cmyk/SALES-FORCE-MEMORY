import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { maybeOne, one, rows } from '../db/pool.js';
import { assertEntityAccess, isKnownEntity } from '../lib/access.js';
import { audit, emit, lockOr404, logActivity, nextNumber } from '../lib/core.js';
import { signPayload, verifySignedPayload } from '../lib/crypto.js';
import { hasPerm, requirePerm, type Ctx } from '../lib/ctx.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { saveFile, storage } from '../lib/storage.js';
import { parse, runList, type Router } from '../http/router.js';

export const DOC_CATEGORIES = ['customer_document', 'quotation', 'agreement', 'partner_licence', 'partner_contract', 'technical_drawing',
  'site_survey', 'project_photo', 'installation_report', 'inspection_certificate', 'commissioning', 'handover_certificate', 'warranty',
  'invoice', 'payment_receipt', 'commission_statement', 'amc_contract', 'service_report', 'compliance', 'material_record', 'other'] as const;

export interface CreateDocumentInput {
  title: string;
  category: (typeof DOC_CATEGORIES)[number];
  fileId: string;
  entityType?: string | null;
  entityId?: string | null;
  projectId?: string | null;
  partnerId?: string | null;
  customerId?: string | null;
  accessPolicy?: 'internal' | 'partner' | 'customer' | 'partner_and_customer' | 'restricted';
  expiresOn?: string | null;
  status?: 'uploaded' | 'pending_approval' | 'approved';
  notes?: string | null;
}

/** Creates a versioned, record-linked document. */
export async function createDocument(ctx: Ctx, input: CreateDocumentInput) {
  const number = await nextNumber(ctx, 'document', 'DOC');
  const id = (await one<{ id: string }>(ctx.db, 'SELECT gen_random_uuid() AS id')).id;
  // Partner uploads are always owned by (and visible to) the uploading partner.
  const partnerId = ctx.actor.partnerId ?? input.partnerId ?? null;
  await ctx.db.query(
    `INSERT INTO documents (id, org_id, number, title, category, entity_type, entity_id, project_id, partner_id, customer_id, access_policy, status, expires_on, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [id, ctx.actor.orgId, number, input.title, input.category, input.entityType ?? null, input.entityId ?? null, input.projectId ?? null,
      partnerId, input.customerId ?? null, input.accessPolicy ?? (ctx.actor.partnerId ? 'partner' : 'internal'), input.status ?? 'uploaded',
      input.expiresOn ?? null, ctx.actor.userId],
  );
  await ctx.db.query(
    `INSERT INTO document_versions (org_id, document_id, version_no, file_id, notes, uploaded_by) VALUES ($1,$2,1,$3,$4,$5)`,
    [ctx.actor.orgId, id, input.fileId, input.notes ?? null, ctx.actor.userId],
  );
  await audit(ctx, 'document.created', 'document', id, null, { number, title: input.title, category: input.category, file_id: input.fileId });
  if (input.entityType && input.entityId) {
    await logActivity(ctx, input.entityType, input.entityId, 'document_upload', `Document uploaded: ${input.title}`, {
      metadata: { document_id: id, category: input.category }, partnerVisible: !!ctx.actor.partnerId || input.accessPolicy === 'partner',
    });
  }
  await emit(ctx, 'document.uploaded', 'document', id, { category: input.category, entity_type: input.entityType ?? null, entity_id: input.entityId ?? null });
  return one(ctx.db, 'SELECT * FROM documents WHERE id = $1', [id]);
}

export function signedFileUrl(ctx: Ctx, file: { id: string; storage_key: string; filename: string; mime_type: string }, inline = true): string {
  const token = signPayload({ f: file.id, k: file.storage_key, n: file.filename, m: file.mime_type, o: ctx.actor.orgId, u: ctx.actor.userId, i: inline ? 1 : 0 }, config.signedUrlTtlSeconds);
  return `/api/files/download?token=${encodeURIComponent(token)}`;
}

async function readUpload(req: any): Promise<{ buffer: Buffer; filename: string; mime: string; fields: Record<string, string> }> {
  if (!req.isMultipart?.()) throw badRequest('multipart/form-data upload expected');
  const fields: Record<string, string> = {};
  let file: { buffer: Buffer; filename: string; mime: string } | null = null;
  for await (const part of req.parts()) {
    if (part.type === 'file') {
      if (file) throw badRequest('Upload one file per request');
      const buffer = await part.toBuffer();
      if (part.file.truncated) throw badRequest('File too large');
      file = { buffer, filename: part.filename || 'upload', mime: part.mimetype || 'application/octet-stream' };
    } else fields[part.fieldname] = String(part.value);
  }
  if (!file) throw badRequest('No file received');
  return { ...file, fields };
}

export function registerDocumentRoutes(app: FastifyInstance, r: Router) {
  /** Upload a private file (returns file id; link it to a document, evidence, payment proof, licence...). */
  r.post('/api/files', { perm: ['documents.upload', 'installation.execute', 'portal.customer', 'tickets.create', 'finance.record_payment'] }, async (ctx, req) => {
    const up = await readUpload(req);
    const f = await saveFile(ctx, up.buffer, up.filename, up.mime);
    await audit(ctx, 'file.uploaded', 'file', f.id, null, { filename: f.filename, size: f.size_bytes, sha256: f.sha256 });
    return { ...f, fields: up.fields };
  });

  r.get('/api/files/:id/url', {}, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const f = await maybeOne(ctx.db, 'SELECT id, storage_key, filename, mime_type FROM files WHERE id = $1', [id]);
    if (!f) throw notFound('File');
    // Internal users need document access; partner/customer visibility is enforced by RLS on files.
    if (!ctx.actor.partnerId && !ctx.actor.customerId && !hasPerm(ctx, 'documents.view', 'installation.execute', 'finance.view', 'inspections.view')) throw forbidden();
    const restricted = await maybeOne(ctx.db, `SELECT 1 FROM document_versions dv JOIN documents d ON d.id = dv.document_id
      WHERE dv.file_id = $1 AND d.access_policy = 'restricted' AND d.created_by <> $2`, [id, ctx.actor.userId]);
    if (restricted && !hasPerm(ctx, 'audit.view')) throw forbidden('Restricted document');
    return { url: signedFileUrl(ctx, f), expires_in: config.signedUrlTtlSeconds };
  });

  /** Short-lived signed download (no session needed; token is HMAC-signed and expires). */
  app.get('/api/files/download', async (req, reply) => {
    const token = (req.query as any)?.token;
    const p = typeof token === 'string' ? verifySignedPayload<{ k: string; n: string; m: string; i: number }>(token) : null;
    if (!p) throw new AppError(403, 'LINK_EXPIRED', 'This download link is invalid or has expired');
    const data = await storage.get(p.k);
    reply.header('content-type', p.m);
    reply.header('content-disposition', `${p.i ? 'inline' : 'attachment'}; filename="${p.n.replace(/[^\w.\-]+/g, '_')}"`);
    reply.header('cache-control', 'private, max-age=60');
    reply.header('x-content-type-options', 'nosniff');
    return reply.send(data);
  });

  r.get('/api/documents', { perm: ['documents.view'] }, async (ctx, req) => {
    const q = req.query as Record<string, string>;
    if (q.entity_type && q.entity_id && isKnownEntity(q.entity_type)) await assertEntityAccess(ctx, q.entity_type, q.entity_id);
    return runList(ctx, {
      from: `documents d LEFT JOIN users u ON u.id = d.created_by LEFT JOIN projects p ON p.id = d.project_id
             LEFT JOIN LATERAL (SELECT dv.file_id, f.filename, f.mime_type, f.size_bytes FROM document_versions dv JOIN files f ON f.id = dv.file_id
               WHERE dv.document_id = d.id ORDER BY dv.version_no DESC LIMIT 1) cur ON true`,
      select: `d.*, u.name AS created_by_name, p.number AS project_number, cur.file_id, cur.filename, cur.mime_type, cur.size_bytes,
               (d.expires_on IS NOT NULL AND d.expires_on < current_date) AS expired`,
      search: ['d.number', 'd.title', 'cur.filename'],
      filters: { category: 'd.category', status: 'd.status', entity_type: 'd.entity_type', entity_id: 'd.entity_id', project_id: 'd.project_id', partner_id: 'd.partner_id', access_policy: 'd.access_policy' },
      sorts: { created_at: 'd.created_at', title: 'd.title', expires_on: 'd.expires_on' },
      ranges: { expires: 'd.expires_on' },
      defaultSort: 'd.created_at',
      where: [{ sql: `d.status <> 'archived' AND (d.access_policy <> 'restricted' OR d.created_by = $1 OR $2)`, params: [ctx.actor.userId, hasPerm(ctx, 'audit.view')] }],
    }, q);
  });

  r.post('/api/documents', { perm: 'documents.upload' }, async (ctx, req) => {
    const body = parse(z.object({
      title: z.string().trim().min(2).max(200),
      category: z.enum(DOC_CATEGORIES),
      file_id: z.string().uuid(),
      entity_type: z.string().max(40).optional().nullable(),
      entity_id: z.string().uuid().optional().nullable(),
      access_policy: z.enum(['internal', 'partner', 'customer', 'partner_and_customer', 'restricted']).optional(),
      expires_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
      require_approval: z.boolean().optional(),
      notes: z.string().max(2000).optional().nullable(),
    }), req.body);
    let projectId: string | null = null;
    let partnerId: string | null = null;
    let customerId: string | null = null;
    if (body.entity_type && body.entity_id) {
      if (!isKnownEntity(body.entity_type)) throw badRequest('Unknown record type');
      await assertEntityAccess(ctx, body.entity_type, body.entity_id);
      if (body.entity_type === 'project') {
        projectId = body.entity_id;
        const p = await one(ctx.db, 'SELECT customer_id, partner_id FROM projects WHERE id = $1', [projectId]);
        customerId = p.customer_id;
        partnerId = ctx.actor.partnerId ? p.partner_id : null;
      }
      if (body.entity_type === 'partner') partnerId = body.entity_id;
      if (body.entity_type === 'customer') customerId = body.entity_id;
    }
    if (ctx.actor.partnerId && body.access_policy && !['partner', 'partner_and_customer'].includes(body.access_policy)) throw forbidden('Partners can only share documents with AIEC and the customer');
    const file = await maybeOne(ctx.db, 'SELECT id FROM files WHERE id = $1', [body.file_id]);
    if (!file) throw notFound('File');
    return createDocument(ctx, {
      title: body.title, category: body.category, fileId: body.file_id, entityType: body.entity_type, entityId: body.entity_id,
      projectId, partnerId, customerId, accessPolicy: body.access_policy, expiresOn: body.expires_on, notes: body.notes,
      status: body.require_approval ? 'pending_approval' : 'uploaded',
    });
  });

  r.get('/api/documents/:id', { perm: 'documents.view' }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const d = await maybeOne(ctx.db, `SELECT d.*, u.name AS created_by_name, au.name AS approved_by_name FROM documents d
      LEFT JOIN users u ON u.id = d.created_by LEFT JOIN users au ON au.id = d.approved_by WHERE d.id = $1`, [id]);
    if (!d) throw notFound('Document');
    if (d.access_policy === 'restricted' && d.created_by !== ctx.actor.userId && !hasPerm(ctx, 'audit.view')) throw forbidden('Restricted document');
    const versions = await rows(ctx.db, `SELECT dv.*, f.filename, f.mime_type, f.size_bytes, f.sha256, u.name AS uploaded_by_name
      FROM document_versions dv JOIN files f ON f.id = dv.file_id LEFT JOIN users u ON u.id = dv.uploaded_by
      WHERE dv.document_id = $1 ORDER BY dv.version_no DESC`, [id]);
    const history = internalOnly(ctx) ? await rows(ctx.db, `SELECT a.action, a.created_at, u.name AS actor_name, a.after_data FROM audit_logs a
      LEFT JOIN users u ON u.id = a.actor_id WHERE a.entity_type = 'document' AND a.entity_id = $1 ORDER BY a.created_at DESC`, [id]) : [];
    return { ...d, versions, history };
  });

  r.post('/api/documents/:id/versions', { perm: 'documents.upload' }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ file_id: z.string().uuid(), notes: z.string().max(2000).optional().nullable() }), req.body);
    const d = await lockOr404<any>(ctx, 'documents', id, 'Document');
    if (d.status === 'archived') throw conflict('Archived documents cannot be revised');
    if (ctx.actor.partnerId && d.partner_id !== ctx.actor.partnerId) throw forbidden();
    const next = d.current_version + 1;
    await ctx.db.query(`INSERT INTO document_versions (org_id, document_id, version_no, file_id, notes, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6)`,
      [ctx.actor.orgId, id, next, body.file_id, body.notes ?? null, ctx.actor.userId]);
    // A new version must be re-approved if approval was required.
    await ctx.db.query(`UPDATE documents SET current_version = $2, status = CASE WHEN status IN ('approved','rejected') THEN 'pending_approval' ELSE status END,
      approved_by = NULL, approved_at = NULL WHERE id = $1`, [id, next]);
    await audit(ctx, 'document.version_added', 'document', id, { version: d.current_version }, { version: next, file_id: body.file_id });
    return one(ctx.db, 'SELECT * FROM documents WHERE id = $1', [id]);
  });

  r.post('/api/documents/:id/decision', { perm: 'documents.approve', internal: true }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const body = parse(z.object({ decision: z.enum(['approved', 'rejected']), comment: z.string().max(1000).optional() }), req.body);
    const d = await lockOr404<any>(ctx, 'documents', id, 'Document');
    if (d.created_by === ctx.actor.userId) throw forbidden('You cannot approve a document you uploaded');
    await ctx.db.query(`UPDATE documents SET status = $2, approved_by = $3, approved_at = now() WHERE id = $1`, [id, body.decision, ctx.actor.userId]);
    await audit(ctx, `document.${body.decision}`, 'document', id, { status: d.status }, { status: body.decision, comment: body.comment ?? null });
    if (d.entity_type && d.entity_id) await logActivity(ctx, d.entity_type, d.entity_id, 'approval', `Document ${body.decision}: ${d.title}`, { body: body.comment ?? null });
    await emit(ctx, `document.${body.decision}`, 'document', id, { category: d.category, project_id: d.project_id });
  });

  r.post('/api/documents/:id/archive', { perm: 'documents.upload' }, async (ctx, req) => {
    const { id } = req.params as { id: string };
    const { reason } = parse(z.object({ reason: z.string().min(3).max(500) }), req.body);
    const d = await lockOr404<any>(ctx, 'documents', id, 'Document');
    if (d.created_by !== ctx.actor.userId) requirePerm(ctx, 'documents.approve');
    await ctx.db.query(`UPDATE documents SET status = 'archived' WHERE id = $1`, [id]);
    await audit(ctx, 'document.archived', 'document', id, { status: d.status }, { status: 'archived' }, { reason });
  });
}

function internalOnly(ctx: Ctx) {
  return !ctx.actor.partnerId && !ctx.actor.customerId;
}
