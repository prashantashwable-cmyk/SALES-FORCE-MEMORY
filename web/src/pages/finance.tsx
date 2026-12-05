import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { download, get, post, uploadFile } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { date, dateTime, inr, inrShort, label, today } from '../lib/format';
import { ActionButton, Card, ErrorBox, FormModal, Input, KV, ListView, Loading, Modal, PageHeader, Pill, Tabs, Timeline, errorText, opts, useToast } from '../components/ui';
import { ColumnChart } from '../components/charts';
import { Icon } from '../components/icons';
import { Kpi } from './Dashboard';

const PAYMENT_STATUSES = ['proof_submitted', 'under_verification', 'verified', 'rejected', 'disputed', 'partially_refunded', 'refunded'] as const;
const PAYMENT_MODES = ['bank_transfer', 'upi', 'cheque', 'cash', 'card', 'gateway', 'other'] as const;
const MILESTONE_STATUSES = ['not_due', 'due', 'proof_submitted', 'under_verification', 'partially_paid', 'verified', 'overdue', 'disputed', 'refunded'] as const;
const AGING = ['current', '1-30', '31-60', '61-90', '90+'] as const;

/* ------------------------------------------------------------------ Payments hub */

export function PaymentsPage() {
  const { can } = useAuth();
  const [sp, setSp] = useSearchParams();
  const tab = sp.get('tab') ?? 'payments';
  const projectId = sp.get('project_id');
  const summary = useApi(can('finance.view') ? '/api/finance/summary' : null);
  const [record, setRecord] = useState(false);
  const [bump, setBump] = useState(0);
  const s = summary.data;
  const agingData = AGING.map((b) => {
    const row = s?.aging.find((a: any) => a.bucket === b);
    return { label: b === 'current' ? 'Not yet due' : `${b} days`, value: Number(row?.amount ?? 0), hint: `${row?.n ?? 0} milestone(s)` };
  });
  const setTab = (k: string) => { const n = new URLSearchParams(); n.set('tab', k); if (projectId) n.set('project_id', projectId); setSp(n, { replace: true }); };
  return (
    <>
      <PageHeader title="Payments & receivables" sub="A collection counts only after finance verifies it against the bank statement — an uploaded screenshot is just a proof."
        actions={can('finance.record_payment') && <button className="btn primary" onClick={() => setRecord(true)}><Icon name="plus" />Record payment</button>} />
      <ErrorBox error={summary.error} retry={summary.reload} />
      {s && (
        <div className="grid g4 kpis" style={{ marginBottom: 16 }}>
          <Kpi label="Collected (verified)" value={inrShort(s.collected)} sub={`of ${inrShort(s.billed_total)} contracted`} />
          <Kpi label="Receivable (due now)" value={inrShort(s.receivable)} sub="Raised milestones not yet verified" to="/payments?tab=receivables" />
          <Kpi label="Overdue" value={inrShort(s.overdue)} flag={Number(s.overdue) > 0 ? { tone: 'bad', text: 'Needs follow-up' } : { tone: 'good', text: 'Nothing overdue' }} to="/payments?tab=receivables&status=overdue" />
          <Kpi label="Awaiting verification" value={s.pending_verification.n} sub={inr(s.pending_verification.amount)} to="/payments?status=proof_submitted"
            flag={s.pending_verification.n ? { tone: 'warn', text: 'Proofs to check' } : undefined} />
        </div>
      )}
      {s && <div className="grid g2" style={{ marginBottom: 16 }}>
        <Card title="Receivables by age"><ColumnChart data={agingData} format={inrShort} height={170} /></Card>
        <Card title="How money is counted">
          <ol className="small" style={{ margin: 0, paddingLeft: 18, lineHeight: 1.7 }}>
            <li>A milestone becomes <b>due</b> when its trigger fires, and an invoice is raised.</li>
            <li>The customer (portal) or finance records the payment as a <b>proof</b>.</li>
            <li>A <b>different</b> finance user checks the bank statement and verifies it.</li>
            <li>Only then do collections, receipts and partner commission update.</li>
          </ol>
        </Card>
      </div>}
      {projectId && <div className="alert info" style={{ marginBottom: 12 }}><Icon name="info" /><div>Showing records for one project. <Link to={`/projects/${projectId}?tab=payments`}>Open project</Link> · <Link to={`/payments?tab=${tab}`}>Show all</Link></div></div>}
      <Tabs value={tab} onChange={setTab} tabs={[{ key: 'payments', label: 'Payments' }, { key: 'receivables', label: 'Payment milestones' }, ...(can('finance.verify_payment', 'finance.request_adjustment') ? [{ key: 'refunds', label: 'Refunds' }] : [])]} />
      <div key={`${tab}-${bump}`}>
        {tab === 'payments' && <ListView endpoint="/api/payments" module="payments" defaultSort="created_at" rowLink={(r) => `/payments/${r.id}`} extraParams={projectId ? { project_id: projectId } : undefined}
          filters={[{ key: 'status', label: 'Status', options: opts(PAYMENT_STATUSES) }, { key: 'mode', label: 'Mode', options: opts(PAYMENT_MODES) },
            { key: 'source', label: 'Recorded via', options: [{ value: 'finance', label: 'Finance' }, { value: 'customer_portal', label: 'Customer portal' }, { value: 'gateway', label: 'Gateway' }] }]}
          columns={[
            { key: 'number', label: 'Payment', render: (r) => <><b>{r.number}</b><div className="muted small">{r.project_number} · {r.milestone_name}</div></> },
            { key: 'customer_name', label: 'Customer' },
            { key: 'amount', label: 'Amount', sort: 'amount', align: 'right', render: (r) => <>{inr(r.amount, true)}{Number(r.amount_refunded) > 0 && <div className="muted small">refunded {inr(r.amount_refunded)}</div>}</> },
            { key: 'payment_date', label: 'Paid on', sort: 'payment_date', render: (r) => date(r.payment_date) },
            { key: 'mode', label: 'Mode', render: (r) => <>{label(r.mode)}<div className="muted small">{r.reference ?? '—'}</div></> },
            { key: 'status', label: 'Status', render: (r) => <Pill value={r.status} /> },
            { key: 'recorded_by_name', label: 'Recorded / verified', render: (r) => <>{r.recorded_by_name}<div className="muted small">{r.verified_by_name ? `✓ ${r.verified_by_name}` : 'not verified'}</div></> },
          ]} />}
        {tab === 'receivables' && <ReceivablesList projectId={projectId} />}
        {tab === 'refunds' && <ListView endpoint="/api/refunds" module="refunds" defaultSort="created_at" rowLink={(r) => `/payments/${r.payment_id}`}
          filters={[{ key: 'status', label: 'Status', options: opts(['pending_approval', 'approved', 'rejected', 'processed']) }]}
          columns={[
            { key: 'number', label: 'Refund', render: (r) => <><b>{r.number}</b><div className="muted small">{r.payment_number} · {r.project_number}</div></> },
            { key: 'amount', label: 'Amount', align: 'right', sort: 'amount', render: (r) => inr(r.amount, true) },
            { key: 'reason', label: 'Reason', render: (r) => <span className="small">{r.reason}</span> },
            { key: 'status', label: 'Status', render: (r) => <Pill value={r.status} /> },
            { key: 'requested_by_name', label: 'Requested by' },
            { key: 'created_at', label: 'Requested', sort: 'created_at', render: (r) => dateTime(r.created_at) },
          ]} />}
      </div>
      {record && <RecordPaymentModal projectId={projectId} onClose={() => setRecord(false)} onDone={() => { setBump((b) => b + 1); void summary.reload(); }} />}
    </>
  );
}

