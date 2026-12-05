import { useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { api, download, patch, post, qs } from '../lib/api';
import { date, dateTime, inr, inrShort, label, num } from '../lib/format';
import {
  ActionButton, Card, Empty, ErrorBox, FormModal, KV, ListView, Loading, Modal, PageHeader, Pill, Tabs, errorText, opts, useToast,
  type FieldDef,
} from '../components/ui';
import { ActivityPanel, AuditPanel, DocumentsPanel, FavoriteButton, StagePath, useRecordVisit } from '../components/record';
import { Icon } from '../components/icons';

const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
const CATEGORIES = ['individual', 'builder', 'housing_society', 'commercial', 'hospital', 'hotel', 'government', 'industrial', 'other'] as const;
const LIFT_TYPES = ['passenger', 'goods', 'hospital', 'home', 'car', 'dumbwaiter', 'escalator'] as const;

function leadFields(meta: any): FieldDef[] {
  return [
    { name: 'customer_name', label: 'Customer name', required: true },
    { name: 'mobile', label: 'Mobile', type: 'tel', required: true, help: 'Used for duplicate detection' },
    { name: 'email', label: 'Email', type: 'email' },
    { name: 'whatsapp', label: 'WhatsApp', type: 'tel' },
    { name: 'customer_category', label: 'Customer category', type: 'select', options: opts(CATEGORIES) },
    { name: 'source_id', label: 'Lead source', type: 'select', options: (meta?.sources ?? []).filter((s: any) => s.active).map((s: any) => ({ value: s.id, label: s.name })) },
    { name: 'priority', label: 'Priority', type: 'select', options: opts(PRIORITIES), required: true },
    { name: 'owner_id', label: 'Owner', type: 'select', options: (meta?.owners ?? []).map((o: any) => ({ value: o.id, label: o.name })), help: 'Leave empty to assign to yourself' },
    { name: 'building_name', label: 'Building / project name' },
    { name: 'builder_name', label: 'Builder' },
    { name: 'site_address', label: 'Site address', full: true },
    { name: 'city', label: 'City' },
    { name: 'state', label: 'State' },
    { name: 'pin_code', label: 'PIN code' },
    { name: 'property_type', label: 'Property type', type: 'select', options: opts(['residential', 'commercial', 'mixed_use', 'hospital', 'industrial', 'other']) },
    { name: 'floors', label: 'Floors', type: 'number', min: 1 },
    { name: 'lift_type', label: 'Lift type', type: 'select', options: opts(LIFT_TYPES) },
    { name: 'estimated_budget', label: 'Estimated budget (₹)', type: 'number', min: 0 },
    { name: 'expected_timeline', label: 'Expected timeline', placeholder: 'e.g. 3 months' },
    { name: 'next_follow_up_at', label: 'Next follow-up', type: 'datetime' },
    { name: 'latitude', label: 'Latitude', type: 'number' },
    { name: 'longitude', label: 'Longitude', type: 'number' },
    { name: 'requirements', label: 'Requirements', type: 'textarea' },
  ];
}

/* ================================================================== Leads */
export function LeadsPage() {
  const { can } = useAuth();
  const meta = useApi('/api/leads-meta');
  const [create, setCreate] = useState(false);
  const [importing, setImporting] = useState(false);
  const [sp] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  return (
    <>
      <PageHeader title="Leads" sub="Every enquiry, from first contact until it becomes an opportunity."
        actions={<>
          {can('leads.export') && <button className="btn" onClick={() => download(`/api/leads/export${qs(Object.fromEntries(sp))}`, 'leads.csv').catch((e) => toast(errorText(e), 'bad'))}><Icon name="download" />Export CSV</button>}
          {can('leads.import') && <button className="btn" onClick={() => setImporting(true)}><Icon name="upload" />Import CSV</button>}
          {can('leads.create') && <button className="btn primary" onClick={() => setCreate(true)}><Icon name="plus" />New lead</button>}
        </>} />
      <ListView endpoint="/api/leads" module="leads" rowLink={(r) => `/leads/${r.id}`}
        filters={[
          { key: 'stage', label: 'Stage', options: (meta.data?.stages ?? []).map((s: any) => ({ value: s.key, label: s.name })) },
          { key: 'priority', label: 'Priority', options: opts(PRIORITIES) },
          { key: 'source_id', label: 'Source', options: (meta.data?.sources ?? []).map((s: any) => ({ value: s.id, label: s.name })) },
          ...(meta.data?.owners?.length > 1 ? [{ key: 'owner_id', label: 'Owner', options: meta.data.owners.map((o: any) => ({ value: o.id, label: o.name })) }] : []),
          { key: 'has_duplicates', label: 'Duplicates', options: [{ value: 'true', label: 'Possible duplicate' }] },
        ]}
        columns={[
          { key: 'number', label: 'Lead', sort: 'number', render: (r) => <><b>{r.customer_name}</b><div className="muted small">{r.number}{r.has_duplicates && <> · <span className="pill warn">Possible duplicate</span></>}</div></> },
          { key: 'mobile', label: 'Mobile' },
          { key: 'city', label: 'City', sort: 'city', render: (r) => r.city ?? '—' },
          { key: 'source_name', label: 'Source' },
          { key: 'stage_name', label: 'Stage', render: (r) => <Pill value={r.stage_key}>{r.stage_name}</Pill> },
          { key: 'priority', label: 'Priority', render: (r) => <Pill value={r.priority} /> },
          { key: 'owner_name', label: 'Owner' },
          { key: 'next_follow_up_at', label: 'Next follow-up', sort: 'next_follow_up_at', render: (r) => r.next_follow_up_at ? <span className={r.follow_up_overdue ? 'bad-text' : ''}>{r.follow_up_overdue && <Icon name="alert" size={13} />} {dateTime(r.next_follow_up_at)}</span> : '—' },
          { key: 'estimated_budget', label: 'Budget', align: 'right', render: (r) => inrShort(r.estimated_budget) },
        ]} />
      {create && <FormModal wide title="New lead" fields={leadFields(meta.data)} initial={{ priority: 'medium' }} onClose={() => setCreate(false)}
        onSubmit={(v) => post('/api/leads', v)} onDone={(r) => navigate(`/leads/${r.id}`)} />}
      {importing && <ImportLeads onClose={() => setImporting(false)} />}
    </>
  );
}

function ImportLeads({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title="Import leads from CSV" onClose={onClose} footer={<>
      <button className="btn" onClick={onClose}>Close</button>
      {!result && <button className="btn primary" disabled={busy} onClick={async () => {
        const f = ref.current?.files?.[0];
        if (!f) { setError(new Error('Choose a CSV file')); return; }
        setBusy(true); setError(null);
        try { setResult(await post('/api/leads/import', { csv: await f.text() })); } catch (e) { setError(e); } finally { setBusy(false); }
      }}>{busy ? 'Importing…' : 'Import'}</button>}
    </>}>
      <p className="muted">The first row must be a header. Recognised columns include <code>customer_name</code>, <code>mobile</code>, <code>email</code>, <code>city</code>, <code>state</code>, <code>building_name</code>, <code>lift_type</code>, <code>floors</code>, <code>estimated_budget</code> and <code>source</code>. Each row is validated; possible duplicates are flagged for review, not merged.</p>
      <ErrorBox error={error} />
      {!result ? <input ref={ref} type="file" accept=".csv,text/csv" className="input" /> : (
        <div className="stack">
          <div className="alert good">{result.created} lead(s) created · {result.duplicates_flagged} flagged as possible duplicates</div>
          {result.errors.length > 0 && <div className="alert bad"><div><b>{result.errors.length} row(s) rejected</b><ul>{result.errors.slice(0, 50).map((e: any) => <li key={e.row}>Row {e.row}: {e.message}</li>)}</ul></div></div>}
        </div>
      )}
    </Modal>
  );
}

export function LeadDetailPage() {
  const { id } = useParams();
  const { can } = useAuth();
  const { data: l, error, reload } = useApi(`/api/leads/${id}`);
  const meta = useApi('/api/leads-meta');
  const [modal, setModal] = useState<string | null>(null);
  const navigate = useNavigate();
  useRecordVisit('lead', id);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!l) return <Loading rows={8} />;
  const stages = (meta.data?.stages ?? []).filter((s: any) => s.active && s.key !== 'on_hold');
  const closed = !!l.opportunity_id || l.stage_key === 'lost' || !!l.archived_at;
  return (
    <>
      <PageHeader title={l.customer_name} crumbs={[{ to: '/leads', label: 'Leads' }]}
        sub={<>{l.number} · <Pill value={l.stage_key}>{l.stage_name}</Pill> · <Pill value={l.priority} /> · owner {l.owner_name}{l.archived_at && <> · <Pill value="archived" /></>}</>}
        actions={<>
          <FavoriteButton type="lead" id={l.id} />
          {can('leads.edit') && !closed && <button className="btn" onClick={() => setModal('edit')}>Edit</button>}
          {can('leads.assign') && !closed && <button className="btn" onClick={() => setModal('assign')}>Reassign</button>}
          {can('leads.edit') && !closed && <button className="btn" onClick={() => setModal('survey')}>Record site survey</button>}
          {can('leads.archive') && !l.archived_at && !l.opportunity_id && <button className="btn danger" onClick={() => setModal('archive')}>Archive</button>}
          {can('leads.archive') && l.archived_at && <ActionButton action={() => post(`/api/leads/${l.id}/restore`)} done={() => void reload()}>Restore</ActionButton>}
          {can('leads.convert') && !closed && <button className="btn primary" onClick={() => setModal('convert')}>Convert to opportunity</button>}
          {l.opportunity_id && <Link className="btn primary" to={`/opportunities/${l.opportunity_id}`}>Open opportunity</Link>}
        </>} />
      {stages.length > 0 && <div style={{ marginBottom: 16 }}><StagePath stages={stages} current={l.stage_key} bad={l.stage_key === 'lost'} /></div>}
      {!closed && can('leads.edit') && (
        <div className="row wrap" style={{ marginBottom: 16 }}>
          <span className="muted small">Move to stage:</span>
          <select className="input" style={{ width: 'auto' }} value="" aria-label="Change stage" onChange={async (e) => {
            const stage = e.target.value; if (!stage) return;
            const reason = stage === 'lost' ? window.prompt('Why was this lead lost?') : null;
            if (stage === 'lost' && !reason) return;
            try { await post(`/api/leads/${l.id}/stage`, { stage, reason }); void reload(); } catch (err) { alert(errorText(err)); }
          }}>
            <option value="">Choose…</option>
            {(meta.data?.stages ?? []).filter((s: any) => s.active && s.key !== l.stage_key && s.key !== 'converted').map((s: any) => <option key={s.key} value={s.key}>{s.name}</option>)}
          </select>
        </div>
      )}
      {l.duplicates?.some((d: any) => d.status === 'open') && (
        <Card title="Possible duplicates" className="warn-card">
          <div className="table-wrap"><table className="t"><thead><tr><th>Lead</th><th>Match</th><th /></tr></thead><tbody>
            {l.duplicates.filter((d: any) => d.status === 'open').map((d: any) => (
              <tr key={d.id}>
                <td><Link to={`/leads/${d.candidate_lead_id}`}>{d.candidate_number ?? 'Lead'} · {d.candidate_name ?? ''}</Link></td>
                <td>{(d.reasons ?? []).map(label).join(', ')} · score {d.score}</td>
                <td className="row" style={{ justifyContent: 'flex-end' }}>{can('leads.review_duplicates') && <>
                  <ActionButton className="btn sm" action={() => post(`/api/lead-duplicates/${d.id}/review`, { decision: 'dismissed' })} done={() => void reload()}>Not a duplicate</ActionButton>
                  <ActionButton className="btn sm danger" confirm="Archive this lead as a duplicate?" action={() => post(`/api/lead-duplicates/${d.id}/review`, { decision: 'confirmed' })} done={() => void reload()}>Confirm duplicate</ActionButton>
                </>}</td>
              </tr>))}
          </tbody></table></div>
        </Card>
      )}
      <div className="detail">
        <div className="stack">
          <Card title="Lead details">
            <KV items={[
              ['Mobile', <a href={`tel:${l.mobile}`}>{l.mobile}</a>], ['Email', l.email && <a href={`mailto:${l.email}`}>{l.email}</a>], ['WhatsApp', l.whatsapp],
              ['Category', label(l.customer_category)], ['Source', l.source_name], ['Building', l.building_name], ['Builder', l.builder_name],
              ['Site address', [l.site_address, l.city, l.state, l.pin_code].filter(Boolean).join(', ')],
              ['Location', l.latitude ? <a href={`https://www.openstreetmap.org/?mlat=${l.latitude}&mlon=${l.longitude}#map=17/${l.latitude}/${l.longitude}`} target="_blank" rel="noreferrer">{l.latitude}, {l.longitude}</a> : null],
              ['Property', label(l.property_type)], ['Floors', l.floors], ['Lift type', label(l.lift_type)], ['Budget', inr(l.estimated_budget)],
              ['Timeline', l.expected_timeline], ['Next follow-up', dateTime(l.next_follow_up_at)], ['Lost reason', l.lost_reason],
              ['Created', `${dateTime(l.created_at)} by ${l.created_by_name ?? '—'}`],
            ]} />
            {l.requirements && <><h4 style={{ marginTop: 12 }}>Requirements</h4><p style={{ whiteSpace: 'pre-wrap' }}>{l.requirements}</p></>}
          </Card>
          <ActivityPanel entityType="lead" entityId={l.id} onChange={reload} />
        </div>
        <div className="stack">
          {!closed && l.conversion_missing?.length > 0 && (
            <div className="alert warn"><Icon name="info" /><div><b>Needed before conversion</b><div className="small">{l.conversion_missing.map(label).join(', ')}</div></div></div>
          )}
          <Card title="Site surveys">
            {!l.site_surveys?.length ? <Empty title="No site survey yet" /> : l.site_surveys.map((s: any) => (
              <div key={s.id} style={{ marginBottom: 10 }}>
                <b>{date(s.survey_date)}</b> <span className="muted small">by {s.surveyed_by_name ?? '—'}</span>
                <div className="small">Shaft {s.shaft_width_mm ?? '—'} × {s.shaft_depth_mm ?? '—'} mm · pit {s.pit_depth_mm ?? '—'} mm · headroom {s.headroom_mm ?? '—'} mm · {s.floors ?? '—'} floors</div>
                {s.observations && <div className="small muted">{s.observations}</div>}
              </div>
            ))}
          </Card>
          <DocumentsPanel entityType="lead" entityId={l.id} defaultCategory="customer_document" />
          <AuditPanel entityType="lead" entityId={l.id} />
        </div>
      </div>

      {modal === 'edit' && <FormModal wide title="Edit lead" fields={leadFields(meta.data)} initial={pick(l, leadFields(meta.data))} onClose={() => setModal(null)} onSubmit={(v) => patch(`/api/leads/${l.id}`, v)} onDone={() => void reload()} />}
      {modal === 'assign' && <FormModal title="Reassign lead" onClose={() => setModal(null)} onDone={() => void reload()}
        fields={[{ name: 'owner_id', label: 'New owner', type: 'select', required: true, options: (meta.data?.owners ?? []).map((o: any) => ({ value: o.id, label: o.name })) }, { name: 'reason', label: 'Reason', type: 'textarea' }]}
        onSubmit={(v) => post(`/api/leads/${l.id}/assign`, v)} />}
      {modal === 'archive' && <FormModal title="Archive lead" submitLabel="Archive" onClose={() => setModal(null)} onDone={() => void reload()}
        fields={[{ name: 'reason', label: 'Reason', type: 'textarea', required: true }]} onSubmit={(v) => post(`/api/leads/${l.id}/archive`, v)} />}
      {modal === 'survey' && <FormModal wide title="Record site survey" onClose={() => setModal(null)} onDone={() => void reload()} initial={{ survey_date: new Date().toISOString().slice(0, 10), floors: l.floors ?? '' }}
        fields={surveyFields} onSubmit={(v) => post('/api/site-surveys', { ...v, lead_id: l.id })} />}
      {modal === 'convert' && <FormModal title="Convert to opportunity" submitLabel="Convert" onClose={() => setModal(null)} onDone={(r) => navigate(`/opportunities/${r.opportunity.id}`)}
        intro={<p className="muted">Creates (or links) the customer record and an opportunity. The lead becomes read-only.</p>}
        initial={{ opportunity_name: l.building_name ?? l.customer_name, expected_value: l.estimated_budget ?? '' }}
        fields={[{ name: 'opportunity_name', label: 'Opportunity name' }, { name: 'expected_value', label: 'Expected value (₹)', type: 'number', min: 0 }, { name: 'expected_close_date', label: 'Expected close date', type: 'date' }]}
        onSubmit={(v) => post(`/api/leads/${l.id}/convert`, v)} />}
    </>
  );
}

