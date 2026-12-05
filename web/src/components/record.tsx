import { useEffect, useRef, useState } from 'react';
import { get, post, uploadFile, del, qs } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { ago, dateTime, date, label } from '../lib/format';
import { ActionButton, Card, Empty, ErrorBox, FormModal, Loading, Pill, Timeline, useToast, errorText, opts } from './ui';
import { Icon } from './icons';

/* Shared panels used on every record page: activity, documents, audit history, favourites. */

export const DOC_CATEGORIES = ['customer_document', 'quotation', 'agreement', 'partner_licence', 'partner_contract', 'technical_drawing',
  'site_survey', 'project_photo', 'installation_report', 'inspection_certificate', 'commissioning', 'handover_certificate', 'warranty',
  'invoice', 'payment_receipt', 'commission_statement', 'amc_contract', 'service_report', 'compliance', 'material_record', 'other'] as const;

const ACTIVITY_TYPES = ['call', 'meeting', 'site_visit', 'email', 'whatsapp', 'follow_up', 'task', 'note'] as const;

/** Records the view for "recently viewed" and offers a favourite toggle. */
export function useRecordVisit(type: string, id: string | undefined) {
  useEffect(() => { if (id) void post('/api/recent-views', { entity_type: type, entity_id: id }).catch(() => {}); }, [type, id]);
}

export function FavoriteButton({ type, id }: { type: string; id: string }) {
  const [fav, setFav] = useState<boolean | null>(null);
  const toast = useToast();
  useEffect(() => {
    get('/api/favorites').then((l: any[]) => setFav(l.some((f) => f.entity_type === type && f.entity_id === id))).catch(() => setFav(false));
  }, [type, id]);
  if (fav === null) return null;
  return (
    <button className="btn ghost icon" aria-pressed={fav} aria-label={fav ? 'Remove from favourites' : 'Add to favourites'} title={fav ? 'Remove from favourites' : 'Add to favourites'}
      onClick={async () => {
        try {
          if (fav) await del(`/api/favorites/${type}/${id}`); else await post('/api/favorites', { entity_type: type, entity_id: id });
          setFav(!fav);
        } catch (e) { toast(errorText(e), 'bad'); }
      }}>
      <Icon name="star" className={fav ? 'fav-on' : ''} />
    </button>
  );
}

export function ActivityPanel({ entityType, entityId, onChange }: { entityType: string; entityId: string; onChange?: () => void }) {
  const { can } = useAuth();
  const { data, error, loading, reload } = useApi<any[]>(`/api/activities${qs({ entity_type: entityType, entity_id: entityId })}`);
  const [form, setForm] = useState(false);
  const owners = useApi<any>(form ? '/api/leads-meta' : null);
  return (
    <Card title="Activity" actions={can('activities.manage') && <button className="btn sm" onClick={() => setForm(true)}><Icon name="plus" />Log activity</button>}>
      <ErrorBox error={error} retry={reload} />
      {loading && !data ? <Loading /> : !data?.length ? <Empty title="No activity yet" /> : (
        <Timeline items={data.map((a) => ({
          id: a.id,
          title: <>{a.subject} {a.status === 'open' && <Pill value="open" tone="warn">Open{a.due_at ? ` · due ${dateTime(a.due_at)}` : ''}</Pill>}</>,
          meta: `${label(a.type)} · ${a.created_by_name ?? 'System'} · ${ago(a.created_at)}${a.assigned_to_name ? ` · assigned to ${a.assigned_to_name}` : ''}`,
          body: <>
            {a.body && <div style={{ whiteSpace: 'pre-wrap' }}>{a.body}</div>}
            {a.status === 'open' && can('activities.manage') && (
              <ActionButton className="btn sm" action={() => post(`/api/activities/${a.id}/complete`, {})} done={() => { void reload(); onChange?.(); }}>Mark done</ActionButton>
            )}
          </>,
        }))} />
      )}
      {form && (
        <FormModal title="Log activity" onClose={() => setForm(false)} onDone={() => { void reload(); onChange?.(); }}
          initial={{ type: 'call' }}
          fields={[
            { name: 'type', label: 'Type', type: 'select', options: opts(ACTIVITY_TYPES), required: true },
            { name: 'subject', label: 'Subject', required: true },
            { name: 'outcome', label: 'Outcome', placeholder: 'e.g. Interested, call back next week' },
            { name: 'due_at', label: 'Due (tasks and follow-ups)', type: 'datetime' },
            { name: 'assigned_to', label: 'Assign to', type: 'select', options: (owners.data?.owners ?? []).map((o: any) => ({ value: o.id, label: o.name })) },
            { name: 'next_follow_up_at', label: 'Next follow-up', type: 'datetime' },
            { name: 'body', label: 'Notes', type: 'textarea' },
          ]}
          onSubmit={(v) => post('/api/activities', { ...v, entity_type: entityType, entity_id: entityId })} />
      )}
    </Card>
  );
}

