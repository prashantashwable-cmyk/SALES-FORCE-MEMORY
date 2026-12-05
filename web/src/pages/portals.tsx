import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { download, post, uploadFile } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { date, dateTime, inr, inrShort, label, today } from '../lib/format';
import { Card, Empty, ErrorBox, FormModal, KV, Loading, Modal, PageHeader, Pill, Progress, Timeline, errorText, opts, useToast } from '../components/ui';
import { DocumentsPanel } from '../components/record';
import { BarList } from '../components/charts';
import { Icon } from '../components/icons';
import { Kpi } from './Dashboard';
import { LicenceModal } from './partners';
import { TicketModal } from './maintenance';

/* ================================================================== Partner portal */

export function PartnerHomePage() {
  const { data: s, error, reload } = useApi('/api/partner-portal/summary');
  const [respond, setRespond] = useState<{ a: any; decision: 'accepted' | 'rejected' } | null>(null);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!s) return <Loading rows={6} />;
  const p = s.partner;
  const requests = s.assignments.filter((a: any) => a.status === 'requested');
  const expiring = s.licences.filter((l: any) => l.expiring);
  const scores = Object.entries(p.score_breakdown ?? {}).map(([k, v]) => ({ label: label(k), value: Number(v), key: k })).sort((a, b) => a.value - b.value);
  return (
    <>
      <PageHeader title={p.legal_name} sub={<>{p.number} · <Pill value={p.stage} /> · tier {label(p.tier)} · compliance <Pill value={p.compliance_status} /></>} />
      {expiring.length > 0 && <div className="alert warn" style={{ marginBottom: 12 }}><Icon name="alert" /><div>{expiring.length} licence(s) expire within 30 days. <Link to="/partner/compliance">Upload renewals</Link> to stay eligible for new projects.</div></div>}
      <div className="grid g4 kpis" style={{ marginBottom: 16 }}>
        <Kpi label="New project requests" value={requests.length} flag={requests.length ? { tone: 'warn', text: 'Response needed' } : undefined} />
        <Kpi label="Active projects" value={s.projects.filter((x: any) => !['project_completed', 'cancelled'].includes(x.status)).length} to="/partner/projects" />
        <Kpi label="Commission earned" value={inrShort(s.commissions.accrued)} sub={`${inrShort(s.commissions.paid)} paid`} to="/partner/commissions" />
        <Kpi label="Performance score" value={p.performance_score != null ? Number(p.performance_score).toFixed(0) : '—'} sub="out of 100" />
      </div>
      {requests.length > 0 && <Card title="Project requests" flush>
        {requests.map((a: any) => (
          <div key={a.id} className="card-b" style={{ borderTop: '1px solid var(--line)' }}>
            <div className="row wrap" style={{ justifyContent: 'space-between' }}>
              <div><b>{a.project_name}</b> <span className="muted small">{a.project_number}</span>
                <div className="small muted">{a.city}, {a.state} · {a.lift_count} × {label(a.lift_category)} · {label(a.system_type)} · {a.floors} floors · start {date(a.target_start)} · complete {date(a.target_completion)}</div>
                {a.proposed_terms && <div className="small">Terms: {a.proposed_terms.commission_rate != null ? `${a.proposed_terms.commission_rate}% of verified collections` : a.proposed_terms.commission_fixed != null ? `${inr(a.proposed_terms.commission_fixed)} fixed` : 'as per agreement'}{a.proposed_terms.notes ? ` · ${a.proposed_terms.notes}` : ''}</div>}
              </div>
              <div className="row"><button className="btn" onClick={() => setRespond({ a, decision: 'rejected' })}>Decline</button><button className="btn primary" onClick={() => setRespond({ a, decision: 'accepted' })}>Accept</button></div>
            </div>
          </div>))}
      </Card>}
      <div className="grid g2" style={{ marginTop: 16 }}>
        <Card title="Projects" flush>
          {!s.projects.length ? <div className="card-b"><Empty title="No projects yet" /></div> : (
            <ul className="field-list">{s.projects.map((x: any) => (
              <li key={x.id}><Link to={`/partner/projects/${x.id}`}><div style={{ flex: 1 }}><b>{x.name}</b><div className="muted small">{x.number} · {label(x.status)} · due {date(x.target_completion)}</div>
                <div className="row" style={{ marginTop: 4 }}><Progress value={x.milestones ? (100 * x.milestones_done) / x.milestones : 0} /><span className="small muted">{x.milestones_done}/{x.milestones}</span></div></div><Icon name="chevronRight" /></Link></li>))}</ul>)}
        </Card>
        <Card title="Performance breakdown">{scores.length ? <BarList data={scores} max={100} format={(n) => n.toFixed(0)} /> : <div className="muted small">Score is calculated once projects are delivered.</div>}</Card>
      </div>
      {s.tickets.length > 0 && <Card title="Service tickets assigned to you" flush>
        <ul className="field-list">{s.tickets.map((t: any) => <li key={t.id}><Link to={`/partner/tickets/${t.id}`}><div><b>{t.number}</b> <Pill value={t.severity} /> <Pill value={t.status} /><div className="small">{t.complaint} · resolve by {dateTime(t.target_resolution_at)}</div></div><Icon name="chevronRight" /></Link></li>)}</ul>
      </Card>}
      {respond && <FormModal title={respond.decision === 'accepted' ? `Accept ${respond.a.project_number}` : `Decline ${respond.a.project_number}`} submitLabel={respond.decision === 'accepted' ? 'Accept project' : 'Decline'}
        onClose={() => setRespond(null)} onDone={() => void reload()}
        intro={respond.decision === 'accepted' ? <p className="muted">Accepting commits your team to the schedule and the terms shown. The commission rule is recorded from these terms.</p> : undefined}
        fields={respond.decision === 'accepted' ? [{ name: 'technical_proposal', label: 'Technical proposal / team plan', type: 'textarea' }] : [{ name: 'reason', label: 'Reason', type: 'textarea', required: true }]}
        onSubmit={(v) => post(`/api/partner-assignments/${respond.a.id}/respond`, { decision: respond.decision, ...v })} />}
    </>
  );
}