const surveyFields: FieldDef[] = [
  { name: 'survey_date', label: 'Survey date', type: 'date', required: true },
  { name: 'floors', label: 'Floors', type: 'number', min: 1 },
  { name: 'shaft_width_mm', label: 'Shaft width (mm)', type: 'number', min: 1 },
  { name: 'shaft_depth_mm', label: 'Shaft depth (mm)', type: 'number', min: 1 },
  { name: 'pit_depth_mm', label: 'Pit depth (mm)', type: 'number', min: 0 },
  { name: 'headroom_mm', label: 'Headroom (mm)', type: 'number', min: 0 },
  { name: 'machine_room', label: 'Machine room' },
  { name: 'power_supply', label: 'Power supply' },
  { name: 'latitude', label: 'Latitude', type: 'number' },
  { name: 'longitude', label: 'Longitude', type: 'number' },
  { name: 'observations', label: 'Observations', type: 'textarea' },
];

function pick(row: any, fields: FieldDef[]) {
  const out: Record<string, any> = {};
  for (const f of fields) {
    const v = row[f.name];
    out[f.name] = v === null || v === undefined ? '' : f.type === 'datetime' && v ? new Date(v).toISOString().slice(0, 16) : f.type === 'date' && v ? String(v).slice(0, 10) : v;
  }
  return out;
}