/** Opens a stored file through a short-lived signed URL. */
export async function openFile(fileId: string) {
  const w = window.open('', '_blank');
  try {
    const { url } = await get(`/api/files/${fileId}/url`);
    if (w) w.location.href = url; else window.location.href = url;
  } catch (e) { w?.close(); throw e; }
}

export function DocumentsPanel({ entityType, entityId, projectId, defaultCategory = 'other', title = 'Documents' }: {
  entityType: string; entityId: string; projectId?: string; defaultCategory?: string; title?: string;
}) {
  const { can, me } = useAuth();
  const filter = projectId ? { project_id: projectId } : { entity_type: entityType, entity_id: entityId };
  const { data, error, loading, reload } = useApi(`/api/documents${qs({ ...filter, pageSize: 100 })}`);
  const [upload, setUpload] = useState(false);
  const toast = useToast();
  return (
    <Card title={title} flush actions={can('documents.upload') && <button className="btn sm" onClick={() => setUpload(true)}><Icon name="upload" />Upload</button>}>
      <ErrorBox error={error} retry={reload} />
      {loading && !data ? <div className="card-b"><Loading /></div> : !data?.rows.length ? <div className="card-b"><Empty title="No documents" /></div> : (
        <ul className="doc-list">{data.rows.map((d: any) => (
          <li key={d.id}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <b>{d.title}</b> <Pill value={d.expired ? 'expired' : d.status} />
              <div className="muted small">{label(d.category)} · {d.filename}{d.version_no > 1 ? ` · v${d.version_no}` : ''}{d.expires_on ? ` · expires ${date(d.expires_on)}` : ''}</div>
              <div className="muted small">{d.number} · {d.created_by_name} · {ago(d.created_at)}</div>
            </div>
            <div className="row wrap" style={{ justifyContent: 'flex-end' }}>
              {d.file_id && <button className="btn sm" onClick={() => openFile(d.file_id).catch((e) => toast(errorText(e), 'bad'))}>Open</button>}
              {d.status === 'pending_review' && can('documents.approve') && d.created_by !== me?.user.id && (<>
                <ActionButton className="btn sm" action={() => post(`/api/documents/${d.id}/decision`, { decision: 'approved' })} done={() => void reload()}>Approve</ActionButton>
                <ActionButton className="btn sm danger" action={async () => {
                  const comment = window.prompt('Reason for rejecting this document');
                  if (!comment) throw new Error('A reason is required to reject');
                  return post(`/api/documents/${d.id}/decision`, { decision: 'rejected', comment });
                }} done={() => void reload()}>Reject</ActionButton>
              </>)}
            </div>
          </li>
        ))}</ul>
      )}
      {upload && <UploadDocumentModal entityType={entityType} entityId={entityId} defaultCategory={defaultCategory} onClose={() => setUpload(false)} onDone={() => void reload()} />}
    </Card>
  );
}