function ReceivablesList({ projectId }: { projectId: string | null }) {
  const { can } = useAuth();
  const [due, setDue] = useState<any>(null);
  const [bump, setBump] = useState(0);
  return (
    <>
      <ListView key={bump} endpoint="/api/payment-milestones" module="payment_milestones" defaultSort="due_date" extraParams={projectId ? { project_id: projectId } : undefined}
        filters={[{ key: 'status', label: 'Status', options: opts(MILESTONE_STATUSES) }]}
        columns={[
          { key: 'name', label: 'Milestone', render: (r) => <><b>{r.name}</b> <span className="muted small">{Number(r.percentage)}%</span><div className="muted small"><Link to={`/projects/${r.project_id}?tab=payments`} onClick={(e) => e.stopPropagation()}>{r.project_number}</Link> · {r.customer_name}</div></> },
          { key: 'amount_due', label: 'Due', align: 'right', sort: 'amount_due', render: (r) => inr(r.amount_due) },
          { key: 'amount_verified', label: 'Verified', align: 'right', render: (r) => inr(Number(r.amount_verified) - Number(r.amount_refunded)) },
          { key: 'outstanding', label: 'Outstanding', align: 'right', render: (r) => <b>{inr(r.outstanding)}</b> },
          { key: 'due_date', label: 'Due date', sort: 'due_date', render: (r) => r.due_date ? <>{date(r.due_date)}{r.days_past_due > 0 && <div className="bad-text small">{r.days_past_due} days late</div>}</> : <span className="muted small">{label(r.trigger_type)}{r.trigger_ref ? `: ${label(r.trigger_ref)}` : ''}</span> },
          { key: 'status', label: 'Status', render: (r) => <Pill value={r.status} /> },
          { key: 'actions', label: '', render: (r) => r.status === 'not_due' && can('finance.invoice') ? <button className="btn sm" onClick={(e) => { e.stopPropagation(); setDue(r); }}>Raise now</button> : null },
        ]} />
      {due && <FormModal title={`Raise ${due.name} now`} submitLabel="Mark due & invoice" onClose={() => setDue(null)} onDone={() => setBump((b) => b + 1)}
        intro={<p className="muted">This milestone normally becomes due on its trigger ({label(due.trigger_type)}). Raising it early issues an invoice and notifies the customer.</p>}
        fields={[{ name: 'reason', label: 'Reason', type: 'textarea', required: true }]} onSubmit={(v) => post(`/api/payment-milestones/${due.id}/mark-due`, v)} />}
    </>
  );
}