/* ================================================================== Customers */
const customerFields: FieldDef[] = [
  { name: 'name', label: 'Name', required: true },
  { name: 'category', label: 'Category', type: 'select', options: opts(CATEGORIES), required: true },
  { name: 'phone', label: 'Phone', type: 'tel' },
  { name: 'email', label: 'Email', type: 'email' },
  { name: 'whatsapp', label: 'WhatsApp', type: 'tel' },
  { name: 'gstin', label: 'GSTIN' },
  { name: 'address', label: 'Address', full: true },
  { name: 'city', label: 'City' },
  { name: 'state', label: 'State' },
  { name: 'pin_code', label: 'PIN code' },
];

export function CustomersPage() {
  const { can } = useAuth();
  const [create, setCreate] = useState(false);
  const navigate = useNavigate();
  return (
    <>
      <PageHeader title="Customers" sub="Buyers and building owners, with their projects, lifts and service history."
        actions={can('customers.edit') && <button className="btn primary" onClick={() => setCreate(true)}><Icon name="plus" />New customer</button>} />
      <ListView endpoint="/api/customers" module="customers" rowLink={(r) => `/customers/${r.id}`}
        filters={[{ key: 'category', label: 'Category', options: opts(CATEGORIES) }]}
        columns={[
          { key: 'name', label: 'Customer', sort: 'name', render: (r) => <><b>{r.name}</b><div className="muted small">{r.number}</div></> },
          { key: 'category', label: 'Category', render: (r) => label(r.category) },
          { key: 'phone', label: 'Phone' },
          { key: 'city', label: 'City', render: (r) => [r.city, r.state].filter(Boolean).join(', ') || '—' },
          { key: 'project_count', label: 'Projects', align: 'right' },
          { key: 'asset_count', label: 'Lifts', align: 'right' },
        ]} />
      {create && <FormModal wide title="New customer" fields={customerFields} initial={{ category: 'individual' }} onClose={() => setCreate(false)} onSubmit={(v) => post('/api/customers', v)} onDone={(r) => navigate(`/customers/${r.id}`)} />}
    </>
  );
}

