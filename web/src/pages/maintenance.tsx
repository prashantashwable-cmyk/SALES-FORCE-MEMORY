import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { patch, post } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { date, dateTime, inr, label, today } from '../lib/format';
import { ActionButton, Card, Empty, ErrorBox, FormModal, KV, ListView, Loading, Modal, PageHeader, Pill, Tabs, Timeline, opts, useToast } from '../components/ui';
import { ActivityPanel, AuditPanel, DocumentsPanel, useRecordVisit } from '../components/record';
import { Icon } from '../components/icons';

const AMC_TYPES = ['comprehensive', 'non_comprehensive', 'on_call', 'preventive'] as const;
const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
const TICKET_STATUSES = ['new', 'acknowledged', 'assigned', 'technician_dispatched', 'work_in_progress', 'parts_required', 'resolved', 'customer_confirmation', 'closed', 'reopened'] as const;

const STATUS_VERB: Record<string, string> = { acknowledged: 'Acknowledge', technician_dispatched: 'Dispatch technician', work_in_progress: 'Start work', parts_required: 'Waiting for parts',
  resolved: 'Resolve', customer_confirmation: 'Ask customer to confirm', closed: 'Close', reopened: 'Reopen' };

const amcCell = (s: string | null) => {
  if (!s) return <span className="muted small">No active AMC</span>;
  const [num, type, end] = s.split('|');
  return <span className="small">{num} · {label(type)}<div className="muted">to {date(end)}</div></span>;
};

/* ------------------------------------------------------------------ Lifts & AMC hub */

export function AssetsPage() {
  const { can } = useAuth();
  const [sp, setSp] = useSearchParams();
  const tab = sp.get('tab') ?? 'lifts';
  const [newAmc, setNewAmc] = useState(false);
  const navigate = useNavigate();
  return (
    <>
      <PageHeader title="Lifts & AMC" sub="Every handed-over lift becomes an asset with its serials, warranty, AMC history and service record."
        actions={can('maintenance.manage') && <button className="btn primary" onClick={() => setNewAmc(true)}><Icon name="plus" />New AMC contract</button>} />
      <Tabs value={tab} onChange={(k) => setSp(new URLSearchParams({ tab: k }), { replace: true })}
        tabs={[{ key: 'lifts', label: 'Lifts' }, { key: 'amc', label: 'AMC contracts' }, { key: 'pm', label: 'Preventive maintenance' }, { key: 'parts', label: 'Spare parts' }]} />
      {tab === 'lifts' && <ListView endpoint="/api/assets" module="assets" defaultSort="created_at" rowLink={(r) => `/assets/${r.id}`}
        filters={[{ key: 'status', label: 'Status', options: opts(['active', 'under_repair', 'decommissioned']) }]}
        columns={[
          { key: 'number', label: 'Lift', render: (r) => <><b>{r.number}</b><div className="muted small">{label(r.lift_category)} · {label(r.system_type)} · {r.capacity ?? '—'} · {r.stops ?? '—'} stops</div></> },
          { key: 'customer_name', label: 'Customer / site', render: (r) => <>{r.customer_name}<div className="muted small">{r.city} · {r.project_number}</div></> },
          { key: 'warranty_end', label: 'Warranty', render: (r) => r.under_warranty ? <Pill value="active" tone="good">Until {date(r.warranty_end)}</Pill> : <span className="muted small">{r.warranty_end ? `Ended ${date(r.warranty_end)}` : '—'}</span> },
          { key: 'active_amc', label: 'AMC', render: (r) => amcCell(r.active_amc) },
          { key: 'service_partner_name', label: 'Service partner', render: (r) => r.service_partner_name ?? <span className="muted">AIEC direct</span> },
          { key: 'status', label: 'Status', render: (r) => <Pill value={r.status} /> },
        ]} />}
      {tab === 'amc' && <ListView endpoint="/api/amc-contracts" module="amc" defaultSort="created_at" rowLink={(r) => `/amc/${r.id}`}
        filters={[{ key: 'status', label: 'Status', options: opts(['draft', 'pending_approval', 'active', 'expired', 'renewed', 'cancelled']) }, { key: 'contract_type', label: 'Type', options: opts([...AMC_TYPES, 'warranty']) }]}
        columns={[
          { key: 'number', label: 'Contract', render: (r) => <><b>{r.number}</b><div className="muted small">{r.asset_number} · {label(r.contract_type)}</div></> },
          { key: 'customer_name', label: 'Customer' },
          { key: 'period', label: 'Period', render: (r) => <span className="small">{date(r.start_date)} → {date(r.end_date)}</span> },
          { key: 'days_to_expiry', label: 'Expires in', align: 'right', render: (r) => r.status === 'active' ? <span className={r.days_to_expiry <= 30 ? 'bad-text' : ''}>{r.days_to_expiry} days</span> : '—' },
          { key: 'contract_value', label: 'Value', align: 'right', render: (r) => <>{inr(Number(r.contract_value) - Number(r.discount_amount))}{Number(r.discount_amount) > 0 && <div className="muted small">disc {inr(r.discount_amount)}</div>}</> },
          { key: 'partner_name', label: 'Responsible', render: (r) => r.partner_name ?? 'AIEC' },
          { key: 'status', label: 'Status', render: (r) => <Pill value={r.status} /> },
        ]} />}
      {tab === 'pm' && <PmList />}
      {tab === 'parts' && <PartsList />}
      {newAmc && <AmcModal onClose={() => setNewAmc(false)} onDone={(a) => navigate(`/amc/${a.id}`)} />}
    </>
  );
}

