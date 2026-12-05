import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { del, patch, post } from '../lib/api';
import { date, dateTime, inr, label } from '../lib/format';
import { ActionButton, Card, Empty, ErrorBox, FormModal, KV, ListView, Loading, Modal, PageHeader, Pill, Progress, Tabs, errorText, opts, useToast } from '../components/ui';
import { ActivityPanel, AuditPanel, DocumentsPanel, FavoriteButton, StagePath, useRecordVisit } from '../components/record';
import { MilestoneList, PhotoCapture } from '../components/milestone';
import { Icon } from '../components/icons';

export function ProjectsPage() {
  const meta = useApi('/api/project-meta');
  return (
    <>
      <PageHeader title="Projects" sub="Created automatically when a customer accepts a quotation. Each one follows the configured installation flow." />
      <ListView endpoint="/api/projects" module="projects" rowLink={(r) => `/projects/${r.id}`}
        filters={[
          { key: 'status', label: 'Status', options: (meta.data?.statuses ?? []).map((s: any) => ({ value: s.key, label: s.label })) },
          ...(meta.data?.managers?.length ? [{ key: 'project_manager_id', label: 'Manager', options: meta.data.managers.map((m: any) => ({ value: m.id, label: m.name })) }] : []),
        ]}
        columns={[
          { key: 'name', label: 'Project', sort: 'number', render: (r) => <><b>{r.name}</b><div className="muted small">{r.number} · {r.customer_name}</div></> },
          { key: 'status', label: 'Status', render: (r) => <><Pill value={r.status} />{r.delayed && <span className="pill bad" style={{ marginLeft: 4 }}>Delayed</span>}</> },
          { key: 'partner_name', label: 'Partner', render: (r) => r.partner_name ?? <span className="muted">Not assigned</span> },
          { key: 'completion_pct', label: 'Progress', render: (r) => <div style={{ minWidth: 110 }}><Progress value={r.completion_pct} /><span className="small muted">{r.completion_pct}%</span></div> },
          { key: 'city', label: 'City' },
          { key: 'target_completion', label: 'Target', sort: 'target_completion', render: (r) => date(r.target_completion) },
          { key: 'contract_value', label: 'Contract', align: 'right', sort: 'contract_value', render: (r) => inr(r.contract_value) },
          { key: 'project_manager_name', label: 'Manager' },
        ]} />
    </>
  );
}