export function CustomerDetailPage() {
  const { id } = useParams();
  const { can } = useAuth();
  const { data: c, error, reload } = useApi(`/api/customers/${id}`);
  const [edit, setEdit] = useState(false);
  const [tab, setTab] = useState('opportunities');
  const navigate = useNavigate();
  useRecordVisit('customer', id);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!c) return <Loading rows={8} />;
  const tabs = [
    { key: 'opportunities', label: 'Opportunities', count: c.opportunities.length }, { key: 'quotations', label: 'Quotations', count: c.quotations.length },
    { key: 'projects', label: 'Projects', count: c.projects.length }, { key: 'payments', label: 'Payments', count: c.payments.length },
    { key: 'assets', label: 'Lifts', count: c.assets.length }, { key: 'tickets', label: 'Service', count: c.tickets.length }, { key: 'leads', label: 'Leads', count: c.leads.length },
  ];
  const lists: Record<string, { cols: [string, (r: any) => any][]; link: (r: any) => string }> = {
    opportunities: { cols: [['Opportunity', (r) => `${r.number} · ${r.name}`], ['Stage', (r) => <Pill value={r.stage_key} />], ['Value', (r) => inr(r.expected_value)]], link: (r) => `/opportunities/${r.id}` },
    quotations: { cols: [['Quotation', (r) => `${r.number} · ${r.title ?? ''}`], ['Status', (r) => <Pill value={r.status} />], ['Created', (r) => date(r.created_at)]], link: (r) => `/quotations/${r.id}` },
    projects: { cols: [['Project', (r) => `${r.number} · ${r.name}`], ['Status', (r) => <Pill value={r.status} />], ['Contract', (r) => inr(r.contract_value)]], link: (r) => `/projects/${r.id}` },
    payments: { cols: [['Payment', (r) => r.number], ['Status', (r) => <Pill value={r.status} />], ['Amount', (r) => inr(r.amount)], ['Date', (r) => date(r.payment_date)]], link: (r) => `/payments/${r.id}` },
    assets: { cols: [['Lift', (r) => `${r.number} · ${label(r.lift_category)}`], ['Status', (r) => <Pill value={r.status} />], ['Warranty to', (r) => date(r.warranty_end)]], link: (r) => `/assets/${r.id}` },
    tickets: { cols: [['Ticket', (r) => `${r.number} · ${r.complaint ?? ''}`], ['Severity', (r) => <Pill value={r.severity} />], ['Status', (r) => <Pill value={r.status} />]], link: (r) => `/tickets/${r.id}` },
    leads: { cols: [['Lead', (r) => `${r.number} · ${r.customer_name}`], ['Stage', (r) => <Pill value={r.stage_key} />], ['Created', (r) => date(r.created_at)]], link: (r) => `/leads/${r.id}` },
  };
  const cur = lists[tab];
  const rows: any[] = c[tab] ?? [];
  return (
    <>
      <PageHeader title={c.name} crumbs={[{ to: '/customers', label: 'Customers' }]} sub={`${c.number} · ${label(c.category)} · lifetime verified payments ${inr(c.lifetime_value)}`}
        actions={<><FavoriteButton type="customer" id={c.id} />{can('customers.edit') && <button className="btn" onClick={() => setEdit(true)}>Edit</button>}</>} />
      <div className="detail">
        <div className="stack">
          <Card flush title={<Tabs tabs={tabs} value={tab} onChange={setTab} />}>
            {!rows.length ? <div className="card-b"><Empty title={`No ${tabs.find((t) => t.key === tab)?.label.toLowerCase()}`} /></div> : (
              <div className="table-wrap"><table className="t"><thead><tr>{cur.cols.map(([h]) => <th key={h}>{h}</th>)}</tr></thead>
                <tbody>{rows.map((r) => <tr key={r.id} className="click" tabIndex={0} onClick={() => navigate(cur.link(r))} onKeyDown={(e) => e.key === 'Enter' && navigate(cur.link(r))}>{cur.cols.map(([h, f]) => <td key={h}>{f(r)}</td>)}</tr>)}</tbody></table></div>
            )}
          </Card>
          <ActivityPanel entityType="customer" entityId={c.id} />
        </div>
        <div className="stack">
          <Card title="Contact">
            <KV items={[['Phone', c.phone && <a href={`tel:${c.phone}`}>{c.phone}</a>], ['Email', c.email && <a href={`mailto:${c.email}`}>{c.email}</a>], ['WhatsApp', c.whatsapp], ['GSTIN', c.gstin],
              ['Address', [c.address, c.city, c.state, c.pin_code].filter(Boolean).join(', ')], ['Since', date(c.created_at)]]} />
          </Card>
          <DocumentsPanel entityType="customer" entityId={c.id} defaultCategory="customer_document" />
          <AuditPanel entityType="customer" entityId={c.id} />
        </div>
      </div>
      {edit && <FormModal wide title="Edit customer" fields={customerFields} initial={pick(c, customerFields)} onClose={() => setEdit(false)} onSubmit={(v) => patch(`/api/customers/${c.id}`, v)} onDone={() => void reload()} />}
    </>
  );
}