function AmcModal({ assetId, onClose, onDone }: { assetId?: string; onClose: () => void; onDone: (a: any) => void }) {
  const assets = useApi(assetId ? null : '/api/assets?pageSize=100');
  const meta = useApi('/api/maintenance-meta');
  const start = today();
  const end = new Date(Date.now() + 364 * 864e5).toISOString().slice(0, 10);
  return (
    <FormModal title="New AMC contract" wide submitLabel="Create draft" onClose={onClose} onDone={onDone}
      intro={<p className="muted">Created as a draft. Activating it generates the preventive maintenance schedule; discounts above the configured threshold need approval first.</p>}
      initial={{ asset_id: assetId ?? '', contract_type: 'comprehensive', start_date: start, end_date: end, visit_frequency_months: 1, discount_amount: 0 }}
      fields={[
        ...(assetId ? [] : [{ name: 'asset_id', label: 'Lift', type: 'select' as const, required: true, full: true, options: (assets.data?.rows ?? []).map((a: any) => ({ value: a.id, label: `${a.number} · ${a.customer_name} · ${a.city}` })) }]),
        { name: 'contract_type', label: 'Type', type: 'select', required: true, options: opts(AMC_TYPES) },
        { name: 'visit_frequency_months', label: 'PM visit every (months)', type: 'number', required: true, min: 1, max: 12 },
        { name: 'start_date', label: 'Start', type: 'date', required: true },
        { name: 'end_date', label: 'End', type: 'date', required: true },
        { name: 'contract_value', label: 'Contract value (₹)', type: 'number', required: true },
        { name: 'discount_amount', label: 'Discount (₹)', type: 'number' },
        { name: 'responsible_partner_id', label: 'Responsible partner (blank = lift’s service partner)', type: 'select', full: true, options: (meta.data?.partners ?? []).map((p: any) => ({ value: p.id, label: p.legal_name })) },
        { name: 'included_services', label: 'Included services', type: 'textarea' },
        { name: 'exclusions', label: 'Exclusions', type: 'textarea' },
      ]}
      onSubmit={(v) => post('/api/amc-contracts', v)} />
  );
}

function PmList() {
  const { can } = useAuth();
  const [sched, setSched] = useState<any>(null);
  const [bump, setBump] = useState(0);
  return (
    <>
      <ListView key={bump} endpoint="/api/pm-schedules" module="pm" defaultSort="due_date"
        filters={[{ key: 'status', label: 'Status', options: opts(['planned', 'scheduled', 'completed', 'overdue', 'cancelled']) }]}
        columns={[
          { key: 'due_date', label: 'Due', sort: 'due_date', render: (r) => <span className={r.status === 'overdue' ? 'bad-text' : ''}>{date(r.due_date)}</span> },
          { key: 'asset_number', label: 'Lift', render: (r) => <><Link to={`/assets/${r.asset_id}`}>{r.asset_number}</Link><div className="muted small">{r.amc_number}</div></> },
          { key: 'customer_name', label: 'Customer / site', render: (r) => <>{r.customer_name}<div className="muted small">{r.city}</div></> },
          { key: 'scheduled_date', label: 'Visit', render: (r) => r.scheduled_date ? <>{date(r.scheduled_date)}<div className="muted small">{r.technician_name}</div></> : '—' },
          { key: 'status', label: 'Status', render: (r) => <Pill value={r.status} /> },
          { key: 'actions', label: '', render: (r) => ['planned', 'overdue'].includes(r.status) && can('maintenance.manage', 'tickets.manage') ? <button className="btn sm" onClick={() => setSched(r)}>Schedule visit</button> : null },
        ]} />
      {sched && <ScheduleModal title={`PM visit · ${sched.asset_number}`} initialDate={sched.due_date?.slice(0, 10)} onClose={() => setSched(null)} onDone={() => setBump((b) => b + 1)}
        submit={(v) => post(`/api/pm-schedules/${sched.id}/schedule`, v)} />}
    </>
  );
}