export function ProjectDetailPage({ base = '/projects' }: { base?: string }) {
  const { id } = useParams();
  const { can, kind } = useAuth();
  const { data: p, error, reload } = useApi(`/api/projects/${id}`);
  const [sp, setSp] = useSearchParams();
  const tab = sp.get('tab') ?? 'overview';
  const [modal, setModal] = useState<string | null>(null);
  const toast = useToast();
  useRecordVisit('project', kind === 'internal' ? id : undefined);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!p) return <Loading rows={8} />;
  const manage = can('projects.manage') && kind === 'internal';
  const ended = ['project_completed', 'cancelled'].includes(p.status);
  const openAssignment = p.assignments?.find((a: any) => ['pending_approval', 'requested', 'accepted'].includes(a.status));
  const tabs = [
    { key: 'overview', label: 'Overview' },
    { key: 'installation', label: 'Installation', count: p.milestones.filter((m: any) => m.status !== 'approved').length },
    { key: 'quality', label: 'Inspections & defects', count: p.defects.filter((d: any) => d.status !== 'closed').length },
    ...(kind === 'internal' ? [{ key: 'partner', label: 'Partner' }] : []),
    ...(can('finance.view') || kind === 'internal' ? [{ key: 'payments', label: 'Payments' }] : []),
    { key: 'work', label: 'Tasks & issues', count: p.issues.filter((i: any) => i.status !== 'resolved').length },
    { key: 'documents', label: 'Documents' },
  ];
  return (
    <>
      <PageHeader title={p.name} crumbs={[{ to: base, label: 'Projects' }]}
        sub={<>{p.number} · <Pill value={p.status}>{p.status_label}</Pill> · {p.customer_name}{kind === 'internal' && <> · <Link to={`/customers/${p.customer_id}`}>customer</Link> · <Link to={`/quotations/${p.quotation_id}`}>{p.quotation_number}</Link></>}
          {p.risk && p.risk !== 'low' && <> · <span className={`pill ${p.risk === 'high' ? 'bad' : 'warn'}`}>{label(p.risk)} risk{p.days_late ? ` · ${p.days_late} days late` : ''}</span></>}</>}
        actions={<>
          {kind === 'internal' && <FavoriteButton type="project" id={p.id} />}
          {manage && !ended && <button className="btn" onClick={() => setModal('edit')}>Edit</button>}
          {manage && p.status === 'contract_pending' && <button className="btn" onClick={() => setModal('contract')}>Record contract</button>}
          {manage && !ended && <button className="btn" onClick={() => setModal('scope')}>Scope change</button>}
          {manage && p.status === 'customer_handover' && !p.handover && <button className="btn primary" onClick={() => setModal('handover')}>Record handover</button>}
          {manage && p.next_status && <button className="btn primary" disabled={p.next_unmet?.length > 0} title={p.next_unmet?.join('; ')} onClick={() => setModal('advance')}>Move to {p.next_status_label}</button>}
          {can('commissions.manage') && p.partner_id && <ActionButton action={() => post(`/api/projects/${p.id}/accrue-commissions`)} done={(r) => toast(`Commission accrual checked${r?.created != null ? `: ${r.created} new` : ''}`, 'good')}>Accrue commissions</ActionButton>}
          {can('finance.close_project') && p.status === 'project_completed' && !p.financially_closed_at && <ActionButton confirm="Financially close this project? All payments must be verified and commissions settled." action={() => post(`/api/projects/${p.id}/financial-close`)} done={() => { toast('Project financially closed', 'good'); void reload(); }}>Financial close</ActionButton>}
        </>} />
      <div className="card" style={{ padding: 12, marginBottom: 16 }}>
        <StagePath stages={p.flow.map((f: any) => ({ key: f.key, name: f.label }))} current={p.status} bad={p.status === 'rectification'} />
        <div className="row wrap" style={{ marginTop: 10 }}>
          <Icon name="info" size={16} /><b>Next:</b> <span>{p.next_action}</span>
          {p.next_unmet?.length > 0 && <span className="muted small">— waiting on: {p.next_unmet.join('; ')}</span>}
          <span className="spacer" />
          <div style={{ width: 180 }}><Progress value={p.completion_pct} /></div><b>{p.completion_pct}%</b>
        </div>
      </div>
      <Tabs tabs={tabs} value={tab} onChange={(k) => setSp({ tab: k }, { replace: true })} />
      <div style={{ marginTop: 16 }}>
        {tab === 'overview' && <Overview p={p} manage={manage} reload={reload} />}
        {tab === 'installation' && <Card title="Installation milestones" flush><MilestoneList project={p} reload={reload} /></Card>}
        {tab === 'quality' && <Quality p={p} reload={reload} />}
        {tab === 'partner' && <PartnerTab p={p} openAssignment={openAssignment} reload={reload} />}
        {tab === 'payments' && <PaymentsTab p={p} />}
        {tab === 'work' && <WorkTab p={p} reload={reload} />}
        {tab === 'documents' && <div className="stack"><DocumentsPanel entityType="project" entityId={p.id} projectId={p.id} defaultCategory="installation_report" />{kind === 'internal' && <AuditPanel entityType="project" entityId={p.id} />}</div>}
      </div>

      {modal === 'edit' && <EditProject p={p} onClose={() => setModal(null)} onDone={reload} />}
      {modal === 'contract' && <FormModal title="Record signed contract" onClose={() => setModal(null)} onDone={() => void reload()} initial={{ contract_signed_at: new Date().toISOString().slice(0, 10) }}
        fields={[{ name: 'contract_reference', label: 'Contract reference', required: true }, { name: 'contract_signed_at', label: 'Signed on', type: 'date', required: true }]}
        onSubmit={(v) => post(`/api/projects/${p.id}/contract`, v)} />}
      {modal === 'advance' && <FormModal title={`Move to ${p.next_status_label}`} submitLabel="Advance" onClose={() => setModal(null)} onDone={() => void reload()}
        intro={<p className="muted">Gates (verified payments, approved milestones, passed inspections) are checked on the server.</p>}
        fields={[{ name: 'note', label: 'Note', type: 'textarea' }]} onSubmit={(v) => post(`/api/projects/${p.id}/advance`, v)} />}
      {modal === 'scope' && <FormModal title="Request scope change" submitLabel="Request approval" onClose={() => setModal(null)} onDone={() => toast('Scope change sent for approval', 'good')}
        intro={<p className="muted">Current contract value {inr(p.contract_value)}. A change in value needs exception approval; payment milestones are re-based after approval.</p>}
        fields={[{ name: 'new_contract_value', label: 'New contract value (₹)', type: 'number', required: true, min: 1 }, { name: 'description', label: 'What changed and why', type: 'textarea', required: true }]}
        onSubmit={(v) => post(`/api/projects/${p.id}/scope-change`, v)} />}
      {modal === 'handover' && <Handover p={p} onClose={() => setModal(null)} onDone={reload} />}
    </>
  );
}