/* ================================================================== Opportunities */
function oppFields(customers: any[], owners: any[]): FieldDef[] {
  return [
    { name: 'name', label: 'Name', required: true },
    { name: 'customer_id', label: 'Customer', type: 'select', required: true, options: customers.map((c) => ({ value: c.id, label: `${c.name} (${c.number})` })) },
    { name: 'owner_id', label: 'Owner', type: 'select', options: owners.map((o) => ({ value: o.id, label: o.name })) },
    { name: 'expected_value', label: 'Expected value (₹)', type: 'number', min: 0, required: true },
    { name: 'expected_close_date', label: 'Expected close', type: 'date' },
    { name: 'probability', label: 'Probability (%)', type: 'number', min: 0, max: 100, help: 'Leave empty to use the stage default' },
    { name: 'product_category', label: 'Product category', type: 'select', options: opts(LIFT_TYPES) },
    { name: 'decision_status', label: 'Decision status', type: 'select', options: opts(['evaluating', 'shortlisted', 'negotiating', 'decided', 'on_hold']) },
    { name: 'expected_profit', label: 'Expected profit (₹)', type: 'number' },
    { name: 'site_address', label: 'Site address', full: true },
    { name: 'city', label: 'City' },
    { name: 'state', label: 'State' },
    { name: 'competitor_info', label: 'Competition', type: 'textarea' },
  ];
}