function ScheduleModal({ title, initialDate, onClose, onDone, submit, withType }: { title: string; initialDate?: string; onClose: () => void; onDone: () => void; submit: (v: any) => Promise<any>; withType?: boolean }) {
  const meta = useApi('/api/maintenance-meta');
  return (
    <FormModal title={title} submitLabel="Schedule" onClose={onClose} onDone={onDone} initial={{ scheduled_date: initialDate && initialDate >= today() ? initialDate : today(), visit_type: 'breakdown' }}
      fields={[
        { name: 'scheduled_date', label: 'Date', type: 'date', required: true },
        { name: 'technician_id', label: 'Technician', type: 'select', required: true, options: (meta.data?.technicians ?? []).map((t: any) => ({ value: t.id, label: `${t.name}${t.partner_name ? ` · ${t.partner_name}` : ' · AIEC'}` })) },
        ...(withType ? [{ name: 'visit_type', label: 'Visit type', type: 'select' as const, required: true, options: opts(['breakdown', 'inspection']) }] : []),
      ]}
      onSubmit={submit} />
  );
}

function PartsList() {
  const { can } = useAuth();
  const [add, setAdd] = useState(false);
  const [stock, setStock] = useState<any>(null);
  const [bump, setBump] = useState(0);
  const manage = can('maintenance.manage');
  return (
    <>
      <ListView key={bump} endpoint="/api/spare-parts" module="spare_parts" defaultSort="code"
        toolbar={manage && <button className="btn sm primary" onClick={() => setAdd(true)}><Icon name="plus" />Add part</button>}
        columns={[
          { key: 'code', label: 'Code' }, { key: 'name', label: 'Part' },
          { key: 'unit_price', label: 'Unit price', align: 'right', render: (r) => inr(r.unit_price, true) },
          { key: 'stock_qty', label: 'In stock', align: 'right', render: (r) => <>{r.stock_qty}{r.low_stock && <div className="bad-text small">at / below reorder level ({r.reorder_level})</div>}</> },
          ...(manage ? [{ key: 'actions', label: '', render: (r: any) => <button className="btn sm" onClick={() => setStock(r)}>Adjust stock</button> }] : []),
        ]} />
      {add && <FormModal title="Add spare part" onClose={() => setAdd(false)} onDone={() => setBump((b) => b + 1)} initial={{ stock_qty: 0, reorder_level: 0 }}
        fields={[{ name: 'code', label: 'Code', required: true }, { name: 'name', label: 'Name', required: true }, { name: 'unit_price', label: 'Unit price (₹)', type: 'number', required: true },
          { name: 'stock_qty', label: 'Opening stock', type: 'number' }, { name: 'reorder_level', label: 'Reorder level', type: 'number' }]}
        onSubmit={(v) => post('/api/spare-parts', v)} />}
      {stock && <FormModal title={`Adjust stock · ${stock.name}`} onClose={() => setStock(null)} onDone={() => setBump((b) => b + 1)}
        intro={<p className="muted">Currently {stock.stock_qty} in stock. Use a negative number to write stock off. Every adjustment is audited.</p>}
        fields={[{ name: 'delta', label: 'Change (+/−)', type: 'number', required: true }, { name: 'reason', label: 'Reason', required: true }]}
        onSubmit={(v) => post(`/api/spare-parts/${stock.id}/stock`, v)} />}
    </>
  );
}

/* ------------------------------------------------------------------ Asset detail */