export function PartnerProjectsPage() {
  const { data: s, error, reload } = useApi('/api/partner-portal/summary');
  const navigate = useNavigate();
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!s) return <Loading />;
  return (
    <>
      <PageHeader title="Projects" sub="Projects your company has accepted. Milestones, photos and quality records are shared with AIEC." />
      <Card flush>{!s.projects.length ? <div className="card-b"><Empty title="No projects yet" /></div> : (
        <div className="table-wrap"><table className="t"><thead><tr><th>Project</th><th>Status</th><th>Progress</th><th>Target completion</th></tr></thead>
          <tbody>{s.projects.map((x: any) => (
            <tr key={x.id} className="click" onClick={() => navigate(`/partner/projects/${x.id}`)}><td><b>{x.name}</b><div className="muted small">{x.number} · {x.city}</div></td><td><Pill value={x.status} /></td>
              <td style={{ minWidth: 160 }}><div className="row"><Progress value={x.milestones ? (100 * x.milestones_done) / x.milestones : 0} /><span className="small">{x.milestones_done}/{x.milestones}</span></div></td><td>{date(x.target_completion)}</td></tr>))}</tbody></table></div>)}
      </Card>
    </>
  );
}

export function PartnerCompliancePage() {
  const { me } = useAuth();
  const { data: s, error, reload } = useApi('/api/partner-portal/summary');
  const [add, setAdd] = useState(false);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!s) return <Loading />;
  const pid = me?.user.partner_id as string;
  return (
    <>
      <PageHeader title="Licences & documents" sub="Uploaded licences stay pending until AIEC verifies them against the issuing authority. Expired or unverified licences block new assignments."
        actions={<button className="btn primary" onClick={() => setAdd(true)}><Icon name="plus" />Add licence</button>} />
      <div className="detail">
        <Card title="Licences" flush>
          {!s.licences.length ? <div className="card-b"><Empty title="No licences" /></div> : (
            <div className="table-wrap"><table className="t"><thead><tr><th>Licence</th><th>Category</th><th>Expires</th><th>Verification</th></tr></thead>
              <tbody>{s.licences.map((l: any) => <tr key={l.id}><td>{l.licence_number}</td><td>{l.licence_category}</td><td className={l.expiring ? 'bad-text' : ''}>{date(l.expiry_date)}{l.expiring ? ' · renew soon' : ''}</td><td><Pill value={l.verification_status} /></td></tr>)}</tbody></table></div>)}
        </Card>
        <DocumentsPanel entityType="partner" entityId={pid} defaultCategory="partner_licence" />
      </div>
      {add && <LicenceModal partnerId={pid} onClose={() => setAdd(false)} onDone={() => void reload()} />}
    </>
  );
}

