import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { download, patch, post, put } from '../lib/api';
import { date, dateTime, label, num } from '../lib/format';
import { ActionButton, Card, Empty, ErrorBox, FormModal, KV, ListView, Loading, Modal, PageHeader, Pill, Progress, errorText, opts, useToast, type FieldDef } from '../components/ui';
import { ActivityPanel, AuditPanel, DocumentsPanel, FavoriteButton, StagePath, UploadDocumentModal, useRecordVisit } from '../components/record';
import { BarList } from '../components/charts';
import { Icon } from '../components/icons';

export const PARTNER_STAGES = ['application_received', 'documents_pending', 'under_verification', 'technical_assessment', 'commercial_review', 'approved', 'active', 'suspended', 'rejected', 'expired'] as const;
const ONBOARDING_PATH = PARTNER_STAGES.slice(0, 7).map((k) => ({ key: k, name: label(k) }));

const partnerFields: FieldDef[] = [
  { name: 'legal_name', label: 'Legal name', required: true },
  { name: 'trade_name', label: 'Trade name' },
  { name: 'contact_person', label: 'Contact person', required: true },
  { name: 'phone', label: 'Phone', type: 'tel', required: true },
  { name: 'email', label: 'Email', type: 'email', required: true },
  { name: 'registration_no', label: 'Company registration no.' },
  { name: 'gstin', label: 'GSTIN' },
  { name: 'address', label: 'Address', full: true },
  { name: 'city', label: 'City' },
  { name: 'state', label: 'State' },
  { name: 'pin_code', label: 'PIN code' },
  { name: 'install_team_capacity', label: 'Installation teams', type: 'number', min: 0 },
  { name: 'service_team_capacity', label: 'Service teams', type: 'number', min: 0 },
  { name: 'max_active_projects', label: 'Max active projects', type: 'number', min: 0, help: 'Capacity used in eligibility checks' },
];

export function PartnersPage() {
  const { can } = useAuth();
  const [create, setCreate] = useState(false);
  const navigate = useNavigate();
  return (
    <>
      <PageHeader title="Licensed partners" sub="Installation and service companies. Only active, compliant partners with verified licences can be assigned projects."
        actions={can('partners.manage') && <button className="btn primary" onClick={() => setCreate(true)}><Icon name="plus" />Register partner</button>} />
      <ListView endpoint="/api/partners" module="partners" rowLink={(r) => `/partners/${r.id}`}
        filters={[
          { key: 'stage', label: 'Stage', options: opts(PARTNER_STAGES) },
          { key: 'compliance_status', label: 'Compliance', options: opts(['compliant', 'expiring', 'non_compliant', 'pending']) },
          { key: 'tier', label: 'Tier', options: opts(['registered', 'verified', 'preferred', 'premium']) },
        ]}
        columns={[
          { key: 'legal_name', label: 'Partner', sort: 'legal_name', render: (r) => <><b>{r.legal_name}</b><div className="muted small">{r.number}{r.trade_name ? ` · ${r.trade_name}` : ''}</div></> },
          { key: 'city', label: 'Location', render: (r) => [r.city, r.state].filter(Boolean).join(', ') || '—' },
          { key: 'stage', label: 'Stage', render: (r) => <Pill value={r.stage} /> },
          { key: 'compliance_status', label: 'Compliance', render: (r) => <Pill value={r.compliance_status} /> },
          { key: 'tier', label: 'Tier', render: (r) => label(r.tier) },
          { key: 'performance_score', label: 'Score', align: 'right', sort: 'performance_score', render: (r) => (r.performance_score != null ? Number(r.performance_score).toFixed(1) : '—') },
          { key: 'active_projects', label: 'Active / max', align: 'right', render: (r) => `${r.active_projects} / ${r.max_active_projects}` },
          { key: 'next_licence_expiry', label: 'Next licence expiry', render: (r) => date(r.next_licence_expiry) },
        ]} />
      {create && <FormModal wide title="Register partner" fields={partnerFields} onClose={() => setCreate(false)} onSubmit={(v) => post('/api/partners', v)} onDone={(r) => navigate(`/partners/${r.id}`)}
        intro={<p className="muted">The partner starts at “Application received”. Licences must be uploaded and verified, and the agreement signed, before activation is possible.</p>} />}
    </>
  );
}