export function AssetDetailPage() {
  const { id } = useParams();
  useRecordVisit('asset', id);
  const { can } = useAuth();
  const { data: a, error, reload } = useApi(`/api/assets/${id}`);
  const meta = useApi(can('maintenance.manage') ? '/api/maintenance-meta' : null);
  const [modal, setModal] = useState<string | null>(null);
  const navigate = useNavigate();
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!a) return <Loading rows={6} />;
  const serials = a.serial_numbers && typeof a.serial_numbers === 'object' ? Object.entries(a.serial_numbers) : [];
  return (
    <>
      <PageHeader title={`${a.number} · ${label(a.lift_category)} lift`} crumbs={[{ to: '/assets', label: 'Lifts & AMC' }]}
        sub={<><Pill value={a.status} /> · {a.customer_name} · {a.city} · <Link to={`/projects/${a.project_id}`}>{a.project_number}</Link></>}
        actions={<>
          {can('maintenance.manage') && <button className="btn" onClick={() => setModal('edit')}>Service partner / status</button>}
          {can('maintenance.manage') && <button className="btn" onClick={() => setModal('amc')}>New AMC</button>}
          {can('tickets.create', 'tickets.manage') && <button className="btn primary" onClick={() => setModal('ticket')}><Icon name="plus" />Raise ticket</button>}
        </>} />
      <div className="detail">
        <div className="stack">
          <Card title="Lift">
            <KV items={[['Site', a.site_address], ['System', label(a.system_type)], ['Capacity', a.capacity ?? '—'], ['Stops', a.stops ?? '—'],
              ['Installed', date(a.installation_date)], ['Commissioned', date(a.commissioning_date)], ['Service partner', a.service_partner_name ?? 'AIEC direct'], ['Customer phone', a.customer_phone ?? '—'],
              ...serials.map(([k, v]) => [label(k), String(v)] as [string, string])]} />
          </Card>
          <Card title="Service tickets" flush>
            {a.tickets.length ? <div className="table-wrap"><table className="t"><tbody>{a.tickets.map((t: any) => (
              <tr key={t.id} className="click" onClick={() => navigate(`/tickets/${t.id}`)}><td><b>{t.number}</b><div className="muted small">{label(t.category)}</div></td><td>{t.complaint}</td>
                <td><Pill value={t.severity} /></td><td><Pill value={t.status} /></td><td className="small">{dateTime(t.reported_at)}</td></tr>))}</tbody></table></div>
              : <div className="card-b"><Empty title="No tickets" /></div>}
          </Card>
          <Card title="Visits" flush>
            {a.visits.length ? <div className="table-wrap"><table className="t"><tbody>{a.visits.map((v: any) => (
              <tr key={v.id}><td>{date(v.scheduled_date)}</td><td>{label(v.visit_type)}</td><td>{v.technician_name ?? '—'}</td><td><Pill value={v.status} /></td><td className="small">{v.work_done ?? v.findings ?? ''}</td></tr>))}</tbody></table></div>
              : <div className="card-b"><Empty title="No visits yet" /></div>}
          </Card>
        </div>
        <div className="stack">
          <Card title="Warranty">
            {a.warranties.length ? a.warranties.map((w: any) => <KV key={w.id} items={[['Period', `${date(w.start_date)} → ${date(w.end_date)}`], ['Terms', w.terms ?? '—']]} />)
              : <KV items={[['Period', a.warranty_start ? `${date(a.warranty_start)} → ${date(a.warranty_end)}` : '—']]} />}
          </Card>
          <Card title="AMC contracts">
            {a.amc_contracts.length ? a.amc_contracts.map((m: any) => (
              <div key={m.id} className="row" style={{ justifyContent: 'space-between', padding: '6px 0' }}>
                <span><Link to={`/amc/${m.id}`}>{m.number}</Link> <span className="muted small">{label(m.contract_type)} · {date(m.start_date)} → {date(m.end_date)}</span></span><Pill value={m.status} />
              </div>)) : <div className="muted small">No AMC yet.</div>}
          </Card>
          {a.pm_schedules.length > 0 && <Card title="Preventive maintenance">
            {a.pm_schedules.slice(0, 8).map((s: any) => <div key={s.id} className="row" style={{ justifyContent: 'space-between', padding: '4px 0' }}><span>{date(s.due_date)}</span><Pill value={s.status} /></div>)}
          </Card>}
          <DocumentsPanel entityType="asset" entityId={a.id} defaultCategory="service_report" />
          <AuditPanel entityType="asset" entityId={a.id} />
        </div>
      </div>
      {modal === 'edit' && <FormModal title="Service partner / status" onClose={() => setModal(null)} onDone={() => void reload()} initial={{ service_partner_id: a.service_partner_id ?? '', status: a.status }}
        fields={[{ name: 'service_partner_id', label: 'Service partner', type: 'select', options: (meta.data?.partners ?? []).map((p: any) => ({ value: p.id, label: p.legal_name })), help: 'Blank = serviced directly by AIEC' },
          { name: 'status', label: 'Status', type: 'select', required: true, options: opts(['active', 'under_repair', 'decommissioned']) }]}
        onSubmit={(v) => patch(`/api/assets/${a.id}`, { status: v.status, service_partner_id: v.service_partner_id || null })} />}
      {modal === 'amc' && <AmcModal assetId={a.id} onClose={() => setModal(null)} onDone={(m) => navigate(`/amc/${m.id}`)} />}
      {modal === 'ticket' && <TicketModal assetId={a.id} onClose={() => setModal(null)} onDone={(t) => navigate(`/tickets/${t.id}`)} />}
    </>
  );
}

/* ------------------------------------------------------------------ AMC detail */