export function OpportunitiesPage() {
  const [sp, setSp] = useSearchParams();
  const view = sp.get('view') ?? 'board';
  const { can } = useAuth();
  const meta = useApi('/api/leads-meta');
  const [create, setCreate] = useState(false);
  const customers = useApi(create ? '/api/customers?pageSize=200&sort=name&dir=asc' : null);
  const navigate = useNavigate();
  return (
    <>
      <PageHeader title="Opportunities" sub="Qualified deals moving towards an accepted quotation."
        actions={<>
          <div className="seg" role="group" aria-label="View">
            <button className={`btn sm ${view === 'board' ? 'active' : ''}`} onClick={() => setSp({ view: 'board' })}><Icon name="kanban" />Board</button>
            <button className={`btn sm ${view === 'list' ? 'active' : ''}`} onClick={() => setSp({ view: 'list' })}><Icon name="list" />List</button>
            <button className={`btn sm ${view === 'forecast' ? 'active' : ''}`} onClick={() => setSp({ view: 'forecast' })}><Icon name="chart" />Forecast</button>
          </div>
          {can('opportunities.edit') && <button className="btn primary" onClick={() => setCreate(true)}><Icon name="plus" />New opportunity</button>}
        </>} />
      {view === 'board' ? <Pipeline /> : view === 'forecast' ? <Forecast /> : (
        <ListView endpoint="/api/opportunities" module="opportunities" rowLink={(r) => `/opportunities/${r.id}`} extraParams={{ view: 'list' }}
          filters={[{ key: 'product_category', label: 'Product', options: opts(LIFT_TYPES) }, ...(meta.data?.owners?.length > 1 ? [{ key: 'owner_id', label: 'Owner', options: meta.data.owners.map((o: any) => ({ value: o.id, label: o.name })) }] : [])]}
          columns={[
            { key: 'name', label: 'Opportunity', sort: 'name', render: (r) => <><b>{r.name}</b><div className="muted small">{r.number} · {r.customer_name}</div></> },
            { key: 'stage_name', label: 'Stage', render: (r) => <Pill value={r.stage_key}>{r.stage_name}</Pill> },
            { key: 'expected_value', label: 'Value', align: 'right', sort: 'expected_value', render: (r) => inr(r.expected_value) },
            { key: 'probability', label: 'Prob.', align: 'right', render: (r) => `${r.probability}%` },
            { key: 'weighted_value', label: 'Weighted', align: 'right', render: (r) => inrShort(r.weighted_value) },
            { key: 'expected_close_date', label: 'Close', sort: 'expected_close_date', render: (r) => date(r.expected_close_date) },
            { key: 'owner_name', label: 'Owner' },
            { key: 'quotation_count', label: 'Quotes', align: 'right' },
          ]} />
      )}
      {create && customers.data && <FormModal wide title="New opportunity" fields={oppFields(customers.data.rows, meta.data?.owners ?? [])} onClose={() => setCreate(false)}
        onSubmit={(v) => post('/api/opportunities', v)} onDone={(r) => navigate(`/opportunities/${r.id}`)} />}
    </>
  );
}