export function PartnerDetailPage() {
  const { id } = useParams();
  const { can, kind } = useAuth();
  const { data: p, error, reload } = useApi(`/api/partners/${id}`);
  const [modal, setModal] = useState<string | null>(null);
  const toast = useToast();
  useRecordVisit('partner', id);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!p) return <Loading rows={8} />;
  const manage = can('partners.manage');
  const breakdown = Object.entries(p.score_breakdown ?? {}).map(([k, v]) => ({ label: label(k), value: Number(v) }));
  return (
    <>
      <PageHeader title={p.legal_name} crumbs={kind === 'internal' ? [{ to: '/partners', label: 'Licensed partners' }] : undefined}
        sub={<>{p.number} · <Pill value={p.stage} /> · <Pill value={p.compliance_status} /> · tier {label(p.tier)}</>}
        actions={<>
          {kind === 'internal' && <FavoriteButton type="partner" id={p.id} />}
          {can('commissions.view') && <button className="btn" onClick={() => download(`/api/partners/${p.id}/commission-statement`, 'statement.pdf').catch((e) => toast(errorText(e), 'bad'))}><Icon name="download" />Commission statement</button>}
          {(manage || kind === 'partner') && <button className="btn" onClick={() => setModal('edit')}>Edit</button>}
          {manage && <button className="btn" onClick={() => setModal('stage')}>Change stage</button>}
          {manage && ['commercial_review', 'technical_assessment', 'under_verification'].includes(p.stage) && <button className="btn primary" onClick={() => setModal('approval')}>Request onboarding approval</button>}
          {manage && <ActionButton action={() => post(`/api/partners/${p.id}/recompute-score`)} done={() => { toast('Score recalculated', 'good'); void reload(); }}>Recalculate score</ActionButton>}
        </>} />
      {!['suspended', 'rejected', 'expired'].includes(p.stage) && <div style={{ marginBottom: 16 }}><StagePath stages={ONBOARDING_PATH} current={p.stage} /></div>}
      {p.suspended_reason && <div className="alert bad" style={{ marginBottom: 16 }}><Icon name="alert" /><div>Suspended: {p.suspended_reason}</div></div>}
      <div className="detail">
        <div className="stack">
          <Card title="Licences" flush actions={(manage || kind === 'partner') && <button className="btn sm" onClick={() => setModal('licence')}><Icon name="plus" />Add licence</button>}>
            {!p.licences.length ? <div className="card-b"><Empty title="No licences recorded">A partner cannot be activated without a verified licence.</Empty></div> : (
              <div className="table-wrap"><table className="t"><thead><tr><th>Licence</th><th>Authority</th><th>Valid</th><th>Verification</th><th /></tr></thead>
                <tbody>{p.licences.map((l: any) => (
                  <tr key={l.id}>
                    <td><b>{l.licence_number}</b><div className="muted small">{l.licence_category}{l.state ? ` · ${l.state}` : ''}</div></td>
                    <td>{l.issuing_authority}</td>
                    <td>{date(l.issue_date)} → <span className={l.expired ? 'bad-text' : ''}>{date(l.expiry_date)}</span></td>
                    <td><Pill value={l.expired ? 'expired' : l.verification_status} />{l.verified_by_name && <div className="muted small">{l.verified_by_name} · {date(l.verified_at)}</div>}{l.verification_notes && <div className="muted small">{l.verification_notes}</div>}</td>
                    <td className="num">{can('partners.verify') && l.verification_status === 'pending' && <button className="btn sm" onClick={() => setModal(`verify:${l.id}`)}>Verify</button>}</td>
                  </tr>))}</tbody></table></div>
            )}
          </Card>
          <Card title="Project assignments" flush>
            {!p.assignments?.length ? <div className="card-b"><Empty title="No assignments yet" /></div> : (
              <div className="table-wrap"><table className="t"><thead><tr><th>Project</th><th>Status</th><th>Terms</th><th>Requested</th></tr></thead>
                <tbody>{p.assignments.map((a: any) => (
                  <tr key={a.id}><td><Link to={kind === 'partner' ? `/partner/projects/${a.project_id}` : `/projects/${a.project_id}`}>{a.project_number ?? 'Project'}{a.project_name ? ` · ${a.project_name}` : ''}</Link></td>
                    <td><Pill value={a.status} /></td>
                    <td className="small">{a.proposed_terms?.commission_rate != null ? `${a.proposed_terms.commission_rate}%` : a.proposed_terms?.commission_fixed != null ? `Fixed ${a.proposed_terms.commission_fixed}` : '—'}</td>
                    <td className="small">{dateTime(a.created_at)}</td></tr>))}</tbody></table></div>
            )}
          </Card>
          {kind === 'internal' && <ActivityPanel entityType="partner" entityId={p.id} />}
        </div>
        <div className="stack">
          <Card title="Performance">
            <div className="row" style={{ alignItems: 'baseline', marginBottom: 8 }}><b style={{ fontSize: 28 }}>{p.performance_score != null ? Number(p.performance_score).toFixed(1) : '—'}</b><span className="muted">/ 100 · computed {dateTime(p.score_computed_at)}</span></div>
            {breakdown.length > 0 && <BarList title="Score components" data={breakdown} max={100} format={(n) => n.toFixed(0)} />}
          </Card>
          <Card title="Company">
            <KV items={[['Trade name', p.trade_name], ['Contact', `${p.contact_person} · ${p.phone}`], ['Email', p.email], ['Registration', p.registration_no], ['GSTIN', p.gstin],
              ['Address', [p.address, p.city, p.state, p.pin_code].filter(Boolean).join(', ')], ['Agreement', <><Pill value={p.agreement_status} />{p.agreement_signed_at ? ` ${date(p.agreement_signed_at)}` : ''}</>],
              ['Capacity', `${p.install_team_capacity ?? 0} install · ${p.service_team_capacity ?? 0} service teams · max ${p.max_active_projects} projects`],
              ['Bank account', p.bank_details ? `${p.bank_details.bank_name} · ****${String(p.bank_details.account_number).slice(-4)} · ${p.bank_details.ifsc}` : p.bank_last4 ? `****${p.bank_last4}` : null],
              ['Approved', p.approved_at ? `${date(p.approved_at)} by ${p.approved_by_name ?? '—'}` : null]]} />
            {manage && <div className="row wrap" style={{ marginTop: 10 }}>
              <button className="btn sm" onClick={() => setModal('agreement')}>Update agreement</button>
              <button className="btn sm" onClick={() => setModal('bank')}>Bank details</button>
            </div>}
          </Card>
          <Card title="Capabilities & service areas" actions={manage && <button className="btn sm" onClick={() => setModal('caps')}>Edit</button>}>
            {!p.capabilities.length ? <div className="muted small">No capabilities recorded.</div> : (
              <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>{p.capabilities.map((c: any) => <li key={c.id}>{label(c.lift_category)}{c.system_type ? ` · ${label(c.system_type)}` : ''}{c.max_floors ? ` · up to ${c.max_floors} floors` : ''} — {[c.can_install && 'install', c.can_service && 'service'].filter(Boolean).join(' & ')}</li>)}</ul>
            )}
            <div className="small" style={{ marginTop: 8 }}><b>Areas:</b> {p.service_areas.map((a: any) => a.city ? `${a.city}, ${a.state}` : `All of ${a.state}`).join('; ') || '—'}</div>
          </Card>
          <Card title="Partner users">
            {!p.users.length ? <div className="muted small">No portal users.</div> : p.users.map((u: any) => <div key={u.id} className="small" style={{ marginBottom: 6 }}><b>{u.name}</b> · {label(u.partner_role)} · <Pill value={u.status} /><div className="muted">{u.email}</div></div>)}
          </Card>
          <DocumentsPanel entityType="partner" entityId={p.id} defaultCategory="partner_licence" />
          <AuditPanel entityType="partner" entityId={p.id} />
        </div>
      </div>

      {modal === 'edit' && <FormModal wide title="Edit partner" fields={kind === 'partner' ? partnerFields.filter((f) => ['trade_name', 'address', 'city', 'state', 'pin_code', 'contact_person', 'phone', 'email', 'install_team_capacity', 'service_team_capacity'].includes(f.name)) : partnerFields}
        initial={Object.fromEntries(partnerFields.map((f) => [f.name, p[f.name] ?? '']))} onClose={() => setModal(null)} onSubmit={(v) => patch(`/api/partners/${p.id}`, v)} onDone={() => void reload()} />}
      {modal === 'stage' && <FormModal title="Change partner stage" onClose={() => setModal(null)} onDone={() => void reload()} initial={{ stage: p.stage }}
        intro={<p className="muted">Activation checks licences, agreement and compliance and will be refused if anything is missing. Suspension stops new assignments.</p>}
        fields={[{ name: 'stage', label: 'New stage', type: 'select', required: true, options: opts(PARTNER_STAGES.filter((s) => s !== p.stage)) }, { name: 'reason', label: 'Reason', type: 'textarea' }]}
        onSubmit={(v) => post(`/api/partners/${p.id}/stage`, v)} />}
      {modal === 'approval' && <FormModal title="Request onboarding approval" submitLabel="Request approval" onClose={() => setModal(null)} onDone={() => void reload()}
        fields={[{ name: 'reason', label: 'Summary for the approver', type: 'textarea' }]} onSubmit={(v) => post(`/api/partners/${p.id}/request-approval`, v)} />}
      {modal === 'licence' && <LicenceModal partnerId={p.id} onClose={() => setModal(null)} onDone={() => void reload()} />}
      {modal?.startsWith('verify:') && <FormModal title="Verify licence" onClose={() => setModal(null)} onDone={() => void reload()} initial={{ decision: 'verified' }}
        intro={<p className="muted">Check the licence against the issuing authority's record before marking it verified. Your name and notes are recorded.</p>}
        fields={[{ name: 'decision', label: 'Decision', type: 'select', required: true, options: opts(['verified', 'rejected']) }, { name: 'notes', label: 'How was it checked?', type: 'textarea', required: true }]}
        onSubmit={(v) => post(`/api/partner-licences/${modal.slice(7)}/verify`, v)} />}
      {modal === 'agreement' && <FormModal title="Agreement status" onClose={() => setModal(null)} onDone={() => void reload()} initial={{ agreement_status: p.agreement_status, agreement_signed_at: p.agreement_signed_at ?? '' }}
        fields={[{ name: 'agreement_status', label: 'Status', type: 'select', required: true, options: opts(['not_started', 'draft', 'sent', 'signed', 'expired', 'terminated']) }, { name: 'agreement_signed_at', label: 'Signed on', type: 'date' }]}
        onSubmit={(v) => patch(`/api/partners/${p.id}`, v)} />}
      {modal === 'bank' && <FormModal title="Bank details" onClose={() => setModal(null)} onDone={() => void reload()} intro={<p className="muted">Stored encrypted. Used only for commission payouts.</p>}
        fields={[{ name: 'account_name', label: 'Account name', required: true }, { name: 'account_number', label: 'Account number', required: true }, { name: 'ifsc', label: 'IFSC', required: true, placeholder: 'ABCD0123456' }, { name: 'bank_name', label: 'Bank', required: true }]}
        onSubmit={(v) => put(`/api/partners/${p.id}/bank-details`, { ...v, ifsc: String(v.ifsc).toUpperCase() })} />}
      {modal === 'caps' && <CapabilitiesModal partner={p} onClose={() => setModal(null)} onDone={() => void reload()} />}
    </>
  );
}