export function AmcDetailPage() {
  const { id } = useParams();
  useRecordVisit('amc_contract', id);
  const { can } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const { data: m, error, reload } = useApi(`/api/amc-contracts/${id}`);
  const [modal, setModal] = useState<string | null>(null);
  const [sched, setSched] = useState<any>(null);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!m) return <Loading rows={6} />;
  const manage = can('maintenance.manage');
  return (
    <>
      <PageHeader title={`${m.number} · ${label(m.contract_type)} AMC`} crumbs={[{ to: '/assets?tab=amc', label: 'AMC contracts' }]}
        sub={<><Pill value={m.status} /> · <Link to={`/assets/${m.asset_id}`}>{m.asset_number}</Link> · {m.customer_name}</>}
        actions={manage && <>
          {['draft', 'pending_approval', 'active'].includes(m.status) && <button className="btn danger" onClick={() => setModal('cancel')}>Cancel</button>}
          {['active', 'expired'].includes(m.status) && <button className="btn" onClick={() => setModal('renew')}>Draft renewal</button>}
          {m.status === 'draft' && <ActionButton className="btn primary" action={() => post(`/api/amc-contracts/${m.id}/activate`)}
            done={(r: any) => { toast(r.status === 'active' ? 'Contract activated; PM schedule generated' : 'Discount needs approval — sent to approvers', r.status === 'active' ? 'good' : 'warn'); void reload(); }}>Activate</ActionButton>}
        </>} />
      {m.status === 'pending_approval' && <div className="alert warn" style={{ marginBottom: 16 }}><Icon name="alert" /><div>The discount is above the approval threshold. The contract activates once an approver signs off.</div></div>}
      <div className="detail">
        <div className="stack">
          <Card title="Contract">
            <KV items={[['Period', `${date(m.start_date)} → ${date(m.end_date)}`], ['Value', inr(m.contract_value, true)], ['Discount', inr(m.discount_amount, true)], ['Net', inr(Number(m.contract_value) - Number(m.discount_amount), true)],
              ['PM visit every', `${m.visit_frequency_months} month(s)`], ['Responsible', m.partner_name ?? 'AIEC'], ['Renewal date', date(m.renewal_date)], ['Included', m.included_services ?? '—'], ['Exclusions', m.exclusions ?? '—']]} />
          </Card>
          <Card title="Preventive maintenance schedule" flush>
            {m.pm_schedules.length ? <div className="table-wrap"><table className="t"><thead><tr><th>Due</th><th>Status</th><th /></tr></thead><tbody>{m.pm_schedules.map((s: any) => (
              <tr key={s.id}><td>{date(s.due_date)}</td><td><Pill value={s.status} /></td>
                <td>{['planned', 'overdue'].includes(s.status) && can('maintenance.manage', 'tickets.manage') && <button className="btn sm" onClick={() => setSched(s)}>Schedule visit</button>}</td></tr>))}</tbody></table></div>
              : <div className="card-b"><Empty title={m.status === 'draft' ? 'Generated when the contract is activated' : 'No PM schedule'} /></div>}
          </Card>
        </div>
        <div className="stack">
          <Card title="Visits under this contract">
            {m.visits.length ? m.visits.map((v: any) => <div key={v.id} className="row" style={{ justifyContent: 'space-between', padding: '4px 0' }}><span>{date(v.scheduled_date)} · {label(v.visit_type)}</span><Pill value={v.status} /></div>)
              : <div className="muted small">No visits yet.</div>}
          </Card>
          <DocumentsPanel entityType="amc_contract" entityId={m.id} defaultCategory="amc_contract" />
          <AuditPanel entityType="amc_contract" entityId={m.id} />
        </div>
      </div>
      {modal === 'renew' && <FormModal title={`Renew ${m.number}`} submitLabel="Create renewal draft" onClose={() => setModal(null)} onDone={(r) => navigate(`/amc/${r.id}`)}
        initial={{ contract_value: m.contract_value, discount_amount: 0, months: 12, contract_type: m.contract_type === 'warranty' ? 'comprehensive' : m.contract_type }}
        intro={<p className="muted">The renewal starts the day after {date(m.end_date)} and is created as a draft for review and activation.</p>}
        fields={[{ name: 'contract_type', label: 'Type', type: 'select', options: opts(AMC_TYPES) }, { name: 'months', label: 'Months', type: 'number', required: true, min: 1, max: 60 },
          { name: 'contract_value', label: 'Value (₹)', type: 'number', required: true }, { name: 'discount_amount', label: 'Discount (₹)', type: 'number' }]}
        onSubmit={(v) => post(`/api/amc-contracts/${m.id}/renew`, v)} />}
      {modal === 'cancel' && <FormModal title={`Cancel ${m.number}`} submitLabel="Cancel contract" onClose={() => setModal(null)} onDone={() => void reload()}
        fields={[{ name: 'reason', label: 'Reason', type: 'textarea', required: true }]} onSubmit={(v) => post(`/api/amc-contracts/${m.id}/cancel`, v)} />}
      {sched && <ScheduleModal title={`PM visit due ${date(sched.due_date)}`} initialDate={sched.due_date?.slice(0, 10)} onClose={() => setSched(null)} onDone={() => void reload()}
        submit={(v) => post(`/api/pm-schedules/${sched.id}/schedule`, v)} />}
    </>
  );
}

