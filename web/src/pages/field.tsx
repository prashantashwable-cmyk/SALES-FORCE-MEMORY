import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { qs } from '../lib/api';
import { useApi, useOnline } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { discard, listQueue, syncQueue, type QueuedItem } from '../lib/offline';
import { date, dateTime, label } from '../lib/format';
import { Card, Empty, ErrorBox, Loading, PageHeader, Pill, errorText, useToast } from '../components/ui';
import { MilestoneList, PhotoCapture } from '../components/milestone';
import { Icon } from '../components/icons';

/** The queue of offline actions, re-read whenever it changes. */
export function useQueue() {
  const [items, setItems] = useState<QueuedItem[]>([]);
  useEffect(() => {
    const load = () => { listQueue().then(setItems).catch(() => setItems([])); };
    load();
    window.addEventListener('aiec:queue', load);
    return () => window.removeEventListener('aiec:queue', load);
  }, []);
  return items;
}

function OfflineBanner() {
  const online = useOnline();
  const queue = useQueue();
  if (online && !queue.length) return null;
  return (
    <div className={`alert ${online ? 'warn' : 'info'}`} style={{ marginBottom: 12 }}>
      <Icon name={online ? 'upload' : 'wifiOff'} />
      <div>{online ? `${queue.length} item(s) waiting to upload.` : 'You are offline. Checklist ticks and photos are saved on this device and upload when you reconnect.'}
        {' '}<Link to="/field/sync">Open sync queue</Link></div>
    </div>
  );
}

/** Mobile-first work list for installers, inspectors, approvers and service technicians. */
export function FieldHomePage() {
  const { can, me, kind } = useAuth();
  const installs = can('installation.execute', 'inspections.perform', 'projects.manage', 'installation.approve_milestone');
  const service = can('tickets.work');
  const work = useApi(installs ? '/api/my-work' : null);
  const visits = useApi(service ? `/api/service-visits${qs({ status: 'scheduled', sort: 'scheduled_date', dir: 'asc', pageSize: 50, ...(can('maintenance.view') ? { technician_id: me?.user.id } : {}) })}` : null);
  const tickets = useApi(service ? `/api/service-tickets${qs({ pageSize: 50, sort: 'target_resolution_at', dir: 'asc', ...(can('maintenance.view') ? { assigned_to: me?.user.id } : {}) })}` : null);
  const w = work.data;
  const projBase = kind === 'partner' ? '/partner/projects' : '/projects';
  const openTickets = (tickets.data?.rows ?? []).filter((t: any) => !['resolved', 'customer_confirmation', 'closed'].includes(t.status));
  const ticketBase = kind === 'partner' ? '/partner/tickets' : '/tickets';
  return (
    <>
      <PageHeader title={`Hello, ${me?.user.name.split(' ')[0] ?? ''}`} sub="Your field work. Works offline — actions are queued and uploaded when you are back online." />
      <OfflineBanner />
      <ErrorBox error={work.error ?? visits.error ?? tickets.error} retry={() => { void work.reload(); void visits.reload(); void tickets.reload(); }} />
      {!installs && !service && <Empty title="No field work for your role" />}
      <div className="stack">
        {service && <Card title={`Service visits (${visits.data?.rows.length ?? '…'})`} flush>
          {!visits.data ? <div className="card-b"><Loading rows={2} /></div> : !visits.data.rows.length ? <div className="card-b"><Empty title="No scheduled visits" /></div> : (
            <ul className="field-list">{visits.data.rows.map((v: any) => (
              <li key={v.id}><Link to={v.ticket_id ? `${ticketBase}/${v.ticket_id}` : `/assets/${v.asset_id}`}>
                <div><b>{date(v.scheduled_date)}</b> · {label(v.visit_type)} · {v.asset_number}<div className="muted small">{v.customer_name} · {v.site_address}, {v.city}</div>
                  {v.complaint && <div className="small">{v.ticket_number}: {v.complaint}</div>}</div>
                <span className="row">{v.customer_phone && <a className="btn sm" href={`tel:${v.customer_phone}`} onClick={(e) => e.stopPropagation()} aria-label="Call customer"><Icon name="phone" /></a>}<Icon name="chevronRight" /></span>
              </Link></li>))}</ul>)}
        </Card>}
        {service && openTickets.length > 0 && <Card title={`Open tickets (${openTickets.length})`} flush>
          <ul className="field-list">{openTickets.map((t: any) => (
            <li key={t.id}><Link to={`${ticketBase}/${t.id}`}><div><b>{t.number}</b> <Pill value={t.severity} /> <Pill value={t.status} />
              <div className="small">{t.complaint}</div><div className={`small ${t.sla_breached ? 'bad-text' : 'muted'}`}>Resolve by {dateTime(t.target_resolution_at)}{t.sla_breached ? ' · SLA breached' : ''}</div></div><Icon name="chevronRight" /></Link></li>))}</ul>
        </Card>}
        {installs && !w && !work.error && <Loading rows={4} />}
        {w && w.submitted.length > 0 && <Card title={`Milestones to approve (${w.submitted.length})`} flush>
          <ul className="field-list">{w.submitted.map((m: any) => (
            <li key={m.id}><Link to={`/field/projects/${m.project_id}`}><div><b>{m.name}</b> · {m.project_number}<div className="muted small">by {m.submitted_by_name} · {dateTime(m.submitted_at)}{m.requires_inspection ? ' · needs inspection' : ''}</div></div><Icon name="chevronRight" /></Link></li>))}</ul>
        </Card>}
        {w && w.inspections.length > 0 && <Card title={`Inspections (${w.inspections.length})`} flush>
          <ul className="field-list">{w.inspections.map((i: any) => (
            <li key={i.id}><Link to={`/projects/${i.project_id}?tab=quality`}><div><b>{i.title}</b> · {i.project_number}<div className="muted small">{i.milestone_name} ({label(i.milestone_status)}) · attempt {i.attempt}{i.due_date ? ` · due ${date(i.due_date)}` : ''}</div></div><Icon name="chevronRight" /></Link></li>))}</ul>
        </Card>}
        {w && w.corrective_actions.length > 0 && <Card title={`Corrective actions (${w.corrective_actions.length})`} flush>
          <ul className="field-list">{w.corrective_actions.map((c: any) => (
            <li key={c.id}><Link to={`${projBase}/${c.project_id}?tab=quality`}><div><b>{c.action}</b> · {c.project_number}<div className="muted small">{c.defect} · {label(c.classification)}{c.due_date ? ` · due ${date(c.due_date)}` : ''}</div></div><Icon name="chevronRight" /></Link></li>))}</ul>
        </Card>}
        {w && w.tasks.length > 0 && <Card title={`My tasks (${w.tasks.length})`} flush>
          <ul className="field-list">{w.tasks.map((t: any) => (
            <li key={t.id}><Link to={`${projBase}/${t.project_id}?tab=work`}><div><b>{t.title}</b> · {t.project_number}<div className="muted small">{label(t.status)}{t.due_date ? ` · due ${date(t.due_date)}` : ''}</div></div><Icon name="chevronRight" /></Link></li>))}</ul>
        </Card>}
        {w && <Card title={`Installation sites (${w.projects.length})`} flush>
          {!w.projects.length ? <div className="card-b"><Empty title="No active projects assigned to you" /></div> : (
            <ul className="field-list">{w.projects.map((p: any) => {
              const ms = p.open_milestones ?? [];
              const current = ms.find((m: any) => ['in_progress', 'rejected'].includes(m.status)) ?? ms[0];
              return (
                <li key={p.id}><Link to={`/field/projects/${p.id}`}><div><b>{p.name}</b><div className="muted small">{p.number} · {label(p.status)} · {p.city}</div>
                  {current && <div className="small">Next: {current.name} <Pill value={current.status} /></div>}</div><Icon name="chevronRight" /></Link></li>
              );
            })}</ul>)}
        </Card>}
      </div>
    </>
  );
}