export function PartnerTeamPage() {
  const { data, error, reload } = useApi<any[]>('/api/partner-portal/team');
  const [add, setAdd] = useState(false);
  return (
    <>
      <PageHeader title="Team" sub="Technicians who can log in to the field app and work on your company's projects and tickets."
        actions={<button className="btn primary" onClick={() => setAdd(true)}><Icon name="plus" />Add technician</button>} />
      <ErrorBox error={error} retry={reload} />
      <Card flush>{!data ? <div className="card-b"><Loading /></div> : (
        <div className="table-wrap"><table className="t"><thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>Role</th><th>Status</th></tr></thead>
          <tbody>{data.map((u) => <tr key={u.id}><td><b>{u.name}</b></td><td>{u.email}</td><td>{u.phone ?? '—'}</td><td>{(u.roles ?? []).map(label).join(', ')}</td><td><Pill value={u.status} /></td></tr>)}</tbody></table></div>)}
      </Card>
      {add && <FormModal title="Add technician" onClose={() => setAdd(false)} onDone={() => void reload()} initial={{ role: 'technician' }}
        intro={<p className="muted">Share the temporary password securely; the technician should change it after first login.</p>}
        fields={[{ name: 'name', label: 'Name', required: true }, { name: 'email', label: 'Email', type: 'email', required: true }, { name: 'phone', label: 'Phone', type: 'tel' },
          { name: 'role', label: 'Role', type: 'select', required: true, options: opts(['technician', 'service_technician']) },
          { name: 'password', label: 'Temporary password', type: 'password', required: true, help: 'At least 12 characters with upper and lower case, a number and a symbol.' }]}
        onSubmit={(v) => post('/api/partner-portal/team', v)} />}
    </>
  );
}

/* ================================================================== Customer portal */

