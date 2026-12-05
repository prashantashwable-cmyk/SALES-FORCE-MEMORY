import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { patch, post, qs } from '../lib/api';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { date, dateTime, inr, inrShort, label, today } from '../lib/format';
import { ActionButton, Card, Empty, ErrorBox, FormModal, KV, ListView, Loading, Modal, PageHeader, Pill, Tabs, opts, useToast } from '../components/ui';
import { BarList, SegmentBar } from '../components/charts';
import { Icon } from '../components/icons';
import { Kpi } from './Dashboard';

const ENTRY_STATUSES = ['accrued', 'under_review', 'approved', 'partially_paid', 'paid', 'rejected', 'reversed', 'not_eligible'] as const;
const STATUS_COLOR: Record<string, string> = { accrued: 'var(--s1)', under_review: 'var(--s2)', approved: 'var(--s3)', partially_paid: 'var(--s4)', paid: 'var(--muted-ink, #7b8794)' };

/**
 * Commission ledger. Internal users see every partner; partner users (portal) see only their own
 * entries — the server enforces this, the page just hides internal actions.
 */
export function CommissionsPage({ portal = false }: { portal?: boolean }) {
  const { can } = useAuth();
  const [sp, setSp] = useSearchParams();
  const tab = sp.get('tab') ?? 'entries';
  const entry = sp.get('entry');
  const setTab = (k: string) => setSp(new URLSearchParams({ tab: k }), { replace: true });
  const closeEntry = () => { const n = new URLSearchParams(sp); n.delete('entry'); setSp(n, { replace: true }); };
  const tabs = [{ key: 'entries', label: 'Ledger' }, { key: 'payouts', label: 'Payouts' },
    ...(!portal && can('commissions.rules', 'commissions.view') ? [{ key: 'rules', label: 'Rules' }] : []), ...(!portal ? [{ key: 'summary', label: 'By partner' }] : [])];
  return (
    <>
      <PageHeader title={portal ? 'My commissions' : 'Partner commissions'}
        sub="Commission accrues only on customer payments verified by finance, under the rule recorded on each entry. Approval and payout are separate steps by different people." />
      <Tabs value={tab} onChange={setTab} tabs={tabs} />
      {tab === 'entries' && <EntriesList portal={portal} />}
      {tab === 'payouts' && <PayoutsList portal={portal} />}
      {tab === 'rules' && <RulesList />}
      {tab === 'summary' && <SummaryView />}
      {entry && <EntryModal id={entry} portal={portal} onClose={closeEntry} />}
    </>
  );
}