/** Finance records a collection; it is saved as a proof awaiting verification by another user. */
export function RecordPaymentModal({ projectId, onClose, onDone }: { projectId?: string | null; onClose: () => void; onDone: () => void }) {
  const projects = useApi(projectId ? null : '/api/projects?pageSize=100&sort=created_at');
  const [v, setV] = useState<Record<string, any>>({ project_id: projectId ?? '', payment_milestone_id: '', amount: '', payment_date: today(), mode: 'bank_transfer', reference: '', notes: '' });
  const [project, setProject] = useState<any>(null);
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  useEffect(() => {
    setProject(null);
    if (v.project_id) get(`/api/projects/${v.project_id}`).then(setProject).catch(setError);
  }, [v.project_id]);
  const open = (project?.payment_milestones ?? []).filter((m: any) => m.status !== 'verified');
  const outstanding = (m: any) => Number(m.amount_due) - Number(m.amount_verified) + Number(m.amount_refunded);
  const set = (k: string, val: any) => setV((s) => {
    const n = { ...s, [k]: val };
    if (k === 'payment_milestone_id') { const m = open.find((x: any) => x.id === val); if (m) n.amount = String(outstanding(m)); }
    if (k === 'project_id') n.payment_milestone_id = '';
    return n;
  });
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const receipt = file ? await uploadFile(file, file.name) : null;
      const r = await post('/api/payments', { ...v, amount: Number(v.amount), reference: v.reference || null, notes: v.notes || null, receipt_file_id: receipt?.id ?? null });
      toast(`Payment ${r.number ?? ''} recorded — awaiting verification`, 'good');
      onDone(); onClose();
    } catch (err) { setError(err); } finally { setBusy(false); }
  };
  const projOpts = (projects.data?.rows ?? []).filter((p: any) => p.status !== 'cancelled').map((p: any) => ({ value: p.id, label: `${p.number} · ${p.name}` }));
  return (
    <Modal title="Record payment" onClose={onClose} footer={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn primary" form="rp" disabled={busy}>{busy ? 'Saving…' : 'Record as proof'}</button></>}>
      <div className="alert info" style={{ marginBottom: 12 }}><Icon name="info" /><div>The payment is saved as <b>proof submitted</b>. It counts towards collections only after a different finance user verifies it.</div></div>
      <ErrorBox error={error} />
      <form id="rp" className="form-grid" onSubmit={submit}>
        {!projectId && <Input def={{ name: 'project_id', label: 'Project', type: 'select', required: true, full: true, options: projOpts }} value={v.project_id} onChange={(x) => set('project_id', x)} />}
        <Input def={{ name: 'payment_milestone_id', label: 'Payment milestone', type: 'select', required: true, full: true,
          options: open.map((m: any) => ({ value: m.id, label: `${m.name} · outstanding ${inr(outstanding(m))} · ${label(m.status)}` })),
          help: project && !open.length ? 'All milestones of this project are fully verified.' : undefined }} value={v.payment_milestone_id} onChange={(x) => set('payment_milestone_id', x)} />
        <Input def={{ name: 'amount', label: 'Amount (₹)', type: 'number', required: true, min: 1 }} value={v.amount} onChange={(x) => set('amount', x)} />
        <Input def={{ name: 'payment_date', label: 'Payment date', type: 'date', required: true, max: undefined }} value={v.payment_date} onChange={(x) => set('payment_date', x)} />
        <Input def={{ name: 'mode', label: 'Mode', type: 'select', required: true, options: opts(PAYMENT_MODES) }} value={v.mode} onChange={(x) => set('mode', x)} />
        <Input def={{ name: 'reference', label: 'UTR / cheque no / transaction id', required: v.mode !== 'cash' }} value={v.reference} onChange={(x) => set('reference', x)} />
        <label className="field full"><span>Receipt or bank advice (optional)</span><input type="file" className="input" accept="image/*,application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
        <Input def={{ name: 'notes', label: 'Notes', type: 'textarea' }} value={v.notes} onChange={(x) => set('notes', x)} />
      </form>
    </Modal>
  );
}

