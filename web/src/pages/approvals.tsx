import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { post } from '../lib/api';
import { dateTime, inr, label } from '../lib/format';
import { ActionButton, Card, ErrorBox, FormModal, KV, ListView, Loading, PageHeader, Pill, Timeline, opts } from '../components/ui';
import { Icon } from '../components/icons';

const TYPES = ['quotation_approval', 'project_scope_change', 'partner_onboarding', 'partner_assignment', 'partner_tier_change', 'commission_approval',
  'commission_payout', 'payment_adjustment', 'refund', 'amc_discount', 'inspection_exception'] as const;
const STATUSES = ['submitted', 'under_review', 'approved', 'rejected', 'cancelled'] as const;

/** Where the record behind an approval lives in the app. */
export function approvalTarget(a: any): string | null {
  const c = a.requested_change ?? {};
  switch (a.entity_type) {
    case 'quotation_version': return c.quotation_id ? `/quotations/${c.quotation_id}` : null;
    case 'project': return `/projects/${a.entity_id}`;
    case 'partner': return `/partners/${a.entity_id}`;
    case 'partner_assignment': return c.project_id ? `/projects/${c.project_id}` : null;
    case 'commission_entry': return `/commissions?entry=${a.entity_id}`;
    case 'commission_payout': return `/commissions?tab=payouts`;
    case 'refund': return c.payment_id ? `/payments/${c.payment_id}` : '/payments';
    case 'credit_note': return '/invoices';
    case 'amc_contract': return `/amc/${a.entity_id}`;
    case 'inspection': return c.project_id ? `/projects/${c.project_id}` : null;
    default: return null;
  }
}

export function ApprovalsPage() {
  const { can } = useAuth();
  return (
    <>
      <PageHeader title="Approvals" sub="Maker-checker: nobody can approve a request they raised. Every decision is recorded with a comment." />
      <ListView endpoint="/api/approvals" module="approvals" rowLink={(r) => `/approvals/${r.id}`} defaultSort="created_at"
        filters={[
          { key: 'status', label: 'Status', options: opts(STATUSES) },
          { key: 'type', label: 'Type', options: opts(TYPES) },
          { key: 'box', label: 'Box', options: [{ value: 'mine', label: 'Raised by me' }, ...(can('audit.view') ? [{ value: 'all', label: 'Everything (audit)' }] : [])] },
        ]}
        columns={[
          { key: 'number', label: 'Request', sort: 'number', render: (r) => <><b>{r.title}</b><div className="muted small">{r.number} · {label(r.type)}</div></> },
          { key: 'status', label: 'Status', sort: 'status', render: (r) => <>{<Pill value={r.status} />}{r.can_decide && <span className="pill warn" style={{ marginLeft: 6 }}>Your decision</span>}</> },
          { key: 'requested_by_name', label: 'Requested by' },
          { key: 'required_permission', label: 'Needs', render: (r) => label(r.required_permission.split('.')[1]) },
          { key: 'decided_by_name', label: 'Decided by', render: (r) => r.decided_by_name ?? '—' },
          { key: 'created_at', label: 'Raised', sort: 'created_at', render: (r) => dateTime(r.created_at) },
        ]} />
    </>
  );
}

const MONEY_KEYS = /(amount|value|total|price|_inr)$/;

export function ApprovalDetailPage() {
  const { id } = useParams();
  const { data: a, error, reload } = useApi(`/api/approvals/${id}`);
  const { me } = useAuth();
  const [modal, setModal] = useState<'approved' | 'rejected' | 'cancel' | null>(null);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!a) return <Loading rows={6} />;
  const target = approvalTarget(a);
  const open = ['submitted', 'under_review'].includes(a.status);
  const fmt = (k: string, v: any) => (v === null || v === undefined ? '—' : typeof v === 'number' && MONEY_KEYS.test(k) ? inr(v) : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : typeof v === 'object' ? JSON.stringify(v) : String(v));
  return (
    <>
      <PageHeader title={a.title} crumbs={[{ to: '/approvals', label: 'Approvals' }]} sub={<>{a.number} · {label(a.type)} · <Pill value={a.status} /></>}
        actions={<>
          {target && <Link className="btn" to={target}>Open record</Link>}
          {open && a.requested_by === me?.user.id && <button className="btn danger" onClick={() => setModal('cancel')}>Withdraw</button>}
          {a.can_decide && a.status === 'submitted' && <ActionButton action={() => post(`/api/approvals/${a.id}/review`, {})} done={() => void reload()}>Start review</ActionButton>}
          {a.can_decide && <button className="btn danger" onClick={() => setModal('rejected')}>Reject</button>}
          {a.can_decide && <button className="btn primary" onClick={() => setModal('approved')}><Icon name="check" />Approve</button>}
        </>} />
      {open && !a.can_decide && a.requested_by !== me?.user.id && <div className="alert info" style={{ marginBottom: 16 }}><Icon name="info" /><div>This request needs the <b>{a.required_permission}</b> permission, which your role does not have.</div></div>}
      {open && a.requested_by === me?.user.id && <div className="alert info" style={{ marginBottom: 16 }}><Icon name="info" /><div>You raised this request, so someone else must decide it.</div></div>}
      <div className="detail">
        <div className="stack">
          <Card title="Requested change"><KV items={Object.entries(a.requested_change ?? {}).filter(([k]) => !k.endsWith('_id')).map(([k, v]) => [label(k), fmt(k, v)])} /></Card>
          {a.threshold_info && <Card title="Why approval is needed"><KV items={Object.entries(a.threshold_info).map(([k, v]) => [label(k), fmt(k, v)])} /></Card>}
          {a.reason && <Card title="Justification"><p style={{ whiteSpace: 'pre-wrap' }}>{a.reason}</p></Card>}
        </div>
        <div className="stack">
          <Card title="Request">
            <KV items={[['Requested by', a.requested_by_name], ['Raised', dateTime(a.created_at)], ['Needs permission', a.required_permission],
              ['Decided by', a.decided_by_name], ['Decided', dateTime(a.decided_at)], ['Decision comment', a.decision_comment]]} />
          </Card>
          <Card title="History">
            <Timeline items={a.history.map((h: any) => ({ id: h.id, title: label(h.action), meta: `${h.actor_name ?? 'System'} · ${dateTime(h.created_at)}`, body: h.comment }))} />
          </Card>
        </div>
      </div>
      {(modal === 'approved' || modal === 'rejected') && (
        <FormModal title={modal === 'approved' ? 'Approve request' : 'Reject request'} submitLabel={modal === 'approved' ? 'Approve' : 'Reject'} onClose={() => setModal(null)} onDone={() => void reload()}
          fields={[{ name: 'comment', label: 'Comment', type: 'textarea', required: modal === 'rejected', help: modal === 'rejected' ? 'The requester sees this reason.' : undefined }]}
          onSubmit={(v) => post(`/api/approvals/${a.id}/decide`, { decision: modal, comment: v.comment })} />
      )}
      {modal === 'cancel' && <FormModal title="Withdraw request" submitLabel="Withdraw" onClose={() => setModal(null)} onDone={() => void reload()}
        fields={[{ name: 'reason', label: 'Reason', type: 'textarea', required: true }]} onSubmit={(v) => post(`/api/approvals/${a.id}/cancel`, v)} />}
    </>
  );
}