function Overview({ p, manage, reload }: { p: any; manage: boolean; reload: () => void }) {
  const meta = useApi(manage ? '/api/project-meta' : null);
  const [add, setAdd] = useState(false);
  const toast = useToast();
  return (
    <div className="detail">
      <div className="stack">
        <Card title="Project">
          <KV items={[['Customer', `${p.customer_name}${p.customer_phone ? ` · ${p.customer_phone}` : ''}`], ['Site', [p.site_address, p.city, p.state].filter(Boolean).join(', ')],
            ['Lifts', `${p.lift_count} × ${label(p.lift_category)} · ${label(p.system_type)} · ${p.floors ?? '—'} floors`], ['Contract value', inr(p.contract_value)],
            ['Contract', p.contract_reference ? `${p.contract_reference} · ${date(p.contract_signed_at)}` : null], ['Target', `${date(p.target_start)} → ${date(p.target_completion)}`],
            ['Actual', p.actual_start ? `${date(p.actual_start)} → ${date(p.actual_completion)}` : null], ['Warranty', p.warranty_months ? `${p.warranty_months} months` : null],
            ['Project manager', p.project_manager_name], ['Partner', p.partner_name ? `${p.partner_name} (${p.partner_number})` : 'Not assigned'],
            ['Customer rating', p.customer_rating ? `${p.customer_rating}/5${p.customer_feedback ? ` — ${p.customer_feedback}` : ''}` : null],
            ['Financially closed', p.financially_closed_at ? dateTime(p.financially_closed_at) : null]]} />
          {p.technical_specs && <><h4 style={{ marginTop: 12 }}>Technical specification</h4><KV items={Object.entries(p.technical_specs).map(([k, v]) => [label(k), label(String(v))])} /></>}
        </Card>
        {p.handover && <Card title="Handover"><KV items={[['Date', date(p.handover.handover_date)], ['Customer signatory', p.handover.customer_signatory], ['Notes', p.handover.notes]]} />
          <table className="t" style={{ marginTop: 8 }}><thead><tr><th>Unit</th><th>Lift serial</th><th>Controller</th><th>Machine</th></tr></thead><tbody>{(p.handover.serial_numbers ?? []).map((s: any) => <tr key={s.unit_index}><td>{s.unit_index}</td><td>{s.lift_serial}</td><td>{s.controller ?? '—'}</td><td>{s.machine ?? '—'}</td></tr>)}</tbody></table></Card>}
        <ActivityPanel entityType="project" entityId={p.id} />
      </div>
      <div className="stack">
        <Card title="Collections">
          <KV items={[['Billed to date', inr(p.finance.total_due)], ['Verified by finance', inr(p.finance.verified)], ['Overdue', p.finance.overdue_count ? <span className="bad-text">{inr(p.finance.overdue_amount)} ({p.finance.overdue_count})</span> : inr(0)]]} />
          <div style={{ marginTop: 8 }}><Progress value={Number(p.contract_value) ? (100 * Number(p.finance.verified)) / Number(p.contract_value) : 0} /><div className="muted small">Verified against contract value</div></div>
        </Card>
        <Card title="Team" actions={manage && <button className="btn sm" onClick={() => setAdd(true)}><Icon name="plus" />Add</button>}>
          {!p.team.length ? <div className="muted small">No team members.</div> : p.team.map((t: any) => (
            <div key={t.user_id} className="row small" style={{ marginBottom: 6 }}>
              <span style={{ flex: 1 }}><b>{t.name}</b> · {label(t.team_role)}{t.partner_id ? ' · partner' : ''}</span>
              {manage && <ActionButton className="btn ghost sm" confirm={`Remove ${t.name} from the team?`} action={() => del(`/api/projects/${p.id}/team/${t.user_id}`)} done={reload}>Remove</ActionButton>}
            </div>))}
        </Card>
        <Card title="Recent site photos">
          {!p.latest_photos.length ? <div className="muted small">No photos yet.</div> : <div className="muted small">{p.latest_photos.length} recent photos — open the Installation tab to view them per milestone.</div>}
          <div style={{ marginTop: 8 }}><PhotoCapture projectId={p.id} purpose="progress" onDone={() => { toast('Saved', 'good'); reload(); }} labelText="Add general site photo" /></div>
        </Card>
      </div>
      {add && meta.data && <FormModal title="Add team member" onClose={() => setAdd(false)} onDone={reload}
        fields={[{ name: 'user_id', label: 'Person', type: 'select', required: true, options: meta.data.staff.map((s: any) => ({ value: s.id, label: `${s.name} (${s.roles.map(label).join(', ')})` })) },
          { name: 'team_role', label: 'Role', type: 'select', required: true, options: opts(['technician', 'inspector', 'supervisor', 'project_manager']) }]}
        onSubmit={(v) => post(`/api/projects/${p.id}/team`, v)} />}
    </div>
  );
}