function EntriesList({ portal }: { portal: boolean }) {
  const { can } = useAuth();
  const [sp, setSp] = useSearchParams();
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(1);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const toast = useToast();
  const { data, error, loading, reload } = useApi(`/api/commission-entries${qs({ status, page, pageSize: 25, sort: 'created_at', dir: 'desc' })}`);
  const manage = !portal && can('commissions.manage');
  const accrued = (data?.rows ?? []).filter((r: any) => r.status === 'accrued');
  const open = (id: string) => { const n = new URLSearchParams(sp); n.set('entry', id); setSp(n, { replace: true }); };
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <section className="card">
      <div className="toolbar">
        <select className="input" aria-label="Status" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); setSel(new Set()); }}>
          <option value="">Status: all</option>{opts(ENTRY_STATUSES).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
        <div className="spacer" />
        {manage && <ActionButton className="btn primary sm" disabled={!sel.size} action={() => post('/api/commission-entries/submit', { ids: [...sel] })}
          done={(r: any) => { const ok = r.results.filter((x: any) => x.ok).length; toast(`${ok} entr${ok === 1 ? 'y' : 'ies'} sent for approval`, ok ? 'good' : 'bad'); setSel(new Set()); void reload(); }}>
          Submit {sel.size || ''} for approval</ActionButton>}
      </div>
      <ErrorBox error={error} retry={reload} />
      {loading && !data ? <div className="card-b"><Loading /></div> : !data?.rows.length ? <Empty title="No commission entries" /> : (
        <div className="table-wrap"><table className="t">
          <thead><tr>
            {manage && <th style={{ width: 32 }}><input type="checkbox" aria-label="Select all accrued" checked={accrued.length > 0 && accrued.every((r: any) => sel.has(r.id))}
              onChange={(e) => setSel(e.target.checked ? new Set(accrued.map((r: any) => r.id)) : new Set())} /></th>}
            <th>Entry</th>{!portal && <th>Partner</th>}<th>Basis</th><th className="num">Net</th><th className="num">Approved</th><th className="num">Paid</th><th>Status</th><th>Accrued</th>
          </tr></thead>
          <tbody>{data.rows.map((r: any) => (
            <tr key={r.id} className="click" onClick={() => open(r.id)} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && open(r.id)}>
              {manage && <td onClick={(e) => e.stopPropagation()}>{r.status === 'accrued' && <input type="checkbox" aria-label={`Select ${r.number}`} checked={sel.has(r.id)}
                onChange={(e) => setSel((s) => { const n = new Set(s); if (e.target.checked) n.add(r.id); else n.delete(r.id); return n; })} />}</td>}
              <td><b>{r.number}</b><div className="muted small">{r.project_number} · {r.payment_number} ({inr(r.payment_amount)})</div></td>
              {!portal && <td>{r.partner_name}</td>}
              <td className="small">{r.calculation_basis}{r.direction === 'receivable_from_partner' && <div className="muted">receivable from partner</div>}</td>
              <td className="num">{inr(r.net_amount, true)}{Number(r.adjustments_total) !== 0 && <div className="muted small">adj {inr(r.adjustments_total)}</div>}</td>
              <td className="num">{Number(r.approved_amount) ? inr(r.approved_amount) : '—'}</td>
              <td className="num">{Number(r.paid_amount) ? inr(r.paid_amount) : '—'}</td>
              <td><Pill value={r.status} /></td>
              <td>{date(r.created_at)}</td>
            </tr>))}</tbody>
        </table></div>
      )}
      {data && data.total > 0 && <div className="pager"><span>{data.total} entries · page {page} of {pages}</span>
        <button className="btn sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button><button className="btn sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</button></div>}
    </section>
  );
}

function EntryModal({ id, portal, onClose }: { id: string; portal: boolean; onClose: () => void }) {
  const { can } = useAuth();
  const { data: e, error, reload } = useApi(`/api/commission-entries/${id}`);
  const [form, setForm] = useState<'adjust' | 'dispute' | null>(null);
  return (
    <Modal title={e ? `Commission ${e.number}` : 'Commission entry'} onClose={onClose} wide>
      <ErrorBox error={error} retry={reload} />
      {!e ? <Loading /> : <>
        <div className="row wrap" style={{ marginBottom: 12 }}><Pill value={e.status} />
          <span className="muted small">{e.partner_name} · {portal ? e.project_number : <Link to={`/projects/${e.project_id}`}>{e.project_number}</Link>} · payment {e.payment_number} of {inr(e.payment_amount, true)} on {date(e.payment_date)}</span></div>
        <KV items={[['Calculation', e.calculation_basis], ['Calculated', inr(e.calculated_amount, true)], ['Adjustments', inr(e.adjustments_total, true)],
          ['Net', <b key="n">{inr(Number(e.calculated_amount) + Number(e.adjustments_total), true)}</b>], ['Approved', Number(e.approved_amount) ? `${inr(e.approved_amount, true)} by ${e.approved_by_name ?? '—'}` : '—'],
          ['Paid', inr(e.paid_amount, true)], ['Rule snapshot', e.rule_snapshot ? <code key="r" className="small">{JSON.stringify(e.rule_snapshot)}</code> : '—']]} />
        <h3 className="h3" style={{ marginTop: 16 }}>Adjustments</h3>
        {e.adjustments.length ? <table className="t"><tbody>{e.adjustments.map((a: any) => <tr key={a.id}><td>{label(a.kind)}</td><td className="num">{inr(a.amount, true)}</td><td className="small">{a.reason}</td><td className="small muted">{a.created_by_name} · {dateTime(a.created_at)}</td></tr>)}</tbody></table>
          : <div className="muted small">None. Adjustments are separate approved records; the original calculation is never edited.</div>}
        {e.payouts.length > 0 && <><h3 className="h3" style={{ marginTop: 16 }}>Payouts</h3>
          <table className="t"><tbody>{e.payouts.map((p: any) => <tr key={p.number}><td>{p.number}</td><td className="num">{inr(p.amount, true)}</td><td><Pill value={p.status} /></td><td>{p.paid_at ? date(p.paid_at) : '—'}</td></tr>)}</tbody></table></>}
        <div className="row" style={{ marginTop: 16, justifyContent: 'flex-end' }}>
          <button className="btn" onClick={() => setForm('dispute')}>Raise dispute</button>
          {!portal && can('commissions.manage') && e.status !== 'not_eligible' && <button className="btn primary" onClick={() => setForm('adjust')}>Request adjustment</button>}
        </div>
      </>}
      {form === 'adjust' && <FormModal title="Request commission adjustment" submitLabel="Send for approval" onClose={() => setForm(null)} onDone={() => void reload()} initial={{ kind: 'correction' }}
        intro={<p className="muted">Use a negative amount to reduce the commission. Another user with approval rights must approve it.</p>}
        fields={[{ name: 'kind', label: 'Kind', type: 'select', required: true, options: opts(['correction', 'reversal', 'dispute_resolution']) },
          { name: 'amount', label: 'Amount (₹, + or −)', type: 'number', required: true }, { name: 'reason', label: 'Reason', type: 'textarea', required: true }]}
        onSubmit={(v) => post(`/api/commission-entries/${id}/adjustments`, v)} />}
      {form === 'dispute' && <FormModal title="Raise a dispute" submitLabel="Send to finance" onClose={() => setForm(null)}
        fields={[{ name: 'reason', label: 'What is wrong with this entry?', type: 'textarea', required: true }]} onSubmit={(v) => post(`/api/commission-entries/${id}/dispute`, v)} />}
    </Modal>
  );
}