export function LicenceModal({ partnerId, onClose, onDone }: { partnerId: string; onClose: () => void; onDone: () => void }) {
  const [doc, setDoc] = useState<{ id: string; title: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  return (
    <>
      <FormModal title="Add licence" onClose={onClose} onDone={onDone}
        intro={<div className="alert info" style={{ marginBottom: 12 }}><Icon name="info" /><div>A new licence is recorded as <b>pending verification</b>. {doc ? <>Attached: <b>{doc.title}</b></> : <button type="button" className="btn sm" onClick={() => setUploading(true)}>Attach licence copy</button>}</div></div>}
        fields={[
          { name: 'licence_number', label: 'Licence number', required: true }, { name: 'licence_category', label: 'Category', required: true, placeholder: 'e.g. Lift erection contractor' },
          { name: 'issuing_authority', label: 'Issuing authority', required: true }, { name: 'state', label: 'State' },
          { name: 'issue_date', label: 'Issued on', type: 'date' }, { name: 'expiry_date', label: 'Expires on', type: 'date', required: true },
        ]}
        onSubmit={(v) => post(`/api/partners/${partnerId}/licences`, { ...v, document_id: doc?.id ?? null })} />
      {uploading && <UploadDocumentModal entityType="partner" entityId={partnerId} defaultCategory="partner_licence" categories={['partner_licence', 'compliance']} onClose={() => setUploading(false)} onDone={(d) => setDoc(d)} />}
    </>
  );
}

function CapabilitiesModal({ partner, onClose, onDone }: { partner: any; onClose: () => void; onDone: () => void }) {
  const [caps, setCaps] = useState<any[]>(partner.capabilities.map((c: any) => ({ lift_category: c.lift_category, system_type: c.system_type ?? '', max_floors: c.max_floors ?? '', can_install: c.can_install, can_service: c.can_service })));
  const [areas, setAreas] = useState<any[]>(partner.service_areas.map((a: any) => ({ state: a.state, city: a.city ?? '' })));
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const upd = (list: any[], set: (l: any[]) => void, i: number, k: string, v: any) => set(list.map((x, j) => (j === i ? { ...x, [k]: v } : x)));
  return (
    <Modal wide title="Capabilities & service areas" onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn primary" disabled={busy} onClick={async () => {
        setBusy(true); setError(null);
        try {
          await put(`/api/partners/${partner.id}/capabilities`, {
            capabilities: caps.filter((c) => c.lift_category).map((c) => ({ ...c, system_type: c.system_type || null, max_floors: c.max_floors ? Number(c.max_floors) : null })),
            service_areas: areas.filter((a) => a.state).map((a) => ({ state: a.state, city: a.city || null })),
          });
          onDone(); onClose();
        } catch (e) { setError(e); } finally { setBusy(false); }
      }}>Save</button></>}>
      <ErrorBox error={error} />
      <h4>Capabilities</h4>
      <table className="t"><thead><tr><th>Lift category</th><th>System</th><th>Max floors</th><th>Install</th><th>Service</th><th /></tr></thead><tbody>
        {caps.map((c, i) => <tr key={i}>
          <td><select className="input" value={c.lift_category} onChange={(e) => upd(caps, setCaps, i, 'lift_category', e.target.value)}><option value="">—</option>{['passenger', 'goods', 'hospital', 'home', 'car', 'dumbwaiter', 'escalator'].map((x) => <option key={x} value={x}>{label(x)}</option>)}</select></td>
          <td><input className="input" value={c.system_type} placeholder="any" onChange={(e) => upd(caps, setCaps, i, 'system_type', e.target.value)} /></td>
          <td><input className="input" type="number" min={1} style={{ width: 90 }} value={c.max_floors} onChange={(e) => upd(caps, setCaps, i, 'max_floors', e.target.value)} /></td>
          <td><input type="checkbox" checked={c.can_install} onChange={(e) => upd(caps, setCaps, i, 'can_install', e.target.checked)} aria-label="Can install" /></td>
          <td><input type="checkbox" checked={c.can_service} onChange={(e) => upd(caps, setCaps, i, 'can_service', e.target.checked)} aria-label="Can service" /></td>
          <td><button className="btn ghost icon" aria-label="Remove" onClick={() => setCaps(caps.filter((_, j) => j !== i))}><Icon name="x" /></button></td>
        </tr>)}
      </tbody></table>
      <button className="btn sm" style={{ margin: '8px 0 16px' }} onClick={() => setCaps([...caps, { lift_category: 'passenger', system_type: '', max_floors: '', can_install: true, can_service: true }])}><Icon name="plus" />Add capability</button>
      <h4>Service areas</h4>
      <table className="t"><thead><tr><th>State</th><th>City (empty = whole state)</th><th /></tr></thead><tbody>
        {areas.map((a, i) => <tr key={i}>
          <td><input className="input" value={a.state} onChange={(e) => upd(areas, setAreas, i, 'state', e.target.value)} /></td>
          <td><input className="input" value={a.city} onChange={(e) => upd(areas, setAreas, i, 'city', e.target.value)} /></td>
          <td><button className="btn ghost icon" aria-label="Remove" onClick={() => setAreas(areas.filter((_, j) => j !== i))}><Icon name="x" /></button></td>
        </tr>)}
      </tbody></table>
      <button className="btn sm" style={{ marginTop: 8 }} onClick={() => setAreas([...areas, { state: '', city: '' }])}><Icon name="plus" />Add area</button>
    </Modal>
  );
}

export { num, Progress };