/* ------------------------------------------------------------------ Payment detail */

export function PaymentDetailPage() {
  const { id } = useParams();
  const { data: p, error, reload } = useApi(`/api/payments/${id}`);
  const { can, me } = useAuth();
  const toast = useToast();
  const [modal, setModal] = useState<string | null>(null);
  const [processing, setProcessing] = useState<any>(null);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!p) return <Loading rows={6} />;
  const pending = ['proof_submitted', 'under_verification', 'disputed'].includes(p.status);
  const verifier = can('finance.verify_payment');
  const refundable = ['verified', 'partially_refunded'].includes(p.status) && can('finance.request_adjustment');
  const receiptable = ['verified', 'partially_refunded', 'refunded'].includes(p.status);
  return (
    <>
      <PageHeader title={`${p.number} · ${inr(p.amount, true)}`} crumbs={[{ to: '/payments', label: 'Payments' }]}
        sub={<><Pill value={p.status} /> · <Link to={`/projects/${p.project_id}?tab=payments`}>{p.project_number}</Link> · {p.customer_name} · {p.milestone_name}</>}
        actions={<>
          {receiptable && <button className="btn" onClick={() => download(`/api/payments/${p.id}/receipt`, `${p.number}-receipt.pdf`).catch((e) => toast(errorText(e), 'bad'))}><Icon name="download" />Receipt</button>}
          {refundable && <button className="btn" onClick={() => setModal('refund')}>Request refund</button>}
          {verifier && p.can_verify && p.status === 'proof_submitted' && <ActionButton action={() => post(`/api/payments/${p.id}/start-review`)} done={() => { toast('Review started', 'good'); void reload(); }}>Start review</ActionButton>}
          {verifier && p.can_verify && ['proof_submitted', 'under_verification'].includes(p.status) && <button className="btn" onClick={() => setModal('dispute')}>Dispute</button>}
          {verifier && p.can_verify && pending && <button className="btn danger" onClick={() => setModal('reject')}>Reject</button>}
          {verifier && p.can_verify && pending && <button className="btn primary" onClick={() => setModal('verify')}><Icon name="check" />Verify</button>}
        </>} />
      {pending && verifier && !p.can_verify && p.recorded_by === me?.user.id && <div className="alert info" style={{ marginBottom: 16 }}><Icon name="info" /><div>You recorded this payment, so a different finance user must verify it.</div></div>}
      {pending && !verifier && <div className="alert warn" style={{ marginBottom: 16 }}><Icon name="alert" /><div>Awaiting finance verification. Not counted as received yet.</div></div>}
      {p.status === 'rejected' && <div className="alert bad" style={{ marginBottom: 16 }}><Icon name="alert" /><div>Rejected: {p.verification_notes}</div></div>}
      <div className="detail">
        <div className="stack">
          <Card title="Payment">
            <KV items={[['Amount', inr(p.amount, true)], ['Paid on', date(p.payment_date)], ['Mode', label(p.mode)], ['Reference', p.reference ?? '—'], ['Bank account', p.bank_account ?? '—'],
              ['Recorded via', label(p.source)], ['Recorded by', `${p.recorded_by_name ?? '—'} · ${dateTime(p.created_at)}`],
              ['Verified by', p.verified_by_name ? `${p.verified_by_name} · ${dateTime(p.verified_at)}` : '—'], ['Bank statement ref', p.bank_statement_ref ?? '—'],
              ['Refunded', Number(p.amount_refunded) > 0 ? inr(p.amount_refunded, true) : '—'], ['Notes', p.notes ?? '—']]} />
          </Card>
          <Card title="Proof">
            {p.receipt_url ? (p.receipt_mime?.startsWith('image/')
              ? <a href={p.receipt_url} target="_blank" rel="noreferrer"><img src={p.receipt_url} alt="Payment proof" className="proof-img" /></a>
              : <a className="btn" href={p.receipt_url} target="_blank" rel="noreferrer"><Icon name="file" />Open uploaded proof</a>)
              : <div className="muted small">No receipt file attached{p.source === 'finance' ? ' (recorded by finance from the bank advice)' : ''}.</div>}
            <p className="muted small" style={{ marginTop: 8 }}>An uploaded screenshot is evidence only; the verifier must match it with the bank statement.</p>
          </Card>
          {p.refunds?.length > 0 && <Card title="Refunds" flush>
            <div className="table-wrap"><table className="t"><thead><tr><th>Refund</th><th className="num">Amount</th><th>Reason</th><th>Status</th><th /></tr></thead>
              <tbody>{p.refunds.map((r: any) => (
                <tr key={r.id}><td>{r.number}<div className="muted small">{dateTime(r.created_at)}</div></td><td className="num">{inr(r.amount, true)}</td><td className="small">{r.reason}</td>
                  <td><Pill value={r.status} />{r.processed_reference && <div className="muted small">ref {r.processed_reference}</div>}</td>
                  <td>{r.status === 'approved' && verifier && <button className="btn sm primary" onClick={() => setProcessing(r)}>Mark processed</button>}</td></tr>))}</tbody></table></div>
          </Card>}
        </div>
        <div className="stack">
          <Card title="Verification trail">
            {p.verifications.length ? <Timeline items={p.verifications.map((v: any) => ({ id: v.id, title: label(v.action), meta: `${v.actor_name} · ${dateTime(v.created_at)}`, body: v.notes }))} />
              : <div className="muted small">No verification action yet.</div>}
          </Card>
          <Card title="Partner commission">
            {p.commissions.length ? p.commissions.map((c: any) => (
              <div key={c.id} className="row" style={{ justifyContent: 'space-between' }}><Link to={`/commissions?entry=${c.id}`}>{c.number}</Link><span>{inr(Number(c.calculated_amount) + Number(c.adjustments_total), true)}</span><Pill value={c.status} /></div>))
              : <div className="muted small">{['verified', 'partially_refunded'].includes(p.status) ? <>No commission entry. Either the project has no partner or matching rule, or this payment was verified before the partner accepted — use <Link to={`/projects/${p.project_id}`}>Accrue commissions</Link> on the project.</> : 'Commission accrues only after verification.'}</div>}
          </Card>
        </div>
      </div>
      {modal === 'verify' && <FormModal title={`Verify ${p.number}`} submitLabel="Verify payment" onClose={() => setModal(null)} onDone={() => void reload()}
        intro={<p className="muted">Confirm {inr(p.amount, true)} (ref <b>{p.reference ?? '—'}</b>) appears on the bank statement. Verification updates collections, issues the receipt and accrues partner commission. It cannot be edited afterwards — corrections go through a refund or adjustment.</p>}
        fields={[{ name: 'bank_statement_ref', label: 'Bank statement line / reference', required: true }, { name: 'notes', label: 'Notes', type: 'textarea' }]}
        onSubmit={(v) => post(`/api/payments/${p.id}/verify`, v)} />}
      {(modal === 'reject' || modal === 'dispute') && <FormModal title={`${modal === 'reject' ? 'Reject' : 'Dispute'} ${p.number}`} submitLabel={modal === 'reject' ? 'Reject proof' : 'Mark disputed'} onClose={() => setModal(null)} onDone={() => void reload()}
        fields={[{ name: 'reason', label: 'Reason', type: 'textarea', required: true, help: modal === 'reject' ? 'The customer and the person who recorded it are notified.' : 'Use when the amount or reference needs clarification with the bank or customer.' }]}
        onSubmit={(v) => post(`/api/payments/${p.id}/${modal}`, v)} />}
      {modal === 'refund' && <FormModal title={`Request refund on ${p.number}`} submitLabel="Request approval" onClose={() => setModal(null)} onDone={() => void reload()}
        intro={<p className="muted">Refundable: {inr(Number(p.amount) - Number(p.amount_refunded), true)}. The refund needs approval, then is processed with the bank reference. Partner commission is reversed proportionally.</p>}
        fields={[{ name: 'amount', label: 'Amount (₹)', type: 'number', required: true }, { name: 'reason', label: 'Reason', type: 'textarea', required: true }]}
        onSubmit={(v) => post(`/api/payments/${p.id}/refunds`, v)} />}
      {processing && <FormModal title={`Process refund ${processing.number}`} submitLabel="Mark processed" onClose={() => setProcessing(null)} onDone={() => void reload()}
        fields={[{ name: 'processed_reference', label: 'Bank transfer reference', required: true }]} onSubmit={(v) => post(`/api/refunds/${processing.id}/process`, v)} />}
    </>
  );
}