/* ------------------------------------------------------------------ Service tickets */

export function TicketModal({ assetId, onClose, onDone, portal }: { assetId?: string; onClose: () => void; onDone: (t: any) => void; portal?: boolean }) {
  const assets = useApi(assetId ? null : portal ? '/api/portal/summary' : '/api/assets?pageSize=100');
  const meta = useApi('/api/maintenance-meta');
  const assetRows = portal ? (assets.data?.assets ?? []) : (assets.data?.rows ?? []);
  return (
    <FormModal title="Raise service ticket" submitLabel="Raise ticket" onClose={onClose} onDone={onDone} initial={{ asset_id: assetId ?? '', severity: 'medium' }}
      intro={<p className="muted">Response and resolution targets are set from the severity. Trapped passengers or safety risks are <b>critical</b>.</p>}
      fields={[
        ...(assetId ? [] : [{ name: 'asset_id', label: 'Lift', type: 'select' as const, required: true, full: true, options: assetRows.map((a: any) => ({ value: a.id, label: `${a.number} · ${a.site_address ?? a.customer_name ?? ''}` })) }]),
        { name: 'category', label: 'Category', type: 'select', required: true, options: opts(meta.data?.categories ?? []) },
        { name: 'severity', label: 'Severity', type: 'select', required: true, options: opts(SEVERITIES) },
        { name: 'complaint', label: 'Complaint (one line)', required: true, full: true },
        { name: 'location', label: 'Where (wing / floor)', full: true },
        { name: 'description', label: 'Details', type: 'textarea' },
      ]}
      onSubmit={(v) => post('/api/service-tickets', v)} />
  );
}

export function TicketsPage() {
  const { can } = useAuth();
  const [create, setCreate] = useState(false);
  const navigate = useNavigate();
  return (
    <>
      <PageHeader title="Service tickets" sub="Breakdowns and complaints against installed lifts, with SLA targets by severity."
        actions={can('tickets.create', 'tickets.manage') && <button className="btn primary" onClick={() => setCreate(true)}><Icon name="plus" />Raise ticket</button>} />
      <ListView endpoint="/api/service-tickets" module="tickets" defaultSort="reported_at" rowLink={(r) => `/tickets/${r.id}`}
        filters={[{ key: 'status', label: 'Status', options: opts(TICKET_STATUSES) }, { key: 'severity', label: 'Severity', options: opts(SEVERITIES) }]}
        columns={[
          { key: 'number', label: 'Ticket', render: (r) => <><b>{r.number}</b><div className="muted small">{r.complaint}</div></> },
          { key: 'asset_number', label: 'Lift / customer', render: (r) => <>{r.asset_number}<div className="muted small">{r.customer_name} · {r.city}</div></> },
          { key: 'severity', label: 'Severity', sort: 'severity', render: (r) => <Pill value={r.severity} /> },
          { key: 'status', label: 'Status', render: (r) => <><Pill value={r.status} />{r.sla_breached && <div className="bad-text small">SLA breached</div>}</> },
          { key: 'assigned_to_name', label: 'Assigned', render: (r) => r.assigned_to_name ?? r.partner_name ?? <span className="muted">Unassigned</span> },
          { key: 'target_resolution_at', label: 'Resolve by', sort: 'target_resolution_at', render: (r) => dateTime(r.target_resolution_at) },
          { key: 'reported_at', label: 'Reported', sort: 'reported_at', render: (r) => dateTime(r.reported_at) },
        ]} />
      {create && <TicketModal onClose={() => setCreate(false)} onDone={(t) => navigate(`/tickets/${t.id}`)} />}
    </>
  );
}