function Pipeline() {
  const { data, error, reload } = useApi('/api/opportunities/pipeline');
  const { can } = useAuth();
  const toast = useToast();
  const [drag, setDrag] = useState<string | null>(null);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!data) return <Loading />;
  const move = async (oppId: string, stage: string) => {
    const reason = stage === 'lost' ? window.prompt('Why was this opportunity lost?') : null;
    if (stage === 'lost' && !reason) return;
    try { await post(`/api/opportunities/${oppId}/stage`, { stage, reason }); toast('Stage updated', 'good'); void reload(); } catch (e) { toast(errorText(e), 'bad'); }
  };
  return (
    <div className="kanban" aria-label="Opportunity pipeline">
      {data.stages.map((s: any) => (
        <section key={s.key} className="lane" onDragOver={(e) => can('opportunities.edit') && e.preventDefault()} onDrop={() => { if (drag) void move(drag, s.key); setDrag(null); }}>
          <div className="lane-h"><b>{s.name}</b><span className="muted small">{s.count} · {inrShort(s.value)}</span></div>
          {s.items.map((o: any) => (
            <Link key={o.id} to={`/opportunities/${o.id}`} className="kcard" draggable={can('opportunities.edit')} onDragStart={() => setDrag(o.id)}>
              <b>{o.name}</b>
              <div className="small muted">{o.customer_name}</div>
              <div className="row small"><span>{inrShort(o.expected_value)}</span><span className="spacer" /><span className="muted">{o.probability}%</span></div>
              {o.expected_close_date && <div className="small muted">Close {date(o.expected_close_date)}</div>}
            </Link>
          ))}
          {!s.items.length && <div className="muted small" style={{ padding: 8 }}>No deals</div>}
        </section>
      ))}
    </div>
  );
}

function Forecast() {
  const { data, error } = useApi<any[]>('/api/opportunities/forecast');
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Loading />;
  return (
    <Card title="Forecast by expected close month" flush>
      {!data.length ? <div className="card-b"><Empty title="No open opportunities with a close date" /></div> : (
        <div className="table-wrap"><table className="t"><thead><tr><th>Month</th><th className="num">Opportunities</th><th className="num">Pipeline value</th><th className="num">Weighted value</th></tr></thead>
          <tbody>{data.map((m) => <tr key={m.month}><td>{m.month}</td><td className="num">{num(m.opportunities)}</td><td className="num">{inr(m.pipeline_value)}</td><td className="num">{inr(m.weighted_value)}</td></tr>)}</tbody></table></div>
      )}
      <div className="card-b muted small">Weighted value = expected value × stage probability. It is an estimate, not a commitment.</div>
    </Card>
  );
}