function PayoutsList({ portal }: { portal: boolean }) {
  const { can } = useAuth();
  const [create, setCreate] = useState(false);
  const [paid, setPaid] = useState<any>(null);
  const [cancel, setCancel] = useState<any>(null);
  const [view, setView] = useState<string | null>(null);
  const [bump, setBump] = useState(0);
  const manage = !portal && can('commissions.manage');
  const summary = useApi(create ? '/api/commissions/summary' : null);
  const refresh = () => setBump((b) => b + 1);
  return (
    <>
      <ListView key={bump} endpoint="/api/commission-payouts" module="commission_payouts" defaultSort="created_at" rowLink={undefined}
        filters={[{ key: 'status', label: 'Status', options: opts(['pending_approval', 'approved', 'paid', 'rejected', 'cancelled']) }]}
        toolbar={manage && <button className="btn sm primary" onClick={() => setCreate(true)}><Icon name="plus" />New payout</button>}
        columns={[
          { key: 'number', label: 'Payout', render: (r) => <button className="btn ghost sm" style={{ padding: 0 }} onClick={() => setView(r.id)}><b>{r.number}</b></button> },
          ...(!portal ? [{ key: 'partner_name', label: 'Partner' }] : []),
          { key: 'amount', label: 'Amount', align: 'right' as const, sort: 'amount', render: (r: any) => inr(r.amount, true) },
          { key: 'entry_count', label: 'Entries', align: 'right' as const },
          { key: 'status', label: 'Status', render: (r: any) => <Pill value={r.status} /> },
          { key: 'payout_reference', label: 'Reference', render: (r: any) => r.payout_reference ? <>{r.payout_reference}<div className="muted small">{label(r.payout_mode)} · {date(r.paid_at)}</div></> : '—' },
          { key: 'created_at', label: 'Requested', sort: 'created_at', render: (r: any) => <>{date(r.created_at)}<div className="muted small">{r.requested_by_name}</div></> },
          ...(manage ? [{ key: 'actions', label: '', render: (r: any) => <div className="row" style={{ justifyContent: 'flex-end' }}>
            {r.status === 'approved' && <button className="btn sm primary" onClick={() => setPaid(r)}>Mark paid</button>}
            {['pending_approval', 'approved'].includes(r.status) && <button className="btn sm" onClick={() => setCancel(r)}>Cancel</button>}
          </div> }] : []),
        ]} />
      {create && <FormModal title="New commission payout" submitLabel="Request approval" onClose={() => setCreate(false)} onDone={refresh}
        intro={<p className="muted">Bundles every approved, unpaid entry of the partner. The payout needs approval before it can be marked paid; partner bank details must be on record.</p>}
        fields={[{ name: 'partner_id', label: 'Partner', type: 'select', required: true,
          options: (summary.data?.by_partner ?? []).map((p: any) => ({ value: p.id, label: `${p.legal_name} · payable ${inr(p.payable)}` })) },
          { name: 'notes', label: 'Notes', type: 'textarea' }]}
        onSubmit={(v) => post('/api/commission-payouts', v)} />}
      {paid && <FormModal title={`Mark ${paid.number} paid`} submitLabel="Record payment" onClose={() => setPaid(null)} onDone={refresh} initial={{ payout_mode: 'bank_transfer', paid_at: today() }}
        intro={<p className="muted">Record the bank transfer of {inr(paid.amount, true)} to {paid.partner_name}. The partner is notified.</p>}
        fields={[{ name: 'payout_reference', label: 'Transfer reference (UTR)', required: true }, { name: 'payout_mode', label: 'Mode', type: 'select', required: true, options: opts(['bank_transfer', 'upi', 'cheque']) },
          { name: 'paid_at', label: 'Paid on', type: 'date', required: true }]}
        onSubmit={(v) => post(`/api/commission-payouts/${paid.id}/mark-paid`, v)} />}
      {cancel && <FormModal title={`Cancel ${cancel.number}`} submitLabel="Cancel payout" onClose={() => setCancel(null)} onDone={refresh}
        fields={[{ name: 'reason', label: 'Reason', type: 'textarea', required: true }]} onSubmit={(v) => post(`/api/commission-payouts/${cancel.id}/cancel`, v)} />}
      {view && <PayoutModal id={view} onClose={() => setView(null)} />}
    </>
  );
}