export function TicketDetailPage({ base = '/tickets' }: { base?: string }) {
  const { id } = useParams();
  useRecordVisit('service_ticket', id);
  const { can, me } = useAuth();
  const { data: t, error, reload } = useApi(`/api/service-tickets/${id}`);
  const [modal, setModal] = useState<string | null>(null);
  const [complete, setComplete] = useState<any>(null);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!t) return <Loading rows={6} />;
  const manage = can('tickets.manage');
  const worker = manage || can('partner_portal.access') || t.assigned_to === me?.user.id;
  const statuses = (t.next_statuses as string[]).filter((s) => s !== 'assigned');
  const open = !['closed'].includes(t.status);
  const breached = !['resolved', 'customer_confirmation', 'closed'].includes(t.status) && t.target_resolution_at && new Date(t.target_resolution_at) < new Date();
  return (
    <>
      <PageHeader title={`${t.number} · ${t.complaint}`} crumbs={[{ to: base, label: 'Service tickets' }]}
        sub={<><Pill value={t.status} /> · <Pill value={t.severity} /> · {t.asset_number} · {t.customer_name} · {t.city}</>}
        actions={<>
          {manage && open && <button className="btn" onClick={() => setModal('assign')}>{t.assigned_to || t.assigned_partner_id ? 'Reassign' : 'Assign'}</button>}
          {worker && open && can('tickets.manage', 'tickets.work') && <button className="btn" onClick={() => setModal('visit')}>Schedule visit</button>}
          {worker && can('tickets.work', 'tickets.manage') && statuses.map((s) => (
            <button key={s} className={`btn ${s === 'resolved' || s === 'closed' ? 'primary' : ''}`} onClick={() => setModal(`status:${s}`)}>{STATUS_VERB[s] ?? label(s)}</button>))}
        </>} />
      {breached && <div className="alert bad" style={{ marginBottom: 16 }}><Icon name="alert" /><div>Resolution target {dateTime(t.target_resolution_at)} has passed.</div></div>}
      <div className="detail">
        <div className="stack">
          <Card title="Ticket">
            <KV items={[['Category', label(t.category)], ['Location', t.location ?? '—'], ['Site', t.site_address], ['Customer phone', t.customer_phone ?? '—'],
              ['Reported', dateTime(t.reported_at)], ['Respond by', dateTime(t.target_response_at)], ['Resolve by', dateTime(t.target_resolution_at)],
              ['Assigned to', t.assigned_to_name ?? t.partner_name ?? 'Unassigned'], ['Covered by', t.amc_number ?? (t.amc_id ? 'AMC' : 'Chargeable / warranty check')],
              ['Resolution', t.resolution ?? '—'], ['Customer rating', t.customer_rating ? `${'★'.repeat(t.customer_rating)}${'☆'.repeat(5 - t.customer_rating)}` : '—'], ['Reopened', t.reopen_count ? `${t.reopen_count} time(s)` : '—']]} />
            {t.description && <p style={{ whiteSpace: 'pre-wrap', marginTop: 12 }}>{t.description}</p>}
          </Card>
          <Card title="Visits" flush>
            {t.visits.length ? <div className="table-wrap"><table className="t"><thead><tr><th>Date</th><th>Technician</th><th>Status</th><th>Work</th><th /></tr></thead><tbody>{t.visits.map((v: any) => (
              <tr key={v.id}><td>{date(v.scheduled_date)}<div className="muted small">{label(v.visit_type)}</div></td><td>{v.technician_name ?? '—'}</td><td><Pill value={v.status} /></td>
                <td className="small">{v.findings && <div><b>Found:</b> {v.findings}</div>}{v.work_done && <div><b>Done:</b> {v.work_done}</div>}
                  {v.parts?.length > 0 && <div className="muted">Parts: {v.parts.map((p: any) => `${p.part} ×${p.quantity}${p.chargeable ? ' (chargeable)' : ''}`).join(', ')}</div>}</td>
                <td>{v.status === 'scheduled' && (manage || can('partner_portal.access') || v.technician_id === me?.user.id) && <button className="btn sm primary" onClick={() => setComplete(v)}>Complete</button>}</td></tr>))}</tbody></table></div>
              : <div className="card-b"><Empty title="No visits scheduled" /></div>}
          </Card>
        </div>
        <div className="stack">
          {can('activities.manage') ? <ActivityPanel key={t.updated_at} entityType="service_ticket" entityId={t.id} />
            : t.timeline?.length > 0 && <Card title="Timeline"><Timeline items={t.timeline.map((a: any) => ({ id: a.id, title: a.subject, meta: `${a.created_by_name ?? 'System'} · ${dateTime(a.created_at)}`, body: a.body }))} /></Card>}
          <DocumentsPanel entityType="service_ticket" entityId={t.id} defaultCategory="service_report" />
        </div>
      </div>
      {modal === 'assign' && <AssignModal ticket={t} onClose={() => setModal(null)} onDone={() => void reload()} />}
      {modal === 'visit' && <ScheduleModal title="Schedule visit" withType onClose={() => setModal(null)} onDone={() => void reload()} submit={(v) => post(`/api/service-tickets/${t.id}/visits`, v)} />}
      {modal?.startsWith('status:') && (() => {
        const s = modal.slice(7);
        return <FormModal title={`${STATUS_VERB[s] ?? label(s)} · ${t.number}`} submitLabel={STATUS_VERB[s] ?? label(s)} onClose={() => setModal(null)} onDone={() => void reload()}
          fields={s === 'resolved' ? [{ name: 'resolution', label: 'Resolution (shared with customer)', type: 'textarea', required: true }] : [{ name: 'note', label: 'Note', type: 'textarea', required: s === 'reopened' }]}
          onSubmit={(v) => post(`/api/service-tickets/${t.id}/status`, { status: s, ...v })} />;
      })()}
      {complete && <CompleteVisitModal visit={complete} onClose={() => setComplete(null)} onDone={() => void reload()} />}
    </>
  );
}