export function UploadDocumentModal({ entityType, entityId, defaultCategory, onClose, onDone, categories }: {
  entityType?: string; entityId?: string; defaultCategory: string; onClose: () => void; onDone: (doc: any) => void; categories?: readonly string[];
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <FormModal title="Upload document" onClose={onClose} onDone={onDone} submitLabel="Upload"
      intro={<label className="field full" style={{ marginBottom: 12 }}><span>File <em>*</em></span><input ref={fileRef} type="file" className="input" required accept="image/*,application/pdf,.doc,.docx,.xls,.xlsx" /><small>Images, PDF and Office files. Uploading does not mark a document as verified — approval is a separate step by another user.</small></label>}
      initial={{ category: defaultCategory, access_policy: 'internal', require_approval: true }}
      fields={[
        { name: 'title', label: 'Title', required: true },
        { name: 'category', label: 'Category', type: 'select', options: opts(categories ?? DOC_CATEGORIES), required: true },
        { name: 'access_policy', label: 'Who can see it', type: 'select', required: true, options: opts(['internal', 'partner', 'customer', 'partner_and_customer', 'restricted']) },
        { name: 'expires_on', label: 'Expires on', type: 'date' },
        { name: 'require_approval', label: 'Requires review before it counts as verified', type: 'checkbox', full: true },
        { name: 'notes', label: 'Notes', type: 'textarea' },
      ]}
      onSubmit={async (v) => {
        const file = fileRef.current?.files?.[0];
        if (!file) throw new Error('Choose a file to upload');
        const f = await uploadFile(file, file.name);
        return post('/api/documents', { ...v, file_id: f.id, entity_type: entityType ?? null, entity_id: entityId ?? null });
      }} />
  );
}

export function AuditPanel({ entityType, entityId }: { entityType: string; entityId: string }) {
  const { can } = useAuth();
  const [open, setOpen] = useState(false);
  const { data, error, loading } = useApi<any[]>(open && can('audit.view') ? `/api/audit/${entityType}/${entityId}` : null);
  if (!can('audit.view')) return null;
  return (
    <Card title="Audit history" actions={<button className="btn sm ghost" onClick={() => setOpen((o) => !o)}>{open ? 'Hide' : 'Show'}</button>}>
      {!open ? <div className="muted small">Every change to this record is logged with who made it and when.</div> : (
        <>
          <ErrorBox error={error} />
          {loading ? <Loading /> : !data?.length ? <Empty title="No audit entries" /> : (
            <Timeline items={data.map((a) => ({ id: a.id, title: label(a.action.replace(/\./g, ' · ')), meta: `${a.actor_name ?? 'System'} · ${dateTime(a.created_at)}${a.ip ? ` · ${a.ip}` : ''}`,
              body: a.new_values ? <details><summary className="small">Changes</summary><pre className="small" style={{ whiteSpace: 'pre-wrap', maxHeight: 200, overflow: 'auto' }}>{JSON.stringify({ before: a.old_values, after: a.new_values }, null, 1)}</pre></details> : null }))} />
          )}
        </>
      )}
    </Card>
  );
}

/** Horizontal stage path, used for lead, opportunity and project stages. */
export function StagePath({ stages, current, bad }: { stages: { key: string; name: string }[]; current: string; bad?: boolean }) {
  const idx = stages.findIndex((s) => s.key === current);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current, cur = el?.children[idx] as HTMLElement | undefined;
    if (el && cur) el.scrollLeft = Math.max(0, cur.offsetLeft - el.offsetLeft - el.clientWidth / 2 + cur.clientWidth / 2);
  }, [idx, stages.length]);
  return (
    <div className="path" role="list" aria-label="Stage" ref={ref}>
      {stages.map((s, i) => (
        <div key={s.key} role="listitem" aria-current={i === idx ? 'step' : undefined} className={i === idx ? (bad ? 'bad' : 'current') : i < idx ? 'done' : ''}>{s.name}</div>
      ))}
    </div>
  );
}