export function OpportunityDetailPage() {
  const { id } = useParams();
  const { can } = useAuth();
  const { data: o, error, reload } = useApi(`/api/opportunities/${id}`);
  const meta = useApi('/api/leads-meta');
  const [modal, setModal] = useState<string | null>(null);
  const customers = useApi(modal === 'edit' ? '/api/customers?pageSize=200&sort=name&dir=asc' : null);
  const navigate = useNavigate();
  const toast = useToast();
  useRecordVisit('opportunity', id);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!o) return <Loading rows={8} />;
  const closed = o.stages.find((s: any) => s.key === o.stage_key)?.is_closed;
  const openStages = o.stages.filter((s: any) => !s.is_closed || s.key === o.stage_key || s.key === 'won');
  return (
    <>
      <PageHeader title={o.name} crumbs={[{ to: '/opportunities', label: 'Opportunities' }]}
        sub={<>{o.number} · <Link to={`/customers/${o.customer_id}`}>{o.customer_name}</Link> · <Pill value={o.stage_key}>{o.stage_name}</Pill> · owner {o.owner_name}</>}
        actions={<>
          <FavoriteButton type="opportunity" id={o.id} />
          {can('opportunities.edit') && !closed && <button className="btn" onClick={() => setModal('edit')}>Edit</button>}
          {can('leads.edit', 'opportunities.edit') && !closed && <button className="btn" onClick={() => setModal('survey')}>Record site survey</button>}
          {can('quotations.create') && !closed && <button className="btn primary" onClick={() => navigate(`/quotations/new?opportunity_id=${o.id}`)}><Icon name="plus" />New quotation</button>}
          {o.project && <Link className="btn primary" to={`/projects/${o.project.id}`}>Open project</Link>}
        </>} />
      <div style={{ marginBottom: 16 }}><StagePath stages={openStages} current={o.stage_key} bad={o.stage_key === 'lost'} /></div>
      {can('opportunities.edit') && !closed && (
        <div className="row wrap" style={{ marginBottom: 16 }}>
          <span className="muted small">Move to stage:</span>
          <select className="input" style={{ width: 'auto' }} value="" aria-label="Change stage" onChange={async (e) => {
            const stage = e.target.value; if (!stage) return;
            const reason = stage === 'lost' ? window.prompt('Why was this opportunity lost?') : null;
            if (stage === 'lost' && !reason) return;
            try { await post(`/api/opportunities/${o.id}/stage`, { stage, reason }); void reload(); } catch (err) { toast(errorText(err), 'bad'); }
          }}>
            <option value="">Choose…</option>
            {o.stages.filter((s: any) => s.key !== o.stage_key).map((s: any) => <option key={s.key} value={s.key}>{s.name}</option>)}
          </select>
          <span className="muted small">Won is set automatically when a quotation is accepted.</span>
        </div>
      )}
      <div className="detail">
        <div className="stack">
          <Card title="Quotations" flush actions={can('quotations.create') && !closed && <Link className="btn sm" to={`/quotations/new?opportunity_id=${o.id}`}><Icon name="plus" />New</Link>}>
            {!o.quotations.length ? <div className="card-b"><Empty title="No quotations yet" /></div> : (
              <div className="table-wrap"><table className="t"><thead><tr><th>Quotation</th><th>Version</th><th>Status</th><th className="num">Total</th><th>Valid until</th></tr></thead>
                <tbody>{o.quotations.map((q: any) => <tr key={q.id} className="click" onClick={() => navigate(`/quotations/${q.id}`)}><td><b>{q.number}</b><div className="muted small">{q.title}</div></td><td>v{q.version_no}</td><td><Pill value={q.status} /></td><td className="num">{inr(q.total)}</td><td>{date(q.valid_until)}</td></tr>)}</tbody></table></div>
            )}
          </Card>
          <ActivityPanel entityType="opportunity" entityId={o.id} onChange={reload} />
        </div>
        <div className="stack">
          <Card title="Deal">
            <KV items={[['Expected value', inr(o.expected_value)], ['Probability', `${o.probability}%`], ['Weighted', inr(Number(o.expected_value) * o.probability / 100)],
              ['Expected close', date(o.expected_close_date)], ['Product', label(o.product_category)], ['Decision status', label(o.decision_status)],
              ['Expected profit', inr(o.expected_profit)], ['Site', [o.site_address, o.city, o.state].filter(Boolean).join(', ')], ['Competition', o.competitor_info],
              ['Lost reason', o.lost_reason], ['From lead', o.lead_id && <Link to={`/leads/${o.lead_id}`}>{o.lead_number}</Link>],
              ['Customer contact', [o.customer_phone, o.customer_email].filter(Boolean).join(' · ')]]} />
            {o.lift_spec && Object.keys(o.lift_spec).length > 0 && <><h4 style={{ marginTop: 12 }}>Requirement</h4><KV items={Object.entries(o.lift_spec).map(([k, v]) => [label(k), String(v)])} /></>}
          </Card>
          {o.site_surveys.length > 0 && <Card title="Site surveys">{o.site_surveys.map((s: any) => <div key={s.id} className="small" style={{ marginBottom: 8 }}><b>{date(s.survey_date)}</b> · shaft {s.shaft_width_mm ?? '—'}×{s.shaft_depth_mm ?? '—'} mm · pit {s.pit_depth_mm ?? '—'} mm{s.observations && <div className="muted">{s.observations}</div>}</div>)}</Card>}
          <DocumentsPanel entityType="opportunity" entityId={o.id} defaultCategory="technical_drawing" />
          <AuditPanel entityType="opportunity" entityId={o.id} />
        </div>
      </div>
      {modal === 'edit' && customers.data && <FormModal wide title="Edit opportunity" fields={oppFields(customers.data.rows, meta.data?.owners ?? [])} initial={pick(o, oppFields([], []))}
        onClose={() => setModal(null)} onSubmit={(v) => patch(`/api/opportunities/${o.id}`, v)} onDone={() => void reload()} />}
      {modal === 'survey' && <FormModal wide title="Record site survey" onClose={() => setModal(null)} onDone={() => void reload()} initial={{ survey_date: new Date().toISOString().slice(0, 10) }}
        fields={surveyFields} onSubmit={(v) => post('/api/site-surveys', { ...v, opportunity_id: o.id })} />}
    </>
  );
}

/* ================================================================== Tasks */
export function TasksPage() {
  const { data, error, reload } = useApi<any[]>('/api/tasks');
  const navigate = useNavigate();
  const ROUTE: Record<string, string> = { lead: 'leads', customer: 'customers', opportunity: 'opportunities', quotation: 'quotations', project: 'projects', partner: 'partners', service_ticket: 'tickets', asset: 'assets' };
  return (
    <>
      <PageHeader title="My tasks" sub="Open follow-ups and tasks assigned to you, oldest due first." />
      <ErrorBox error={error} retry={reload} />
      {!data ? <Loading /> : !data.length ? <Card><Empty title="Nothing open">Tasks and follow-ups you log against records appear here.</Empty></Card> : (
        <Card flush>
          <div className="table-wrap"><table className="t"><thead><tr><th>Task</th><th>Record</th><th>Due</th><th /></tr></thead><tbody>
            {data.map((t) => (
              <tr key={t.id}>
                <td><b>{t.subject}</b><div className="muted small">{label(t.type)}{t.body ? ` · ${t.body}` : ''}</div></td>
                <td>{ROUTE[t.entity_type] ? <a href="#" onClick={(e) => { e.preventDefault(); navigate(`/${ROUTE[t.entity_type]}/${t.entity_id}`); }}>{t.entity_label ?? label(t.entity_type)}</a> : label(t.entity_type)}</td>
                <td>{t.due_at ? <span className={new Date(t.due_at) < new Date() ? 'bad-text' : ''}>{dateTime(t.due_at)}</span> : '—'}</td>
                <td className="num"><ActionButton className="btn sm" action={() => post(`/api/activities/${t.id}/complete`, {})} done={() => void reload()}>Mark done</ActionButton></td>
              </tr>))}
          </tbody></table></div>
        </Card>
      )}
    </>
  );
}

export { pick, api };