function AssignModal({ ticket, onClose, onDone }: { ticket: any; onClose: () => void; onDone: () => void }) {
  const meta = useApi('/api/maintenance-meta');
  return (
    <FormModal title="Assign ticket" submitLabel="Assign" onClose={onClose} onDone={onDone} initial={{ assigned_to: ticket.assigned_to ?? '', assigned_partner_id: ticket.assigned_partner_id ?? '' }}
      intro={<p className="muted">Assign to an AIEC technician, or hand it to a service partner (their admin then allocates a technician). The assignee is notified.</p>}
      fields={[
        { name: 'assigned_to', label: 'Technician', type: 'select', options: (meta.data?.technicians ?? []).map((t: any) => ({ value: t.id, label: `${t.name}${t.partner_name ? ` · ${t.partner_name}` : ' · AIEC'}` })) },
        { name: 'assigned_partner_id', label: 'Or service partner', type: 'select', options: (meta.data?.partners ?? []).map((p: any) => ({ value: p.id, label: p.legal_name })) },
      ]}
      onSubmit={(v) => {
        if (!v.assigned_to && !v.assigned_partner_id) return Promise.reject(new Error('Choose a technician or a partner'));
        return post(`/api/service-tickets/${ticket.id}/assign`, { assigned_to: v.assigned_to || null, assigned_partner_id: v.assigned_partner_id || null });
      }} />
  );
}

function CompleteVisitModal({ visit, onClose, onDone }: { visit: any; onClose: () => void; onDone: () => void }) {
  const parts = useApi('/api/spare-parts?pageSize=100');
  const [used, setUsed] = useState<{ part_id: string; quantity: number; chargeable: boolean }[]>([]);
  const [v, setV] = useState({ findings: '', work_done: '' });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      await post(`/api/service-visits/${visit.id}/complete`, { ...v, parts: used.filter((u) => u.part_id) });
      toast('Visit completed', 'good'); onDone(); onClose();
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <Modal title={`Complete visit · ${date(visit.scheduled_date)}`} onClose={onClose} footer={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn primary" form="cv" disabled={busy}>{busy ? 'Saving…' : 'Complete visit'}</button></>}>
      <ErrorBox error={error} />
      <form id="cv" className="form-grid" onSubmit={submit}>
        <label className="field full"><span>Findings <em>*</em></span><textarea className="input" required value={v.findings} onChange={(e) => setV({ ...v, findings: e.target.value })} /></label>
        <label className="field full"><span>Work done <em>*</em></span><textarea className="input" required value={v.work_done} onChange={(e) => setV({ ...v, work_done: e.target.value })} /></label>
        <div className="field full"><span>Spare parts used</span>
          {used.map((u, i) => (
            <div key={i} className="row wrap" style={{ marginBottom: 8 }}>
              <select className="input" aria-label="Part" style={{ flex: '1 1 100%', minWidth: 0 }} value={u.part_id} onChange={(e) => setUsed(used.map((x, j) => j === i ? { ...x, part_id: e.target.value } : x))}>
                <option value="">Select part…</option>{(parts.data?.rows ?? []).map((p: any) => <option key={p.id} value={p.id}>{p.code} · {p.name} ({p.stock_qty} in stock)</option>)}
              </select>
              <input className="input" type="number" min={1} aria-label="Quantity" style={{ width: 80 }} value={u.quantity} onChange={(e) => setUsed(used.map((x, j) => j === i ? { ...x, quantity: Number(e.target.value) } : x))} />
              <label className="check"><input type="checkbox" checked={u.chargeable} onChange={(e) => setUsed(used.map((x, j) => j === i ? { ...x, chargeable: e.target.checked } : x))} />Chargeable</label>
              <button type="button" className="btn ghost icon" aria-label="Remove part" onClick={() => setUsed(used.filter((_, j) => j !== i))}><Icon name="x" /></button>
            </div>))}
          <button type="button" className="btn sm" onClick={() => setUsed([...used, { part_id: '', quantity: 1, chargeable: false }])}><Icon name="plus" />Add part</button>
          {parts.data && !parts.data.rows.length && <small className="muted">No spare parts in the catalogue yet.</small>}
        </div>
      </form>
    </Modal>
  );
}
