import { useRef, useState } from 'react';
import { put, post } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { sendOrQueue } from '../lib/offline';
import { date, dateTime, label } from '../lib/format';
import { ActionButton, FormModal, Pill, errorText, useToast } from './ui';
import { Icon } from './icons';

/** Best-effort GPS fix for field evidence; resolves null if denied or slow. */
export function getPosition(timeoutMs = 8000): Promise<{ latitude: number; longitude: number } | null> {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    const t = setTimeout(() => resolve(null), timeoutMs);
    navigator.geolocation.getCurrentPosition(
      (p) => { clearTimeout(t); resolve({ latitude: p.coords.latitude, longitude: p.coords.longitude }); },
      () => { clearTimeout(t); resolve(null); },
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 60_000 },
    );
  });
}

/** Captures a photo (camera on phones), tags it with time and GPS, and sends it or queues it offline. */
export function PhotoCapture({ projectId, milestoneId, purpose = 'progress', onDone, labelText = 'Add photo' }: {
  projectId: string; milestoneId?: string | null; purpose?: string; onDone: () => void; labelText?: string;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  return (
    <>
      <input ref={ref} type="file" accept="image/*" capture="environment" hidden onChange={async (e) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        setBusy(true);
        try {
          const caption = window.prompt('Caption for this photo (optional)') ?? '';
          const pos = await getPosition();
          const r = await sendOrQueue({
            label: `Photo · ${caption || file.name}`, method: 'POST', url: `/api/projects/${projectId}/evidence`, blob: file, filename: file.name,
            body: { milestone_id: milestoneId ?? null, kind: 'photo', purpose, caption: caption || null, captured_at: new Date().toISOString(), ...(pos ?? {}) },
          });
          toast(r === 'sent' ? 'Photo uploaded' : 'Offline — photo saved and will upload when you reconnect', r === 'sent' ? 'good' : 'warn');
          onDone();
        } catch (err) { toast(errorText(err), 'bad'); } finally { setBusy(false); }
      }} />
      <button className="btn sm" disabled={busy} onClick={() => ref.current?.click()}>{busy ? <span className="spinner" /> : <Icon name="camera" />}{labelText}</button>
    </>
  );
}