function EditProject({ p, onClose, onDone }: { p: any; onClose: () => void; onDone: () => void }) {
  const meta = useApi('/api/project-meta');
  if (!meta.data) return null;
  return (
    <FormModal title="Edit project" onClose={onClose} onDone={onDone}
      initial={{ name: p.name, project_manager_id: p.project_manager_id ?? '', target_start: p.target_start?.slice(0, 10) ?? '', target_completion: p.target_completion?.slice(0, 10) ?? '', site_address: p.site_address ?? '', customer_rating: p.customer_rating ?? '', customer_feedback: p.customer_feedback ?? '' }}
      fields={[{ name: 'name', label: 'Name', required: true }, { name: 'project_manager_id', label: 'Project manager', type: 'select', options: meta.data.managers.map((m: any) => ({ value: m.id, label: m.name })) },
        { name: 'target_start', label: 'Target start', type: 'date' }, { name: 'target_completion', label: 'Target completion', type: 'date' }, { name: 'site_address', label: 'Site address', full: true },
        { name: 'customer_rating', label: 'Customer rating (1–5)', type: 'number', min: 1, max: 5 }, { name: 'customer_feedback', label: 'Customer feedback', type: 'textarea' }]}
      onSubmit={(v) => patch(`/api/projects/${p.id}`, v)} />
  );
}

function Handover({ p, onClose, onDone }: { p: any; onClose: () => void; onDone: () => void }) {
  const [units, setUnits] = useState(() => Array.from({ length: p.lift_count }, (_, i) => ({ unit_index: i + 1, lift_serial: '', controller: '', machine: '' })));
  const [f, setF] = useState({ handover_date: new Date().toISOString().slice(0, 10), customer_signatory: '', notes: '' });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal wide title="Record customer handover" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} onClick={async () => {
      setBusy(true); setError(null);
      try { await post(`/api/projects/${p.id}/handover`, { ...f, notes: f.notes || null, serial_numbers: units.map((u) => ({ ...u, controller: u.controller || undefined, machine: u.machine || undefined })) }); onDone(); onClose(); }
      catch (e) { setError(e); } finally { setBusy(false); }
    }}>Record handover</button></>}>
      <p className="muted">Handover creates one lift asset per unit with warranty dates, ready for AMC. All handover inspections must have passed.</p>
      <ErrorBox error={error} />
      <div className="form-grid">
        <label className="field"><span>Handover date <em>*</em></span><input className="input" type="date" value={f.handover_date} onChange={(e) => setF({ ...f, handover_date: e.target.value })} /></label>
        <label className="field"><span>Customer signatory <em>*</em></span><input className="input" value={f.customer_signatory} onChange={(e) => setF({ ...f, customer_signatory: e.target.value })} /></label>
        <label className="field full"><span>Notes</span><textarea className="input" value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></label>
      </div>
      <table className="t" style={{ marginTop: 12 }}><thead><tr><th>Unit</th><th>Lift serial *</th><th>Controller</th><th>Machine</th></tr></thead><tbody>
        {units.map((u, i) => <tr key={u.unit_index}><td>{u.unit_index}</td>
          {(['lift_serial', 'controller', 'machine'] as const).map((k) => <td key={k}><input className="input" aria-label={`${k} unit ${u.unit_index}`} value={u[k]} onChange={(e) => setUnits(units.map((x, j) => (j === i ? { ...x, [k]: e.target.value } : x)))} /></td>)}</tr>)}
      </tbody></table>
    </Modal>
  );
}

