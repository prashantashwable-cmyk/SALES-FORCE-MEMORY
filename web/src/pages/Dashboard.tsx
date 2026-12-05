import { useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useApi } from '../lib/hooks';
import { qs } from '../lib/api';
import { inr, inrShort, label, num, dateTime } from '../lib/format';
import { Card, ErrorBox, Loading, PageHeader } from '../components/ui';
import { BarList, ColumnChart, LineChart, SegmentBar } from '../components/charts';
import { Icon } from '../components/icons';

export function Kpi({ label: l, value, sub, to, flag }: { label: string; value: ReactNode; sub?: ReactNode; to?: string; flag?: { tone: 'bad' | 'warn' | 'good'; text: string } }) {
  const body = (
    <>
      <span className="k-label">{l}</span>
      <span className="k-value">{value}</span>
      {flag && <span className={`k-flag ${flag.tone}`}><Icon name={flag.tone === 'good' ? 'checkCircle' : 'alert'} size={13} />{flag.text}</span>}
      {sub && <span className="k-sub">{sub}</span>}
    </>
  );
  return <div className="card kpi">{to ? <Link to={to} className="k-link" style={{ display: 'contents' }}>{body}</Link> : body}</div>;
}

/** 16 project statuses grouped into 6 phases so the part-to-whole bar stays readable. */
const PHASES: { label: string; color: string; statuses: string[] }[] = [
  { label: 'Pre-start', color: 'var(--s4)', statuses: ['order_confirmed', 'contract_pending', 'advance_payment_pending'] },
  { label: 'Planning & materials', color: 'var(--s2)', statuses: ['project_planning', 'technical_approval', 'site_readiness_pending', 'material_planning', 'material_procurement'] },
  { label: 'Installation', color: 'var(--s1)', statuses: ['installation_scheduled', 'installation_in_progress', 'quality_inspection', 'commissioning'] },
  { label: 'Rectification', color: 'var(--bad)', statuses: ['rectification'] },
  { label: 'Handover', color: 'var(--s3)', statuses: ['customer_handover'] },
  { label: 'Completed', color: 'var(--text-3)', statuses: ['project_completed'] },
];
const phaseParts = (byStatus: { key: string; value: number }[]) =>
  PHASES.map((ph) => ({ label: ph.label, color: ph.color, value: byStatus.filter((x) => ph.statuses.includes(x.key)).reduce((n, x) => n + Number(x.value), 0) }));