export function CustomerHomePage() {
  const { data: s, error, reload } = useApi('/api/portal/summary');
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!s) return <Loading rows={6} />;
  const toDecide = s.quotations.filter((q: any) => q.status === 'issued');
  const due = s.projects.reduce((n: number, p: any) => n + Number(p.amount_due_now), 0);
  return (
    <>
      <PageHeader title={`Welcome, ${s.customer.name}`} sub={`Customer ${s.customer.number}`} />
      {toDecide.length > 0 && <div className="alert info" style={{ marginBottom: 12 }}><Icon name="info" /><div>{toDecide.length} quotation(s) are waiting for your decision.</div></div>}
      <div className="grid g4 kpis" style={{ marginBottom: 16 }}>
        <Kpi label="Projects" value={s.projects.length} />
        <Kpi label="Amount due now" value={inr(due)} flag={due > 0 ? { tone: 'warn', text: 'Payment due' } : { tone: 'good', text: 'Nothing due' }} />
        <Kpi label="Lifts" value={s.assets.length} />
        <Kpi label="Open service requests" value={s.tickets.filter((t: any) => !['closed'].includes(t.status)).length} to="/portal/tickets" />
      </div>
      <div className="grid g2">
        <div className="stack">
          {s.quotations.length > 0 && <Card title="Quotations" flush><ul className="field-list">{s.quotations.map((q: any) => (
            <li key={q.id}><Link to={`/portal/quotations/${q.id}`}><div><b>{q.title}</b> <Pill value={q.status} /><div className="muted small">{q.number} · {inr(q.total)} · valid until {date(q.valid_until)}</div></div><Icon name="chevronRight" /></Link></li>))}</ul></Card>}
          <Card title="Projects" flush>{!s.projects.length ? <div className="card-b"><Empty title="No projects yet" /></div> : <ul className="field-list">{s.projects.map((p: any) => (
            <li key={p.id}><Link to={`/portal/projects/${p.id}`}><div style={{ flex: 1 }}><b>{p.name}</b> <Pill value={p.status} /><div className="muted small">{p.number} · target {date(p.target_completion)}{Number(p.amount_due_now) > 0 ? ` · ${inr(p.amount_due_now)} due` : ''}</div>
              <div className="row" style={{ marginTop: 4 }}><Progress value={Number(p.completion_pct ?? 0)} /><span className="small">{p.completion_pct ?? 0}%</span></div></div><Icon name="chevronRight" /></Link></li>))}</ul>}</Card>
          <Card title="Recent payments" flush>{!s.payments.length ? <div className="card-b"><Empty title="No payments yet" /></div> : (
            <div className="table-wrap"><table className="t"><tbody>{s.payments.map((p: any) => <tr key={p.id}><td>{p.number}<div className="muted small">{p.project_number}</div></td><td className="num">{inr(p.amount, true)}</td><td>{date(p.payment_date)}</td><td><Pill value={p.status} /></td></tr>)}</tbody></table></div>)}
          </Card>
        </div>
        <div className="stack">
          <Card title="My lifts" flush>{!s.assets.length ? <div className="card-b"><Empty title="Lifts appear here after handover" /></div> : <ul className="field-list">{s.assets.map((a: any) => (
            <li key={a.id}><div style={{ padding: '12px 16px' }}><b>{a.number}</b> · {label(a.lift_category)} <Pill value={a.status} /><div className="muted small">{a.site_address}</div>
              <div className="small">{a.active_amc ? `${label(a.active_amc.contract_type)} AMC until ${date(a.active_amc.end_date)}` : a.warranty_end && a.warranty_end >= today() ? `Warranty until ${date(a.warranty_end)}` : 'No active cover'}{a.next_visit ? ` · next visit ${date(a.next_visit)}` : ''}</div></div></li>))}</ul>}</Card>
          <Card title="Documents shared with you" flush>{!s.documents.length ? <div className="card-b"><Empty title="No documents" /></div> : <ul className="doc-list">{s.documents.map((d: any) => (
            <li key={d.id}><div style={{ flex: 1 }}><b>{d.title}</b><div className="muted small">{label(d.category)} · {date(d.created_at)}</div></div><a className="btn sm" href={d.url} target="_blank" rel="noreferrer">Open</a></li>))}</ul>}</Card>
        </div>
      </div>
    </>
  );
}