function Quality({ p, reload }: { p: any; reload: () => void }) {
  const { can } = useAuth();
  const meta = useApi(can('projects.manage') ? '/api/project-meta' : null);
  const [modal, setModal] = useState<{ kind: string; x: any } | null>(null);
  const staff = (meta.data?.staff ?? []).map((s: any) => ({ value: s.id, label: s.name }));
  return (
    <div className="stack">
      <Card title="Inspection checkpoints" flush>
        {!p.inspections.length ? <div className="card-b"><Empty title="No inspections configured" /></div> : (
          <div className="table-wrap"><table className="t"><thead><tr><th>Checkpoint</th><th>Milestone</th><th>Result</th><th>Inspector</th><th>Due</th><th /></tr></thead>
            <tbody>{p.inspections.map((i: any) => (
              <tr key={i.id}>
                <td><b>{i.title}</b>{i.is_mandatory ? '' : <span className="muted small"> · optional</span>}{i.is_handover && <span className="muted small"> · handover</span>}<div className="muted small">{i.expected_condition}</div>{i.attempt > 1 && <div className="muted small">Attempt {i.attempt}</div>}</td>
                <td className="small">{i.milestone_name ?? '—'}</td>
                <td><Pill value={i.result ?? 'pending'} />{i.remarks && <div className="muted small">{i.remarks}</div>}</td>
                <td className="small">{i.inspector_name ?? '—'}{i.inspected_at && <div className="muted">{dateTime(i.inspected_at)}</div>}</td>
                <td className="small">{date(i.due_date)}</td>
                <td className="row" style={{ justifyContent: 'flex-end' }}>
                  {can('inspections.perform') && (!i.result || i.result === 'pending') && <button className="btn sm primary" onClick={() => setModal({ kind: 'record', x: i })}>Record result</button>}
                  {can('projects.manage', 'inspections.perform') && (!i.result || i.result === 'pending') && <button className="btn sm" onClick={() => setModal({ kind: 'assign', x: i })}>Assign</button>}
                  {can('inspections.perform', 'projects.manage') && i.result === 'failed' && !p.inspections.some((r: any) => r.reinspection_of === i.id) && <ActionButton className="btn sm" action={() => post(`/api/inspections/${i.id}/reinspect`, {})} done={reload}>Schedule re-inspection</ActionButton>}
                  {can('projects.manage', 'inspections.perform') && !i.is_mandatory && (!i.result || i.result === 'pending') && <button className="btn sm ghost" onClick={() => setModal({ kind: 'waive', x: i })}>Request waiver</button>}
                </td>
              </tr>))}</tbody></table></div>
        )}
      </Card>
      <Card title="Defects & corrective actions" flush>
        {!p.defects.length ? <div className="card-b"><Empty title="No defects recorded" /></div> : p.defects.map((d: any) => (
          <div key={d.id} className="card-b" style={{ borderBottom: '1px solid var(--border)' }}>
            <div className="row"><Pill value={d.classification} /><b style={{ flex: 1 }}>{d.description}</b><Pill value={d.status} /></div>
            <div className="muted small">Raised {dateTime(d.created_at)}{d.closed_at ? ` · closed ${dateTime(d.closed_at)}` : ''}</div>
            {d.corrective_actions.map((c: any) => (
              <div key={c.id} className="row small" style={{ marginTop: 6, paddingLeft: 12 }}>
                <span style={{ flex: 1 }}>↳ {c.action} · <Pill value={c.status} />{c.due_date && ` · due ${date(c.due_date)}`}{c.completion_notes && <span className="muted"> — {c.completion_notes}</span>}</span>
                {c.status === 'open' && can('installation.execute', 'projects.manage') && <button className="btn sm" onClick={() => setModal({ kind: 'complete', x: c })}>Mark complete</button>}
              </div>))}
            {d.status !== 'closed' && can('projects.manage', 'inspections.perform') && <button className="btn sm" style={{ marginTop: 8 }} onClick={() => setModal({ kind: 'action', x: d })}><Icon name="plus" />Corrective action</button>}
          </div>
        ))}
      </Card>
      {modal?.kind === 'record' && <RecordInspection insp={modal.x} onClose={() => setModal(null)} onDone={reload} />}
      {modal?.kind === 'assign' && <FormModal title={`Assign: ${modal.x.title}`} onClose={() => setModal(null)} onDone={reload} initial={{ inspector_id: modal.x.inspector_id ?? '', due_date: modal.x.due_date?.slice(0, 10) ?? '' }}
        fields={[{ name: 'inspector_id', label: 'Inspector', type: 'select', options: staff }, { name: 'responsible_id', label: 'Responsible for readiness', type: 'select', options: staff }, { name: 'due_date', label: 'Due', type: 'date' }]}
        onSubmit={(v) => post(`/api/inspections/${modal.x.id}/assign`, v)} />}
      {modal?.kind === 'waive' && <FormModal title={`Request waiver: ${modal.x.title}`} submitLabel="Request approval" onClose={() => setModal(null)} onDone={reload}
        fields={[{ name: 'reason', label: 'Why can this optional checkpoint be waived?', type: 'textarea', required: true }]} onSubmit={(v) => post(`/api/inspections/${modal.x.id}/waive`, v)} />}
      {modal?.kind === 'action' && <FormModal title="Add corrective action" onClose={() => setModal(null)} onDone={reload}
        fields={[{ name: 'action', label: 'Action', type: 'textarea', required: true }, { name: 'responsible_id', label: 'Responsible', type: 'select', options: staff }, { name: 'due_date', label: 'Due', type: 'date' }]}
        onSubmit={(v) => post(`/api/defects/${modal.x.id}/corrective-actions`, v)} />}
      {modal?.kind === 'complete' && <FormModal title="Complete corrective action" onClose={() => setModal(null)} onDone={reload}
        fields={[{ name: 'completion_notes', label: 'What was done?', type: 'textarea', required: true }]} onSubmit={(v) => post(`/api/corrective-actions/${modal.x.id}/complete`, v)} />}
    </div>
  );
}