export function MilestoneList({ project, reload }: { project: any; reload: () => void }) {
  const { can, me } = useAuth();
  const evidence = useApi<any[]>(`/api/projects/${project.id}/evidence`);
  const [open, setOpen] = useState<string | null>(() => project.milestones.find((m: any) => ['in_progress', 'submitted', 'rejected'].includes(m.status))?.id ?? null);
  const [modal, setModal] = useState<{ kind: string; m: any } | null>(null);
  const [checks, setChecks] = useState<Record<string, boolean>>({});
  const toast = useToast();
  const exec = can('installation.execute', 'projects.manage');
  const refresh = () => { reload(); void evidence.reload(); };
  const ended = ['project_completed', 'cancelled'].includes(project.status);
  return (
    <div>
      {project.milestones.map((m: any) => {
        const photos = (evidence.data ?? []).filter((e) => e.milestone_id === m.id && !e.removed_at);
        const isOpen = open === m.id;
        const mine = m.submitted_by === me?.user.id;
        return (
          <div key={m.id} className={`ms-wrap ${isOpen ? 'open' : ''}`}>
            <button className="ms" onClick={() => setOpen(isOpen ? null : m.id)} aria-expanded={isOpen}>
              <span className={`dot ${m.status}`}>{m.status === 'approved' ? '✓' : m.sequence}</span>
              <span style={{ textAlign: 'left', minWidth: 0 }}>
                <b>{m.name}</b> <span className="muted small">· {label(m.phase)}</span>
                <div className="small muted">
                  {m.planned_start ? `Planned ${date(m.planned_start)} – ${date(m.planned_end)}` : 'Not scheduled'}
                  {' · '}{m.photo_count}/{m.min_photos} photos{m.open_checklist ? ` · ${m.open_checklist} checklist open` : ''}{m.requires_inspection ? ' · inspection' : ''}
                  {m.overdue && <span className="bad-text"> · overdue</span>}
                </div>
              </span>
              <Pill value={m.status} />
            </button>
            {isOpen && (
              <div className="ms-body">
                {m.rejection_reason && m.status === 'rejected' && <div className="alert bad"><Icon name="alert" /><div>Returned for rework: {m.rejection_reason}</div></div>}
                {m.checklist?.length > 0 && (
                  <div className="checklist">
                    {m.checklist.map((c: any) => (
                      <label key={c.id} className="check">
                        <input type="checkbox" checked={checks[c.id] ?? c.checked} disabled={!exec || !['in_progress', 'rejected'].includes(m.status)} onChange={async (e) => {
                          const v = e.target.checked;
                          setChecks((x) => ({ ...x, [c.id]: v })); // optimistic; reverted if the server refuses
                          try { await put(`/api/checklist-items/${c.id}`, { checked: v }); reload(); }
                          catch (err) { setChecks((x) => { const n = { ...x }; delete n[c.id]; return n; }); toast(errorText(err), 'bad'); }
                        }} />
                        <span>{c.item}{c.required && <em className="muted small"> · required</em>}{c.checked_at && <span className="muted small"> · {dateTime(c.checked_at)}</span>}</span>
                      </label>
                    ))}
                  </div>
                )}
                <div className="photo-grid">
                  {photos.map((ph) => (
                    <a key={ph.id} href={ph.url} target="_blank" rel="noreferrer" title={ph.caption ?? ''}>
                      <img src={ph.url} alt={ph.caption ?? 'Site photo'} loading="lazy" />
                      <span>{ph.caption ?? ph.filename}<br />{dateTime(ph.captured_at ?? ph.created_at)}{ph.latitude ? ' · GPS' : ''}</span>
                    </a>
                  ))}
                  {!photos.length && <div className="muted small">No photos yet. At least {m.min_photos} required before submission.</div>}
                </div>
                <div className="row wrap">
                  {exec && !ended && ['in_progress', 'rejected'].includes(m.status) && <PhotoCapture projectId={project.id} milestoneId={m.id} onDone={refresh} />}
                  {can('projects.manage', 'partner_portal.manage_team') && !ended && ['pending', 'scheduled'].includes(m.status) && <button className="btn sm" onClick={() => setModal({ kind: 'schedule', m })}>Schedule</button>}
                  {exec && !ended && ['pending', 'scheduled'].includes(m.status) && <ActionButton className="btn sm" action={() => post(`/api/milestones/${m.id}/start`)} done={() => { toast('Milestone started', 'good'); reload(); }}>Start work</ActionButton>}
                  {exec && !ended && ['in_progress', 'rejected'].includes(m.status) && <button className="btn sm primary" onClick={() => setModal({ kind: 'submit', m })}>Submit for approval</button>}
                  {m.status === 'submitted' && can('installation.approve_milestone') && (mine
                    ? <span className="muted small">You submitted this milestone — another approver must review it.</span>
                    : <><button className="btn sm danger" onClick={() => setModal({ kind: 'reject', m })}>Return for rework</button>
                      <ActionButton className="btn sm primary" action={() => post(`/api/milestones/${m.id}/decision`, { decision: 'approved' })} done={() => { toast('Milestone approved', 'good'); reload(); }}>Approve</ActionButton></>)}
                  {m.submitted_at && <span className="muted small">Submitted {dateTime(m.submitted_at)}{m.approved_at ? ` · approved ${dateTime(m.approved_at)}` : ''}</span>}
                </div>
              </div>
            )}
          </div>
        );
      })}
      {modal?.kind === 'schedule' && <FormModal title={`Schedule: ${modal.m.name}`} onClose={() => setModal(null)} onDone={reload}
        initial={{ planned_start: modal.m.planned_start?.slice(0, 10) ?? '', planned_end: modal.m.planned_end?.slice(0, 10) ?? '' }}
        fields={[{ name: 'planned_start', label: 'Start', type: 'date', required: true }, { name: 'planned_end', label: 'End', type: 'date', required: true }]}
        onSubmit={(v) => post(`/api/milestones/${modal.m.id}/schedule`, v)} />}
      {modal?.kind === 'submit' && <FormModal title={`Submit: ${modal.m.name}`} submitLabel="Submit" onClose={() => setModal(null)} onDone={reload}
        intro={<p className="muted">Submission is checked against required checklist items and the minimum photo count. A different user approves it.</p>}
        fields={[{ name: 'notes', label: 'Notes for the approver', type: 'textarea' }]} onSubmit={(v) => post(`/api/milestones/${modal.m.id}/submit`, v)} />}
      {modal?.kind === 'reject' && <FormModal title={`Return: ${modal.m.name}`} submitLabel="Return for rework" onClose={() => setModal(null)} onDone={reload}
        fields={[{ name: 'reason', label: 'What needs to be fixed?', type: 'textarea', required: true }]} onSubmit={(v) => post(`/api/milestones/${modal.m.id}/decision`, { decision: 'rejected', reason: v.reason })} />}
    </div>
  );
}