export function CustomerQuotationPage() {
  const { id } = useParams();
  const { data: q, error, reload } = useApi(`/api/portal/quotations/${id}`);
  const [modal, setModal] = useState<'accepted' | 'rejected' | null>(null);
  const toast = useToast();
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!q) return <Loading rows={6} />;
  const v = q.versions[q.versions.length - 1];
  return (
    <>
      <PageHeader title={q.title} crumbs={[{ to: '/portal', label: 'Overview' }]} sub={<>{q.number} · <Pill value={q.status} /> · valid until {date(q.valid_until)}</>}
        actions={<>
          <button className="btn" onClick={() => download(`/api/portal/quotations/${q.id}/pdf`, `${q.number}.pdf`).catch((e) => toast(errorText(e), 'bad'))}><Icon name="download" />PDF</button>
          {q.can_decide && <button className="btn" onClick={() => setModal('rejected')}>Decline</button>}
          {q.can_decide && <button className="btn primary" onClick={() => setModal('accepted')}><Icon name="check" />Accept quotation</button>}
        </>} />
      {q.accepted_at && <div className="alert good" style={{ marginBottom: 12 }}><Icon name="checkCircle" /><div>Accepted by {q.accepted_by_name} on {dateTime(q.accepted_at)}.</div></div>}
      {!v ? <Empty title="No issued version" /> : (
        <div className="detail">
          <div className="stack">
            <Card title={`Version ${v.version_no} · ${q.product_name ?? ''}`} flush>
              <div className="table-wrap"><table className="t"><thead><tr><th>Item</th><th className="num">Qty</th><th className="num">Amount</th></tr></thead>
                <tbody>{(v.items ?? []).map((it: any, i: number) => <tr key={i}><td>{it.description}</td><td className="num">{it.quantity}</td><td className="num">{inr(it.amount ?? it.line_total, true)}</td></tr>)}</tbody>
                <tfoot>
                  <tr><td colSpan={2} className="num">Subtotal</td><td className="num">{inr(v.subtotal, true)}</td></tr>
                  {Number(v.discount_amount) > 0 && <tr><td colSpan={2} className="num">Discount</td><td className="num">− {inr(v.discount_amount, true)}</td></tr>}
                  <tr><td colSpan={2} className="num">GST {Number(v.tax_rate)}%</td><td className="num">{inr(v.tax_amount, true)}</td></tr>
                  <tr><td colSpan={2} className="num"><b>Total</b></td><td className="num"><b>{inr(v.total, true)}</b></td></tr>
                </tfoot></table></div>
            </Card>
            <Card title="Payment schedule" flush><div className="table-wrap"><table className="t"><tbody>{(v.payment_schedule ?? []).map((s: any) => (
              <tr key={s.key}><td>{s.name}</td><td className="num">{Number(s.percentage)}%</td><td className="num">{inr((Number(v.total) * Number(s.percentage)) / 100)}</td></tr>))}</tbody></table></div></Card>
          </div>
          <div className="stack">
            <Card title="Specification"><KV items={Object.entries(v.specs ?? {}).map(([k, val]) => [label(k), label(String(val))])} /></Card>
            <Card title="Timelines & terms"><KV items={[['Lifts', v.lift_count], ['Delivery', `${v.delivery_weeks} weeks`], ['Installation', `${v.installation_weeks} weeks`], ['Warranty', `${v.warranty_months} months`],
              ['Exclusions', v.exclusions ?? '—'], ['Terms', v.terms ?? '—'], ['Special conditions', v.special_conditions ?? '—']]} /></Card>
          </div>
        </div>)}
      {modal === 'accepted' && <FormModal title="Accept quotation" submitLabel="I accept" onClose={() => setModal(null)} onDone={() => void reload()}
        intro={<p className="muted">By typing your name you accept version {v?.version_no} for {inr(v?.total, true)} with the payment schedule and terms shown. Your name, time and IP address are recorded.</p>}
        fields={[{ name: 'accepted_by_name', label: 'Your full name', required: true }]} onSubmit={(x) => post(`/api/portal/quotations/${q.id}/decision`, { decision: 'accepted', ...x })} />}
      {modal === 'rejected' && <FormModal title="Decline quotation" submitLabel="Decline" onClose={() => setModal(null)} onDone={() => void reload()}
        fields={[{ name: 'reason', label: 'Reason (helps us revise the offer)', type: 'textarea' }]} onSubmit={(x) => post(`/api/portal/quotations/${q.id}/decision`, { decision: 'rejected', ...x })} />}
    </>
  );
}