function RecordInspection({ insp, onClose, onDone }: { insp: any; onClose: () => void; onDone: () => void }) {
  const [result, setResult] = useState<'passed' | 'failed'>('passed');
  const [remarks, setRemarks] = useState('');
  const [defects, setDefects] = useState<{ classification: string; description: string }[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`Inspection: ${insp.title}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} onClick={async () => {
      setBusy(true); setError(null);
      try { await post(`/api/inspections/${insp.id}/record`, { result, remarks: remarks || null, defects: result === 'failed' ? defects.filter((d) => d.description) : undefined }); onDone(); onClose(); }
      catch (e) { setError(e); } finally { setBusy(false); }
    }}>Save result</button></>}>
      <p className="muted">Expected: {insp.expected_condition}</p>
      <ErrorBox error={error} />
      <div className="row" style={{ marginBottom: 10 }}>
        <label className="check"><input type="radio" checked={result === 'passed'} onChange={() => setResult('passed')} />Passed</label>
        <label className="check"><input type="radio" checked={result === 'failed'} onChange={() => { setResult('failed'); if (!defects.length) setDefects([{ classification: 'major', description: '' }]); }} />Failed</label>
      </div>
      <label className="field"><span>Remarks</span><textarea className="input" value={remarks} onChange={(e) => setRemarks(e.target.value)} /></label>
      {result === 'failed' && <>
        <h4 style={{ marginTop: 12 }}>Defects found</h4>
        {defects.map((d, i) => <div key={i} className="row" style={{ marginBottom: 6 }}>
          <select className="input" style={{ width: 130 }} value={d.classification} onChange={(e) => setDefects(defects.map((x, j) => (j === i ? { ...x, classification: e.target.value } : x)))}>{['minor', 'major', 'critical', 'safety'].map((c) => <option key={c} value={c}>{label(c)}</option>)}</select>
          <input className="input" placeholder="Describe the defect" value={d.description} onChange={(e) => setDefects(defects.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))} />
        </div>)}
        <button className="btn sm" onClick={() => setDefects([...defects, { classification: 'minor', description: '' }])}><Icon name="plus" />Add defect</button>
        <p className="muted small">A failed mandatory inspection moves the project to rectification until defects are closed and it is re-inspected.</p>
      </>}
    </Modal>
  );
}

function PartnerTab({ p, openAssignment, reload }: { p: any; openAssignment: any; reload: () => void }) {
  const { can } = useAuth();
  const canAssign = can('partners.assign');
  const elig = useApi(canAssign && !openAssignment ? `/api/projects/${p.id}/eligible-partners` : null);
  const [assign, setAssign] = useState<any>(null);
  const [withdraw, setWithdraw] = useState<any>(null);
  return (
    <div className="stack">
      <Card title="Assignment history" flush>
        {!p.assignments.length ? <div className="card-b"><Empty title="No partner requested yet" /></div> : (
          <div className="table-wrap"><table className="t"><thead><tr><th>Partner</th><th>Status</th><th>Terms</th><th>Requested</th><th>Response</th><th /></tr></thead>
            <tbody>{p.assignments.map((a: any) => (
              <tr key={a.id}><td><Link to={`/partners/${a.partner_id}`}>{a.partner_name}</Link></td><td><Pill value={a.status} /></td>
                <td className="small">{a.proposed_terms?.commission_rate != null ? `${a.proposed_terms.commission_rate}% commission` : a.proposed_terms?.commission_fixed != null ? `${inr(a.proposed_terms.commission_fixed)} fixed` : '—'}{a.proposed_terms?.notes && <div className="muted">{a.proposed_terms.notes}</div>}</td>
                <td className="small">{dateTime(a.created_at)}</td>
                <td className="small">{a.responded_at ? dateTime(a.responded_at) : '—'}{a.rejection_reason && <div className="muted">{a.rejection_reason}</div>}{a.technical_proposal && <details><summary>Technical proposal</summary>{a.technical_proposal}</details>}</td>
                <td>{canAssign && ['requested', 'pending_approval', 'accepted'].includes(a.status) && <button className="btn sm danger" onClick={() => setWithdraw(a)}>{a.status === 'accepted' ? 'Reassign' : 'Withdraw'}</button>}</td></tr>))}</tbody></table></div>
        )}
      </Card>
      {canAssign && !openAssignment && (
        <Card title="Eligible partners" flush>
          <ErrorBox error={elig.error} />
          {!elig.data ? <div className="card-b"><Loading /></div> : !elig.data.partners.length ? <div className="card-b"><Empty title="No partners cover this project" /></div> : (
            <div className="table-wrap"><table className="t"><thead><tr><th>Partner</th><th>Tier</th><th className="num">Score</th><th className="num">Load</th><th>Eligibility</th><th /></tr></thead>
              <tbody>{elig.data.partners.map((x: any) => (
                <tr key={x.id}><td><b>{x.legal_name}</b><div className="muted small">{x.number} · {x.city}</div></td><td>{label(x.tier)}</td>
                  <td className="num">{x.performance_score != null ? Number(x.performance_score).toFixed(1) : '—'}</td><td className="num">{x.active_projects}/{x.max_active_projects}</td>
                  <td>{x.eligible ? <span className="pill good">Eligible</span> : <><span className="pill bad">Not eligible</span><ul className="small" style={{ margin: '4px 0 0', paddingLeft: 16 }}>{x.reasons.map((r: string) => <li key={r}>{r}</li>)}</ul></>}</td>
                  <td className="num">{x.eligible && <button className="btn sm primary" onClick={() => setAssign(x)}>Request</button>}</td></tr>))}</tbody></table></div>
          )}
        </Card>
      )}
      {assign && <FormModal title={`Request ${assign.legal_name}`} submitLabel="Send request" onClose={() => setAssign(null)} onDone={reload}
        intro={<p className="muted">The partner must accept in their portal. Non-standard terms go for approval first.</p>}
        initial={{ commission_rate: assign.standard_terms?.commission_rate ?? '' }}
        fields={[{ name: 'commission_rate', label: 'Commission rate (%)', type: 'number', min: 0, max: 100 }, { name: 'commission_fixed', label: 'or fixed commission (₹)', type: 'number', min: 0 }, { name: 'notes', label: 'Notes', type: 'textarea' }]}
        onSubmit={(v) => post(`/api/projects/${p.id}/assign-partner`, { ...v, partner_id: assign.id })} />}
      {withdraw && <FormModal title={withdraw.status === 'accepted' ? 'Reassign project' : 'Withdraw request'} onClose={() => setWithdraw(null)} onDone={reload}
        fields={[{ name: 'reason', label: 'Reason', type: 'textarea', required: true }]} onSubmit={(v) => post(`/api/partner-assignments/${withdraw.id}/withdraw`, v)} />}
    </div>
  );
}

function PaymentsTab({ p }: { p: any }) {
  return (
    <Card title="Payment milestones" flush actions={<Link to={`/payments?project_id=${p.id}`} className="small">Payments for this project →</Link>}>
      <div className="table-wrap"><table className="t"><thead><tr><th>Milestone</th><th className="num">%</th><th className="num">Amount</th><th className="num">Verified</th><th>Trigger</th><th>Due</th><th>Status</th></tr></thead>
        <tbody>{p.payment_milestones.map((m: any) => (
          <tr key={m.id}><td>{m.name}</td><td className="num">{m.percentage}%</td><td className="num">{inr(m.amount_due)}</td><td className="num">{inr(m.amount_verified)}</td>
            <td className="small">{label(m.trigger_type)}{m.trigger_ref ? ` · ${label(m.trigger_ref)}` : ''}</td><td>{date(m.due_date)}</td><td><Pill value={m.status} /></td></tr>))}</tbody>
        <tfoot><tr><td colSpan={2} className="num">Total</td><td className="num">{inr(p.payment_milestones.reduce((n: number, m: any) => n + Number(m.amount_due), 0))}</td><td className="num">{inr(p.finance.verified)}</td><td colSpan={3} /></tr></tfoot></table></div>
      <div className="card-b muted small">Only payments verified by finance count towards “Verified”. Uploaded proofs stay pending until then.</div>
    </Card>
  );
}

function WorkTab({ p, reload }: { p: any; reload: () => void }) {
  const { can } = useAuth();
  const tasks = useApi<any[]>(`/api/projects/${p.id}/tasks`);
  const meta = useApi(can('projects.manage') ? '/api/project-meta' : null);
  const [modal, setModal] = useState<string | null>(null);
  const [resolve, setResolve] = useState<any>(null);
  const toast = useToast();
  const exec = can('installation.execute', 'projects.manage');
  return (
    <div className="grid g2">
      <Card title="Tasks" flush actions={exec && <button className="btn sm" onClick={() => setModal('task')}><Icon name="plus" />Task</button>}>
        <ErrorBox error={tasks.error} />
        {!tasks.data?.length ? <div className="card-b"><Empty title="No tasks" /></div> : (
          <div className="table-wrap"><table className="t"><thead><tr><th>Task</th><th>Assigned</th><th>Due</th><th>Status</th></tr></thead>
            <tbody>{tasks.data.map((t) => <tr key={t.id}><td><b>{t.title}</b>{t.milestone_name && <div className="muted small">{t.milestone_name}</div>}</td><td className="small">{t.assigned_to_name ?? '—'}</td><td className="small">{date(t.due_date)}</td>
              <td>{exec ? <select className="input" value={t.status} aria-label="Task status" onChange={async (e) => { try { await patch(`/api/project-tasks/${t.id}`, { status: e.target.value }); void tasks.reload(); } catch (err) { toast(errorText(err), 'bad'); } }}>
                {['open', 'in_progress', 'blocked', 'done', 'cancelled'].map((s) => <option key={s} value={s}>{label(s)}</option>)}</select> : <Pill value={t.status} />}</td></tr>)}</tbody></table></div>
        )}
      </Card>
      <Card title="Issues & material requests" flush actions={exec && <button className="btn sm" onClick={() => setModal('issue')}><Icon name="plus" />Report issue</button>}>
        {!p.issues.length ? <div className="card-b"><Empty title="No issues reported" /></div> : p.issues.map((i: any) => (
          <div key={i.id} className="card-b" style={{ borderBottom: '1px solid var(--border)' }}>
            <div className="row"><Pill value={i.severity} /><b style={{ flex: 1 }}>{label(i.type)}</b><Pill value={i.status} /></div>
            <div>{i.description}</div>
            {i.items?.length > 0 && <div className="small muted">Items: {i.items.map((x: any) => `${x.name} × ${x.quantity}`).join(', ')}</div>}
            {i.resolution && <div className="small">Resolution: {i.resolution}</div>}
            {i.status !== 'resolved' && can('projects.manage', 'partner_portal.manage_team') && <button className="btn sm" style={{ marginTop: 6 }} onClick={() => setResolve(i)}>Resolve</button>}
          </div>))}
      </Card>
      {modal === 'task' && <FormModal title="New task" onClose={() => setModal(null)} onDone={() => void tasks.reload()}
        fields={[{ name: 'title', label: 'Title', required: true }, { name: 'milestone_id', label: 'Milestone', type: 'select', options: p.milestones.map((m: any) => ({ value: m.id, label: m.name })) },
          { name: 'assigned_to', label: 'Assign to', type: 'select', options: (meta.data?.staff ?? p.team.map((t: any) => ({ id: t.user_id, name: t.name }))).map((s: any) => ({ value: s.id, label: s.name })) },
          { name: 'due_date', label: 'Due', type: 'date' }, { name: 'description', label: 'Details', type: 'textarea' }]}
        onSubmit={(v) => post(`/api/projects/${p.id}/tasks`, v)} />}
      {modal === 'issue' && <FormModal title="Report issue" onClose={() => setModal(null)} onDone={reload} initial={{ type: 'blocker', severity: 'medium' }}
        fields={[{ name: 'type', label: 'Type', type: 'select', required: true, options: opts(['blocker', 'material_requirement', 'site_issue', 'safety']) }, { name: 'severity', label: 'Severity', type: 'select', required: true, options: opts(['low', 'medium', 'high', 'critical']) },
          { name: 'milestone_id', label: 'Milestone', type: 'select', options: p.milestones.map((m: any) => ({ value: m.id, label: m.name })) }, { name: 'description', label: 'Description', type: 'textarea', required: true }]}
        onSubmit={(v) => post(`/api/projects/${p.id}/issues`, v)} />}
      {resolve && <FormModal title="Resolve issue" onClose={() => setResolve(null)} onDone={reload} fields={[{ name: 'resolution', label: 'Resolution', type: 'textarea', required: true }]} onSubmit={(v) => post(`/api/project-issues/${resolve.id}/resolve`, v)} />}
    </div>
  );
}