/** Site view of one project: milestones with checklist, photos and submission, sized for a phone. */
export function FieldProjectPage() {
  const { id } = useParams();
  const { kind } = useAuth();
  const { data: p, error, reload } = useApi(`/api/projects/${id}`);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!p) return <Loading rows={6} />;
  const full = kind === 'partner' ? `/partner/projects/${p.id}` : `/projects/${p.id}`;
  return (
    <>
      <PageHeader title={p.name} crumbs={[{ to: '/field', label: 'Field app' }]} sub={<><Pill value={p.status} /> · {p.number}</>}
        actions={<Link className="btn" to={full}>Full project</Link>} />
      <OfflineBanner />
      <Card title="Site">
        <div className="small">{p.site_address}, {p.city}</div>
        {p.customer_phone && <a className="btn sm" style={{ marginTop: 8, marginRight: 8 }} href={`tel:${p.customer_phone}`}><Icon name="phone" />Call customer</a>}
        <a className="btn sm" style={{ marginTop: 8 }} target="_blank" rel="noreferrer" href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${p.site_address}, ${p.city}`)}`}><Icon name="map" />Directions</a>
        <div style={{ marginTop: 8 }}><PhotoCapture projectId={p.id} purpose="site" labelText="General site photo" onDone={() => void reload()} /></div>
      </Card>
      <div style={{ height: 12 }} />
      <Card title="Milestones" flush><MilestoneList project={p} reload={() => void reload()} /></Card>
    </>
  );
}

export function FieldSyncPage() {
  const online = useOnline();
  const queue = useQueue();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <>
      <PageHeader title="Sync queue" crumbs={[{ to: '/field', label: 'Field app' }]}
        sub={online ? 'Online — queued items upload automatically, or sync now.' : 'Offline — items stay on this device until you reconnect.'}
        actions={<button className="btn primary" disabled={!online || !queue.length || busy} onClick={async () => {
          setBusy(true);
          try { const r = await syncQueue(); toast(`${r.sent} uploaded${r.failed ? `, ${r.failed} failed` : ''}`, r.failed ? 'warn' : 'good'); }
          catch (e) { toast(errorText(e), 'bad'); } finally { setBusy(false); }
        }}><Icon name="upload" />Sync now</button>} />
      <Card flush>
        {!queue.length ? <div className="card-b"><Empty title="Nothing waiting">Everything recorded on this device has been uploaded.</Empty></div> : (
          <ul className="field-list">{queue.map((q) => (
            <li key={q.id}><div style={{ padding: '12px 16px', flex: 1 }}><b>{q.label}</b>
              <div className="muted small">Saved {dateTime(new Date(q.createdAt).toISOString())}{q.attempts ? ` · ${q.attempts} failed attempt(s)` : ''}</div>
              {q.lastError && <div className="bad-text small">Server refused: {q.lastError}</div>}</div>
              {q.lastError && <button className="btn sm danger" style={{ margin: 12 }} onClick={() => { if (window.confirm('Discard this item? It will not be uploaded.')) void discard(q.id); }}>Discard</button>}
            </li>))}</ul>)}
      </Card>
      <p className="muted small" style={{ marginTop: 12 }}>Items the server refuses (for example a milestone that was approved meanwhile) stay here with the reason so nothing is lost silently.</p>
    </>
  );
}