function PayoutModal({ id, onClose }: { id: string; onClose: () => void }) {
  const { data: p, error } = useApi(`/api/commission-payouts/${id}`);
  return (
    <Modal title={p ? `Payout ${p.number}` : 'Payout'} onClose={onClose}>
      <ErrorBox error={error} />
      {!p ? <Loading /> : <>
        <KV items={[['Partner', p.partner_name], ['Amount', inr(p.amount, true)], ['Status', <Pill key="s" value={p.status} />], ['Bank account', p.bank_last4 ? `•••• ${p.bank_last4}` : '—'],
          ['Reference', p.payout_reference ?? '—'], ['Paid on', p.paid_at ? date(p.paid_at) : '—'], ['Notes', p.notes ?? '—']]} />
        <table className="t" style={{ marginTop: 12 }}><thead><tr><th>Entry</th><th>Project</th><th className="num">Amount</th></tr></thead>
          <tbody>{p.items.map((i: any) => <tr key={i.entry_id}><td>{i.number}</td><td>{i.project_number}</td><td className="num">{inr(i.amount, true)}</td></tr>)}</tbody></table>
      </>}
    </Modal>
  );
}

function RulesList() {
  const { can } = useAuth();
  const [create, setCreate] = useState(false);
  const [bump, setBump] = useState(0);
  const partners = useApi(create ? '/api/partners?pageSize=100&stage=active' : null);
  const manage = can('commissions.rules');
  return (
    <>
      <div className="alert info" style={{ marginBottom: 12 }}><Icon name="info" /><div>Rates come from partner agreements and are recorded here — nothing is hard-coded. Once a rule has been used its terms are frozen; end it and create a new one to change terms.</div></div>
      <ListView key={bump} endpoint="/api/commission-rules" module="commission_rules" defaultSort="created_at"
        filters={[{ key: 'status', label: 'Status', options: opts(['active', 'inactive']) }]}
        toolbar={manage && <button className="btn sm primary" onClick={() => setCreate(true)}><Icon name="plus" />New rule</button>}
        columns={[
          { key: 'name', label: 'Rule', render: (r) => <><b>{r.name}</b><div className="muted small">{r.agreement_reference ?? 'No agreement reference'}</div></> },
          { key: 'scope', label: 'Applies to', render: (r) => <span className="small">{r.partner_name ?? 'Any partner'} · {r.project_number ?? 'any project'}{r.product_category ? ` · ${label(r.product_category)}` : ''}</span> },
          { key: 'basis', label: 'Terms', render: (r) => <span className="small">{r.basis === 'percentage' ? `${Number(r.rate)}% of ${label(r.amount_basis).toLowerCase()} verified collection` : `${inr(r.fixed_amount)} per payment`}{r.milestone_keys?.length ? ` · only ${r.milestone_keys.map(label).join(', ')}` : ''}</span> },
          { key: 'effective_from', label: 'Effective', sort: 'effective_from', render: (r) => <span className="small">{date(r.effective_from)} → {r.effective_to ? date(r.effective_to) : 'open'}</span> },
          { key: 'usage_count', label: 'Used', align: 'right' },
          { key: 'status', label: 'Status', render: (r) => <Pill value={r.status} /> },
          ...(manage ? [{ key: 'actions', label: '', render: (r: any) => <ActionButton className="btn sm" confirm={r.status === 'active' ? 'Deactivate this rule? New payments will no longer accrue under it.' : undefined}
            action={() => patch(`/api/commission-rules/${r.id}`, { status: r.status === 'active' ? 'inactive' : 'active' })} done={() => setBump((b) => b + 1)}>{r.status === 'active' ? 'Deactivate' : 'Reactivate'}</ActionButton> }] : []),
        ]} />
      {create && <FormModal title="New commission rule" wide onClose={() => setCreate(false)} onDone={() => setBump((b) => b + 1)}
        initial={{ basis: 'percentage', amount_basis: 'gross', direction: 'payable_to_partner', effective_from: today() }}
        fields={[
          { name: 'name', label: 'Rule name', required: true, full: true },
          { name: 'partner_id', label: 'Partner (blank = any)', type: 'select', options: (partners.data?.rows ?? []).map((p: any) => ({ value: p.id, label: p.legal_name })) },
          { name: 'product_category', label: 'Lift category (blank = any)', type: 'select', options: opts(['passenger', 'hospital', 'goods', 'home', 'car', 'dumbwaiter', 'escalator']) },
          { name: 'basis', label: 'Basis', type: 'select', required: true, options: opts(['percentage', 'fixed']) },
          { name: 'rate', label: 'Rate % (percentage basis)', type: 'number', step: '0.01' },
          { name: 'fixed_amount', label: 'Fixed ₹ per payment (fixed basis)', type: 'number' },
          { name: 'amount_basis', label: 'Calculated on', type: 'select', required: true, options: opts(['gross', 'net_of_tax']) },
          { name: 'direction', label: 'Direction', type: 'select', required: true, options: opts(['payable_to_partner', 'receivable_from_partner']) },
          { name: 'effective_from', label: 'Effective from', type: 'date', required: true },
          { name: 'effective_to', label: 'Effective to', type: 'date' },
          { name: 'agreement_reference', label: 'Agreement reference', full: true, help: 'Clause or document number of the signed partner agreement.' },
        ]}
        onSubmit={(v) => post('/api/commission-rules', v)} />}
    </>
  );
}