/* ------------------------------------------------------------------ Invoices */

export function InvoicesPage() {
  const { can } = useAuth();
  const toast = useToast();
  const [credit, setCredit] = useState<any>(null);
  return (
    <>
      <PageHeader title="Invoices" sub="Raised automatically when a payment milestone becomes due. Status follows verified collections; corrections are credit notes, approved by a second person." />
      <ListView endpoint="/api/invoices" module="invoices" defaultSort="issue_date"
        filters={[{ key: 'status', label: 'Status', options: opts(['issued', 'partially_paid', 'paid', 'cancelled']) }]}
        columns={[
          { key: 'number', label: 'Invoice', render: (r) => <><b>{r.number}</b><div className="muted small"><Link to={`/projects/${r.project_id}?tab=payments`}>{r.project_number}</Link> · {r.milestone_name ?? r.notes}</div></> },
          { key: 'customer_name', label: 'Customer' },
          { key: 'issue_date', label: 'Issued', sort: 'issue_date', render: (r) => date(r.issue_date) },
          { key: 'due_date', label: 'Due', sort: 'due_date', render: (r) => date(r.due_date) },
          { key: 'amount', label: 'Amount', align: 'right', sort: 'amount', render: (r) => <>{inr(r.amount, true)}{Number(r.credited) > 0 && <div className="muted small">credited {inr(r.credited)}</div>}</> },
          { key: 'status', label: 'Status', render: (r) => <Pill value={r.status} /> },
          { key: 'actions', label: '', render: (r) => <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button className="btn sm" onClick={() => download(`/api/invoices/${r.id}/pdf`, `${r.number}.pdf`).catch((e) => toast(errorText(e), 'bad'))}><Icon name="download" />PDF</button>
            {can('finance.request_adjustment') && r.status !== 'cancelled' && <button className="btn sm" onClick={() => setCredit(r)}>Credit note</button>}
          </div> },
        ]} />
      {credit && <FormModal title={`Credit note on ${credit.number}`} submitLabel="Request approval" onClose={() => setCredit(null)} onDone={() => toast('Credit note sent for approval', 'good')}
        intro={<p className="muted">Invoice amount {inr(credit.amount, true)}. A credit note never edits the invoice; it is a separate approved document.</p>}
        fields={[{ name: 'amount', label: 'Amount (₹)', type: 'number', required: true }, { name: 'reason', label: 'Reason', type: 'textarea', required: true }]}
        onSubmit={(v) => post(`/api/invoices/${credit.id}/credit-notes`, v)} />}
    </>
  );
}