export function CustomerProjectPage() {
  const { id } = useParams();
  const { data: p, error, reload } = useApi(`/api/portal/projects/${id}`);
  const [pay, setPay] = useState<any>(null);
  const toast = useToast();
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!p) return <Loading rows={6} />;
  return (
    <>
      <PageHeader title={p.name} crumbs={[{ to: '/portal', label: 'Overview' }]} sub={<>{p.number} · <Pill value={p.status} /> · {p.site_address}, {p.city}</>} />
      <div className="grid g2" style={{ alignItems: 'start' }}>
        <div className="stack">
          <Card title={`Progress · ${p.completion_pct}%`}>
            <Progress value={p.completion_pct} />
            <Timeline items={p.milestones.map((m: any, i: number) => ({ id: String(i), title: <>{m.name} <Pill value={m.status} /></>, meta: m.approved_at ? `Completed ${date(m.approved_at)}` : m.planned_end ? `Planned by ${date(m.planned_end)}` : label(m.phase) }))} />
          </Card>
        </div>
        <div className="stack">
          <Card title="Payments" flush>
            <div className="table-wrap"><table className="t"><tbody>{p.payment_milestones.map((m: any) => (
              <tr key={m.id}><td>{m.name}<div className="muted small">{Number(m.percentage)}% · {m.due_date ? `due ${date(m.due_date)}` : 'not yet due'}</div></td>
                <td className="num">{inr(m.amount_due)}{Number(m.outstanding) > 0 && Number(m.outstanding) < Number(m.amount_due) && <div className="muted small">{inr(m.outstanding)} left</div>}</td>
                <td><Pill value={m.status} /></td>
                <td>{['due', 'overdue', 'partially_paid'].includes(m.status) && <button className="btn sm primary" onClick={() => setPay(m)}>Pay / upload proof</button>}</td></tr>))}</tbody></table></div>
            <div className="card-b muted small">A payment shows as received only after AIEC finance verifies it with the bank — usually within two working days.</div>
          </Card>
          {p.payments.length > 0 && <Card title="Payments you made" flush><div className="table-wrap"><table className="t"><tbody>{p.payments.map((x: any) => (
            <tr key={x.id}><td>{x.number}<div className="muted small">{date(x.payment_date)} · {x.reference}</div></td><td className="num">{inr(x.amount, true)}</td><td><Pill value={x.status} /></td>
              <td>{['verified', 'partially_refunded'].includes(x.status) && <button className="btn sm" onClick={() => download(`/api/payments/${x.id}/receipt`, `${x.number}-receipt.pdf`).catch((e) => toast(errorText(e), 'bad'))}>Receipt</button>}</td></tr>))}</tbody></table></div></Card>}
          {p.invoices.length > 0 && <Card title="Invoices" flush><div className="table-wrap"><table className="t"><tbody>{p.invoices.map((i: any) => (
            <tr key={i.id}><td>{i.number}<div className="muted small">due {date(i.due_date)}</div></td><td className="num">{inr(i.amount, true)}</td><td><Pill value={i.status} /></td>
              <td><button className="btn sm" onClick={() => download(`/api/invoices/${i.id}/pdf`, `${i.number}.pdf`).catch((e) => toast(errorText(e), 'bad'))}>PDF</button></td></tr>))}</tbody></table></div></Card>}
          <Card title="Documents" flush>{!p.documents.length ? <div className="card-b"><Empty title="No documents yet" /></div> : <ul className="doc-list">{p.documents.map((d: any) => (
            <li key={d.id}><div style={{ flex: 1 }}><b>{d.title}</b><div className="muted small">{label(d.category)}</div></div><a className="btn sm" href={d.url} target="_blank" rel="noreferrer">Open</a></li>))}</ul>}</Card>
        </div>
      </div>
      {pay && <PayProofModal project={p} milestone={pay} onClose={() => setPay(null)} onDone={() => void reload()} />}
    </>
  );
}