function SummaryView() {
  const { data, error, reload } = useApi('/api/commissions/summary');
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!data) return <Loading />;
  const tot = (k: string) => data.by_partner.reduce((n: number, p: any) => n + Number(p[k]), 0);
  const parts = data.by_status.filter((s: any) => STATUS_COLOR[s.status]).map((s: any) => ({ label: label(s.status), value: Number(s.amount), color: STATUS_COLOR[s.status] }));
  return (
    <>
      <div className="grid g3 kpis" style={{ marginBottom: 16 }}>
        <Kpi label="Earned (net)" value={inrShort(tot('earned'))} sub="All partners, all time" />
        <Kpi label="Approved, unpaid" value={inrShort(tot('payable'))} sub="Ready for a payout" to="/commissions?tab=payouts" />
        <Kpi label="Paid out" value={inrShort(tot('paid'))} />
      </div>
      <div className="grid g2">
        <Card title="Earned by partner"><BarList data={data.by_partner.map((p: any) => ({ label: p.legal_name, value: Number(p.earned), sub: `paid ${inr(p.paid)} · payable ${inr(p.payable)}`, key: p.id }))} format={inrShort} /></Card>
        <Card title="Ledger by status">{parts.length ? <SegmentBar parts={parts} format={inrShort} /> : <div className="muted small">No entries yet.</div>}
          <table className="t" style={{ marginTop: 12 }}><tbody>{data.by_status.map((s: any) => <tr key={s.status}><td><Pill value={s.status} /></td><td className="num">{s.n}</td><td className="num">{inr(s.amount)}</td></tr>)}</tbody></table>
        </Card>
      </div>
    </>
  );
}