export function DashboardPage() {
  const [f, setF] = useState<Record<string, string>>({});
  const filters = useApi('/api/dashboard/filters');
  const { data: d, error, loading, reload } = useApi(`/api/dashboard${qs(f)}`);
  const navigate = useNavigate();
  const set = (k: string, v: string) => setF((p) => { const n = { ...p }; if (v) n[k] = v; else delete n[k]; return n; });
  const s = d?.sales, p = d?.projects, pa = d?.partners, fi = d?.finance, co = d?.commissions, m = d?.maintenance;

  return (
    <>
      <PageHeader title="Dashboard" sub={d ? `Live figures for ${d.filters.from} to ${d.filters.to} · updated ${dateTime(d.generated_at)}` : 'Live business figures'}
        actions={<button className="btn" onClick={() => void reload()}><Icon name="refresh" />Refresh</button>} />

      <div className="toolbar card" style={{ padding: 10, marginBottom: 16 }} role="group" aria-label="Dashboard filters">
        <label className="field"><span>From</span><input className="input" type="date" value={f.from ?? ''} onChange={(e) => set('from', e.target.value)} /></label>
        <label className="field"><span>To</span><input className="input" type="date" value={f.to ?? ''} onChange={(e) => set('to', e.target.value)} /></label>
        <label className="field"><span>State</span><select className="input" value={f.state ?? ''} onChange={(e) => set('state', e.target.value)}><option value="">All states</option>{filters.data?.states.map((x: string) => <option key={x}>{x}</option>)}</select></label>
        <label className="field"><span>City</span><select className="input" value={f.city ?? ''} onChange={(e) => set('city', e.target.value)}><option value="">All cities</option>{filters.data?.cities.map((x: string) => <option key={x}>{x}</option>)}</select></label>
        {!!filters.data?.partners.length && <label className="field"><span>Partner</span><select className="input" value={f.partner_id ?? ''} onChange={(e) => set('partner_id', e.target.value)}><option value="">All partners</option>{filters.data.partners.map((x: any) => <option key={x.id} value={x.id}>{x.legal_name}</option>)}</select></label>}
        {!!filters.data?.owners.length && <label className="field"><span>Owner</span><select className="input" value={f.owner_id ?? ''} onChange={(e) => set('owner_id', e.target.value)}><option value="">Everyone</option>{filters.data.owners.map((x: any) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>}
        {Object.keys(f).length > 0 && <button className="btn ghost" style={{ alignSelf: 'end' }} onClick={() => setF({})}>Clear filters</button>}
      </div>

      <ErrorBox error={error} retry={reload} />
      {loading && !d && <Loading rows={6} />}
      {d && (
        <div className="stack" style={{ gap: 16 }}>
          <div className="grid g4 kpis">
            <Kpi label="Approvals waiting for you" value={num(d.approvals_waiting)} to="/approvals" flag={d.approvals_waiting ? { tone: 'warn', text: 'Action needed' } : undefined} />
            <Kpi label="My open tasks" value={num(d.my_open_tasks.n)} to="/tasks" flag={d.my_open_tasks.overdue ? { tone: 'bad', text: `${d.my_open_tasks.overdue} overdue` } : undefined} />
            {s && <Kpi label="New leads" value={num(s.leads)} sub={`${num(s.converted)} converted · ${s.conversion_rate ?? 0}% conversion`} to="/leads" />}
            {s && <Kpi label="Open pipeline" value={inrShort(s.pipeline.value)} sub={`${num(s.pipeline.open)} opportunities · weighted ${inrShort(s.pipeline.weighted)}`} to="/opportunities" />}
            {fi && <Kpi label="Collected (verified)" value={inrShort(fi.collected_in_period)} sub={`${num(fi.collections_count)} payments verified by finance`} to="/payments?status=verified" />}
            {fi && <Kpi label="Awaiting verification" value={inrShort(fi.pending_verification.amount)} sub={`${num(fi.pending_verification.n)} payment proofs — not yet counted as collected`} to="/payments?status=proof_submitted" flag={fi.pending_verification.n ? { tone: 'warn', text: 'Finance review' } : undefined} />}
            {fi && <Kpi label="Receivable" value={inrShort(fi.receivable)} sub={`${inrShort(fi.overdue)} overdue across ${num(fi.overdue_count)} milestones`} to="/payments" flag={fi.overdue_count ? { tone: 'bad', text: 'Overdue' } : undefined} />}
            {p && <Kpi label="Active projects" value={num(p.active)} sub={`${num(p.awaiting_partner)} awaiting partner · ${num(p.completed_in_period)} completed`} to="/projects" flag={p.delayed ? { tone: 'bad', text: `${p.delayed} delayed` } : undefined} />}
          </div>

          <div className="grid g2">
            {s && <Card title="Leads per month"><ColumnChart data={d.trend.map((t: any) => ({ label: t.month, value: Number(t.leads) }))} format={num} title="New leads, last 12 months" /></Card>}
            {fi && <Card title="Verified collections per month"><LineChart data={d.trend.map((t: any) => ({ label: t.month, value: Number(t.collections) }))} format={inrShort} title="Collections verified by finance, last 12 months" color="var(--s3)" /></Card>}
          </div>

          {s && (
            <div className="grid g3">
              <Card title="Lead sources"><BarList data={s.by_source.map((x: any) => ({ label: label(x.label), value: Number(x.value), sub: `${x.converted} conv.` }))} format={num} title="Leads by source" /></Card>
              <Card title="Opportunity stages"><BarList data={s.by_stage.map((x: any) => ({ label: x.label, value: Number(x.value), key: x.key }))} format={num} title="Open opportunities by stage" color="var(--s2)" onClick={(x) => navigate(`/opportunities?stage_key=${x.key}`)} /></Card>
              <Card title="Sales summary">
                <dl className="kv">
                  <div><dt>Won</dt><dd>{num(s.won.n)} · {inr(s.won.value)}</dd></div>
                  <div><dt>Quotations issued</dt><dd>{num(s.quotations.issued)} · {inr(s.quotations.issued_value)}</dd></div>
                  <div><dt>Quotations accepted</dt><dd>{num(s.quotations.accepted)}</dd></div>
                  <div><dt>Leads lost</dt><dd>{num(s.lost)}</dd></div>
                  <div><dt>Overdue follow-ups</dt><dd>{s.overdue_follow_ups ? <span className="pill bad">{s.overdue_follow_ups}</span> : 0}</dd></div>
                </dl>
              </Card>
            </div>
          )}

          {(p || pa) && (
            <div className="grid g2">
              {p && (
                <Card title="Projects" actions={<Link to="/projects" className="small">Open projects →</Link>}>
                  <SegmentBar title="Projects by phase (cancelled excluded)" format={num} parts={phaseParts(p.by_status)} />
                  <dl className="kv" style={{ marginTop: 12 }}>
                    <div><dt>Milestones awaiting approval</dt><dd>{num(p.milestones_awaiting_approval)}</dd></div>
                    <div><dt>Inspections due</dt><dd>{num(p.inspections_due)}</dd></div>
                    <div><dt>Open defects</dt><dd>{num(p.open_defects)}{p.critical_defects ? <span className="pill bad" style={{ marginLeft: 6 }}>{p.critical_defects} critical</span> : null}</dd></div>
                    <div><dt>In rectification</dt><dd>{num(p.in_rectification)}</dd></div>
                  </dl>
                </Card>
              )}
              {pa && (
                <Card title="Licensed partners" actions={<Link to="/partners" className="small">Open partners →</Link>}>
                  <BarList title="Top partners by active projects" data={pa.top_partners.map((x: any) => ({ label: x.label, value: Number(x.active_projects ?? x.value), sub: x.tier ? label(x.tier) : undefined, key: x.id }))} format={num} onClick={(x) => navigate(`/partners/${x.key}`)} color="var(--s1)" />
                  <dl className="kv" style={{ marginTop: 12 }}>
                    <div><dt>Active</dt><dd>{num(pa.active)}</dd></div>
                    <div><dt>Onboarding</dt><dd>{num(pa.onboarding)}</dd></div>
                    <div><dt>Active but non-compliant</dt><dd>{pa.non_compliant_active ? <span className="pill bad">{pa.non_compliant_active}</span> : 0}</dd></div>
                    <div><dt>Licences expiring in 30 days</dt><dd>{num(pa.licences_expiring_30d)}</dd></div>
                    <div><dt>Licences awaiting verification</dt><dd>{num(pa.licences_pending_verification)}</dd></div>
                  </dl>
                </Card>
              )}
            </div>
          )}

          {(co || m) && (
            <div className="grid g2">
              {co && (
                <Card title="Commissions" actions={<Link to="/commissions" className="small">Open ledger →</Link>}>
                  <div className="grid g3">
                    <div><div className="muted small">Awaiting approval</div><b style={{ fontSize: 20 }}>{inrShort(co.awaiting_approval)}</b></div>
                    <div><div className="muted small">Approved, payable</div><b style={{ fontSize: 20 }}>{inrShort(co.payable)}</b></div>
                    <div><div className="muted small">Paid</div><b style={{ fontSize: 20 }}>{inrShort(co.paid)}</b></div>
                  </div>
                </Card>
              )}
              {m && (
                <Card title="Service & maintenance" actions={<Link to="/tickets" className="small">Open tickets →</Link>}>
                  <dl className="kv">
                    <div><dt>Active AMC contracts</dt><dd>{num(m.amc.active)} · {inr(m.amc.active_value)}</dd></div>
                    <div><dt>AMC expiring in 60 days</dt><dd>{num(m.amc.expiring_60d)}</dd></div>
                    <div><dt>Open tickets</dt><dd>{num(m.tickets.open)}{m.tickets.sla_breached ? <span className="pill bad" style={{ marginLeft: 6 }}>{m.tickets.sla_breached} SLA breached</span> : null}</dd></div>
                    <div><dt>Preventive visits due (7 days)</dt><dd>{num(m.pm.due_7d)}{m.pm.overdue ? <span className="pill warn" style={{ marginLeft: 6 }}>{m.pm.overdue} overdue</span> : null}</dd></div>
                    <div><dt>Lifts in service</dt><dd>{num(m.assets.n)} · {num(m.assets.under_warranty)} under warranty</dd></div>
                  </dl>
                </Card>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