function PayProofModal({ project, milestone, onClose, onDone }: { project: any; milestone: any; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState({ amount: String(milestone.outstanding), payment_date: today(), mode: 'bank_transfer', reference: '' });
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      if (!file) throw new Error('Attach the payment receipt or screenshot');
      const f = await uploadFile(file, file.name);
      const r = await post('/api/portal/payments', { project_id: project.id, payment_milestone_id: milestone.id, ...v, amount: Number(v.amount), receipt_file_id: f.id });
      toast(r.message ?? 'Proof submitted', 'good'); onDone(); onClose();
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  return (
    <Modal title={`Payment proof · ${milestone.name}`} onClose={onClose} footer={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn primary" form="pp" disabled={busy}>{busy ? 'Uploading…' : 'Submit proof'}</button></>}>
      <p className="muted">Pay {inr(milestone.outstanding, true)} to the AIEC account shown on your invoice, then upload the bank receipt or UPI screenshot here. The payment is marked received only after finance verifies it.</p>
      <ErrorBox error={error} />
      <form id="pp" className="form-grid" onSubmit={submit}>
        <label className="field"><span>Amount (₹) <em>*</em></span><input className="input" type="number" step="any" required value={v.amount} onChange={(e) => setV({ ...v, amount: e.target.value })} /></label>
        <label className="field"><span>Paid on <em>*</em></span><input className="input" type="date" required max={today()} value={v.payment_date} onChange={(e) => setV({ ...v, payment_date: e.target.value })} /></label>
        <label className="field"><span>Mode <em>*</em></span><select className="input" value={v.mode} onChange={(e) => setV({ ...v, mode: e.target.value })}>{opts(['bank_transfer', 'upi', 'cheque']).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select></label>
        <label className="field"><span>UTR / transaction / cheque no <em>*</em></span><input className="input" required value={v.reference} onChange={(e) => setV({ ...v, reference: e.target.value })} /></label>
        <label className="field full"><span>Receipt or screenshot <em>*</em></span><input className="input" type="file" accept="image/*,application/pdf" required onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
      </form>
    </Modal>
  );
}

export function CustomerTicketsPage() {
  const { data: s, error, reload } = useApi('/api/portal/summary');
  const [create, setCreate] = useState(false);
  const navigate = useNavigate();
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!s) return <Loading />;
  return (
    <>
      <PageHeader title="Service requests" sub="Report a breakdown or problem with your lift. For a trapped passenger, also call the emergency number on the lift car."
        actions={s.assets.length > 0 && <button className="btn primary" onClick={() => setCreate(true)}><Icon name="plus" />New request</button>} />
      <Card flush>{!s.tickets.length ? <div className="card-b"><Empty title="No service requests" /></div> : (
        <div className="table-wrap"><table className="t"><thead><tr><th>Request</th><th>Lift</th><th>Severity</th><th>Status</th><th>Reported</th></tr></thead>
          <tbody>{s.tickets.map((t: any) => <tr key={t.id} className="click" onClick={() => navigate(`/portal/tickets/${t.id}`)}><td><b>{t.number}</b><div className="small">{t.complaint}</div></td><td>{t.asset_number}</td><td><Pill value={t.severity} /></td><td><Pill value={t.status} /></td><td>{dateTime(t.reported_at)}</td></tr>)}</tbody></table></div>)}
      </Card>
      {create && <TicketModal portal onClose={() => setCreate(false)} onDone={(t) => navigate(`/portal/tickets/${t.id}`)} />}
    </>
  );
}

export function CustomerTicketPage() {
  const { id } = useParams();
  const { data: t, error, reload } = useApi(`/api/service-tickets/${id}`);
  const [modal, setModal] = useState<'confirm' | 'reopen' | null>(null);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!t) return <Loading />;
  const awaiting = ['resolved', 'customer_confirmation'].includes(t.status);
  return (
    <>
      <PageHeader title={`${t.number} · ${t.complaint}`} crumbs={[{ to: '/portal/tickets', label: 'Service requests' }]} sub={<><Pill value={t.status} /> · {t.asset_number}</>}
        actions={awaiting && <><button className="btn" onClick={() => setModal('reopen')}>Not fixed — reopen</button><button className="btn primary" onClick={() => setModal('confirm')}>Confirm resolved</button></>} />
      {awaiting && <div className="alert info" style={{ marginBottom: 12 }}><Icon name="info" /><div>Our technician has marked this resolved. Please confirm, or reopen it if the problem continues.</div></div>}
      <div className="detail">
        <Card title="Request"><KV items={[['Category', label(t.category)], ['Severity', label(t.severity)], ['Reported', dateTime(t.reported_at)], ['Target resolution', dateTime(t.target_resolution_at)],
          ['Technician', t.assigned_to_name ?? t.partner_name ?? 'Being assigned'], ['Resolution', t.resolution ?? '—'], ['Your rating', t.customer_rating ? '★'.repeat(t.customer_rating) : '—']]} /></Card>
        <Card title="Visits">{t.visits.length ? t.visits.map((v: any) => <div key={v.id} style={{ padding: '6px 0' }}><b>{date(v.scheduled_date)}</b> <Pill value={v.status} /><div className="small muted">{v.work_done ?? ''}</div></div>) : <div className="muted small">No visit scheduled yet.</div>}</Card>
      </div>
      {modal === 'confirm' && <FormModal title="Confirm resolved" submitLabel="Confirm" onClose={() => setModal(null)} onDone={() => void reload()} initial={{ rating: '5' }}
        fields={[{ name: 'rating', label: 'How was the service? (1–5)', type: 'select', required: true, options: ['5', '4', '3', '2', '1'].map((n) => ({ value: n, label: `${'★'.repeat(Number(n))} (${n})` })) }, { name: 'comment', label: 'Comment', type: 'textarea' }]}
        onSubmit={(v) => post(`/api/service-tickets/${t.id}/customer-feedback`, { action: 'confirm', rating: Number(v.rating), comment: v.comment })} />}
      {modal === 'reopen' && <FormModal title="Reopen request" submitLabel="Reopen" onClose={() => setModal(null)} onDone={() => void reload()}
        fields={[{ name: 'comment', label: 'What is still wrong?', type: 'textarea', required: true }]} onSubmit={(v) => post(`/api/service-tickets/${t.id}/customer-feedback`, { action: 'reopen', comment: v.comment })} />}
    </>
  );
}
