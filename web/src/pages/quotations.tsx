import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useApi } from '../lib/hooks';
import { useAuth } from '../lib/auth';
import { download, get, post, put, qs } from '../lib/api';
import { date, dateTime, inr, label } from '../lib/format';
import { ActionButton, Card, Empty, ErrorBox, FormModal, KV, ListView, Loading, PageHeader, Pill, Timeline, errorText, opts, useToast } from '../components/ui';
import { ActivityPanel, AuditPanel, DocumentsPanel, FavoriteButton, useRecordVisit } from '../components/record';
import { Icon } from '../components/icons';

const STATUSES = ['draft', 'pending_approval', 'approved', 'issued', 'accepted', 'rejected', 'expired', 'cancelled', 'converted'] as const;
const LINE_CATEGORIES = ['equipment', 'manufacturing', 'installation', 'transportation', 'civil', 'electrical', 'other'] as const;

export function QuotationsPage() {
  return (
    <>
      <PageHeader title="Quotations" sub="Versioned commercial offers. Discounts above your limit go for approval before a quotation can be issued." />
      <ListView endpoint="/api/quotations" module="quotations" rowLink={(r) => `/quotations/${r.id}`}
        filters={[{ key: 'status', label: 'Status', options: opts(STATUSES) }]}
        columns={[
          { key: 'number', label: 'Quotation', sort: 'number', render: (r) => <><b>{r.number}</b> <span className="muted">v{r.version_no}</span><div className="muted small">{r.title}</div></> },
          { key: 'customer_name', label: 'Customer' },
          { key: 'status', label: 'Status', render: (r) => <><Pill value={r.expired && r.status === 'issued' ? 'expired' : r.status} />{r.version_status && r.version_status !== r.status && <span className="muted small"> (v{r.version_no} {label(r.version_status)})</span>}</> },
          { key: 'total', label: 'Total', align: 'right', render: (r) => inr(r.total) },
          { key: 'discount_pct', label: 'Discount', align: 'right', render: (r) => (Number(r.discount_pct) ? `${Number(r.discount_pct).toFixed(1)}%` : '—') },
          { key: 'valid_until', label: 'Valid until', render: (r) => date(r.valid_until) },
          { key: 'owner_name', label: 'Owner' },
          { key: 'created_at', label: 'Created', sort: 'created_at', render: (r) => date(r.created_at) },
        ]} />
    </>
  );
}

interface Line { category: string; description: string; quantity: number | string; unit_price: number | string }
interface Sched { key: string; name: string; percentage: number | string; trigger_type?: string; trigger_ref?: string | null }

/** Create a quotation (from ?opportunity_id=) or edit the current draft version (/quotations/:id/edit). */
export function QuotationEditorPage() {
  const { id } = useParams();
  const [sp] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const meta = useApi('/api/quotation-meta');
  const existing = useApi(id ? `/api/quotations/${id}` : null);
  const oppId = sp.get('opportunity_id') ?? existing.data?.opportunity_id;
  const opp = useApi(oppId ? `/api/opportunities/${oppId}` : null);
  const [form, setForm] = useState<any>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  // Initialise form state once meta (and the existing draft, if editing) has loaded.
  if (!form && meta.data && (!id || existing.data) && (!oppId || opp.data)) {
    const v = existing.data?.versions?.find((x: any) => x.id === existing.data.current_version_id);
    const o = opp.data;
    setForm(v ? {
      title: existing.data.title, product_id: existing.data.product_id ?? '', specs: v.specs ?? {}, lift_count: v.lift_count,
      lines: v.items.map((i: any) => ({ category: i.category, description: i.description, quantity: i.quantity, unit_price: i.unit_price })),
      use_product_pricing: false, discount_type: v.discount_type, discount_value: v.discount_value,
      payment_schedule: v.payment_schedule.map((s: any) => ({ key: s.key, name: s.name, percentage: s.percentage, trigger_type: s.trigger_type, trigger_ref: s.trigger_ref })),
      delivery_weeks: v.delivery_weeks ?? '', installation_weeks: v.installation_weeks ?? '', warranty_months: v.warranty_months ?? '',
      exclusions: v.exclusions ?? '', terms: v.terms ?? '', special_conditions: v.special_conditions ?? '', change_note: v.change_note ?? '',
    } : {
      title: o?.name ?? '', product_id: meta.data.products.find((p: any) => p.category === o?.product_category)?.id ?? '',
      specs: { lift_category: o?.product_category ?? '', floors: o?.lift_spec?.floors ?? '', stops: o?.lift_spec?.floors ?? '' }, lift_count: 1,
      lines: [], use_product_pricing: true, discount_type: 'none', discount_value: 0,
      payment_schedule: meta.data.payment_template.map((t: any) => ({ ...t })),
      delivery_weeks: '', installation_weeks: '', warranty_months: 12,
      exclusions: '', terms: meta.data.terms.find((t: any) => t.is_default)?.body ?? '', special_conditions: '', change_note: '',
    });
  }
  const scheduleTotal = useMemo(() => (form?.payment_schedule ?? []).reduce((n: number, s: Sched) => n + Number(s.percentage || 0), 0), [form]);
  if (meta.error || existing.error || opp.error) return <ErrorBox error={meta.error ?? existing.error ?? opp.error} />;
  if (!form) return <Loading rows={8} />;
  if (!oppId) return <><PageHeader title="New quotation" /><Card><Empty title="Start a quotation from an opportunity">Open an opportunity and choose “New quotation”, so the quote is linked to the right customer and deal.</Empty></Card></>;

  const set = (k: string, v: any) => setForm((f: any) => ({ ...f, [k]: v }));
  const setSpec = (k: string, v: any) => setForm((f: any) => ({ ...f, specs: { ...f.specs, [k]: v } }));
  const setLine = (i: number, k: string, v: any) => setForm((f: any) => ({ ...f, lines: f.lines.map((l: Line, j: number) => (j === i ? { ...l, [k]: v } : l)) }));
  const setSched = (i: number, k: string, v: any) => setForm((f: any) => ({ ...f, payment_schedule: f.payment_schedule.map((s: Sched, j: number) => (j === i ? { ...s, [k]: v } : s)) }));
  const product = meta.data.products.find((p: any) => p.id === form.product_id);
  const subtotalPreview = form.lines.reduce((n: number, l: Line) => n + Number(l.quantity || 0) * Number(l.unit_price || 0), 0);

  const save = async () => {
    setBusy(true); setError(null);
    try {
      const num = (v: any) => (v === '' || v === null || v === undefined ? null : Number(v));
      const specs = Object.fromEntries(Object.entries(form.specs).filter(([, v]) => v !== '' && v !== null));
      const body = {
        title: form.title, specs, lift_count: Number(form.lift_count) || 1,
        lines: form.lines.filter((l: Line) => l.description).map((l: Line) => ({ ...l, quantity: Number(l.quantity), unit_price: Number(l.unit_price) })),
        use_product_pricing: !!form.use_product_pricing && !!form.product_id,
        discount_type: form.discount_type, discount_value: Number(form.discount_value) || 0,
        payment_schedule: form.payment_schedule.map((s: Sched) => ({ ...s, percentage: Number(s.percentage) })),
        delivery_weeks: num(form.delivery_weeks), installation_weeks: num(form.installation_weeks), warranty_months: num(form.warranty_months),
        exclusions: form.exclusions || null, terms: form.terms || null, special_conditions: form.special_conditions || null, change_note: form.change_note || null,
      };
      const r = id ? await put(`/api/quotations/${id}/draft`, body) : await post('/api/quotations', { ...body, opportunity_id: oppId, product_id: form.product_id || null });
      toast('Quotation draft saved', 'good');
      navigate(`/quotations/${id ?? r.id}`);
    } catch (e) { setError(e); window.scrollTo({ top: 0, behavior: 'smooth' }); }
    finally { setBusy(false); }
  };

  return (
    <>
      <PageHeader title={id ? `Edit ${existing.data.number}` : 'New quotation'} crumbs={[{ to: '/quotations', label: 'Quotations' }, ...(opp.data ? [{ to: `/opportunities/${oppId}`, label: opp.data.number }] : [])]}
        sub={opp.data ? `${opp.data.customer_name} · ${opp.data.name}` : undefined}
        actions={<><button className="btn" onClick={() => navigate(-1)}>Cancel</button><button className="btn primary" disabled={busy} onClick={save}>{busy && <span className="spinner" />}Save draft</button></>} />
      <ErrorBox error={error} />
      <div className="stack" style={{ gap: 16 }}>
        <Card title="Product & specification">
          <div className="form-grid">
            <label className="field full"><span>Title <em>*</em></span><input className="input" value={form.title} onChange={(e) => set('title', e.target.value)} /></label>
            <label className="field"><span>Product</span>
              <select className="input" value={form.product_id} disabled={!!id} onChange={(e) => set('product_id', e.target.value)}>
                <option value="">Custom (no catalogue product)</option>
                {meta.data.products.filter((p: any) => p.active).map((p: any) => <option key={p.id} value={p.id}>{p.name} ({p.code})</option>)}
              </select>
              {product && <small>Base {inr(product.base_price)} for {product.included_stops} stops · {inr(product.price_per_extra_stop)} per extra stop · installation {inr(product.standard_installation_cost)}</small>}
            </label>
            <label className="field"><span>Number of lifts</span><input className="input" type="number" min={1} max={50} value={form.lift_count} onChange={(e) => set('lift_count', e.target.value)} /></label>
            {meta.data.spec_fields.filter((f: any) => f.active).map((f: any) => (
              <label key={f.key} className="field"><span>{f.label}{f.unit ? ` (${f.unit})` : ''}{f.required && <em> *</em>}</span>
                {f.field_type === 'select' ? (
                  <select className="input" value={form.specs[f.key] ?? ''} onChange={(e) => setSpec(f.key, e.target.value)}>
                    <option value="">—</option>{(f.options ?? []).map((o: string) => <option key={o} value={o}>{label(o)}</option>)}
                  </select>
                ) : <input className="input" type={f.field_type === 'number' ? 'number' : 'text'} value={form.specs[f.key] ?? ''} onChange={(e) => setSpec(f.key, f.field_type === 'number' && e.target.value !== '' ? Number(e.target.value) : e.target.value)} />}
              </label>
            ))}
          </div>
        </Card>

        <Card title="Price lines" actions={<button className="btn sm" onClick={() => set('lines', [...form.lines, { category: 'other', description: '', quantity: 1, unit_price: 0 }])}><Icon name="plus" />Add line</button>}>
          {form.product_id && (
            <label className="check" style={{ marginBottom: 10 }}><input type="checkbox" checked={!!form.use_product_pricing} onChange={(e) => set('use_product_pricing', e.target.checked)} />
              Price equipment and installation from the product catalogue (replaces those lines; other lines stay)</label>
          )}
          {!form.lines.length ? <div className="muted small">{form.use_product_pricing && form.product_id ? 'Equipment and installation lines will be generated from the catalogue on save.' : 'Add at least one line.'}</div> : (
            <div className="table-wrap"><table className="t">
              <thead><tr><th>Category</th><th>Description</th><th className="num">Qty</th><th className="num">Unit price (₹)</th><th className="num">Amount</th><th /></tr></thead>
              <tbody>{form.lines.map((l: Line, i: number) => (
                <tr key={i}>
                  <td><select className="input" value={l.category} onChange={(e) => setLine(i, 'category', e.target.value)}>{LINE_CATEGORIES.map((c) => <option key={c} value={c}>{label(c)}</option>)}</select></td>
                  <td><input className="input" value={l.description} onChange={(e) => setLine(i, 'description', e.target.value)} aria-label="Description" /></td>
                  <td><input className="input num" type="number" min={0} step="any" style={{ width: 80 }} value={l.quantity} onChange={(e) => setLine(i, 'quantity', e.target.value)} aria-label="Quantity" /></td>
                  <td><input className="input num" type="number" min={0} step="any" style={{ width: 130 }} value={l.unit_price} onChange={(e) => setLine(i, 'unit_price', e.target.value)} aria-label="Unit price" /></td>
                  <td className="num">{inr(Number(l.quantity || 0) * Number(l.unit_price || 0))}</td>
                  <td><button className="btn ghost icon" aria-label="Remove line" onClick={() => set('lines', form.lines.filter((_: Line, j: number) => j !== i))}><Icon name="x" /></button></td>
                </tr>))}</tbody>
              <tfoot><tr><td colSpan={4} className="num muted">Lines shown (before discount and tax; catalogue lines are added on save)</td><td className="num"><b>{inr(subtotalPreview)}</b></td><td /></tr></tfoot>
            </table></div>
          )}
        </Card>

        <div className="grid g2">
          <Card title="Discount & timelines">
            <div className="form-grid">
              <label className="field"><span>Discount type</span><select className="input" value={form.discount_type} onChange={(e) => set('discount_type', e.target.value)}>{['none', 'percent', 'amount'].map((d) => <option key={d} value={d}>{label(d)}</option>)}</select></label>
              <label className="field"><span>Discount {form.discount_type === 'percent' ? '(%)' : '(₹)'}</span><input className="input" type="number" min={0} disabled={form.discount_type === 'none'} value={form.discount_value} onChange={(e) => set('discount_value', e.target.value)} />
                <small>Your approval-free limit is {meta.data.manager_discount_limit_pct}% for managers; above that, approval is routed automatically.</small></label>
              <label className="field"><span>Delivery (weeks)</span><input className="input" type="number" min={0} value={form.delivery_weeks} onChange={(e) => set('delivery_weeks', e.target.value)} /></label>
              <label className="field"><span>Installation (weeks)</span><input className="input" type="number" min={0} value={form.installation_weeks} onChange={(e) => set('installation_weeks', e.target.value)} /></label>
              <label className="field"><span>Warranty (months)</span><input className="input" type="number" min={0} value={form.warranty_months} onChange={(e) => set('warranty_months', e.target.value)} /></label>
              {id && <label className="field"><span>Change note</span><input className="input" value={form.change_note} onChange={(e) => set('change_note', e.target.value)} /></label>}
            </div>
          </Card>
          <Card title="Payment schedule" actions={<span className={`pill ${Math.abs(scheduleTotal - 100) < 0.01 ? 'good' : 'bad'}`}>{scheduleTotal}% of 100%</span>}>
            <div className="table-wrap"><table className="t"><thead><tr><th>Milestone</th><th className="num">%</th><th>Trigger</th></tr></thead>
              <tbody>{form.payment_schedule.map((s: Sched, i: number) => (
                <tr key={s.key}><td><input className="input" value={s.name} onChange={(e) => setSched(i, 'name', e.target.value)} aria-label="Milestone name" /></td>
                  <td><input className="input num" type="number" min={0} max={100} step="any" style={{ width: 80 }} value={s.percentage} onChange={(e) => setSched(i, 'percentage', e.target.value)} aria-label="Percentage" /></td>
                  <td className="small">{label(s.trigger_type)}{s.trigger_ref ? ` · ${label(s.trigger_ref)}` : ''}</td></tr>))}</tbody></table></div>
            <div className="muted small" style={{ marginTop: 6 }}>Percentages must add up to 100%. The default comes from Business rules → Finance.</div>
          </Card>
        </div>

        <Card title="Terms">
          <div className="form-grid">
            <label className="field full"><span>Exclusions</span><textarea className="input" rows={3} value={form.exclusions} onChange={(e) => set('exclusions', e.target.value)} /></label>
            <label className="field full"><span>Terms & conditions</span><textarea className="input" rows={6} value={form.terms} onChange={(e) => set('terms', e.target.value)} /></label>
            <label className="field full"><span>Special conditions</span><textarea className="input" rows={2} value={form.special_conditions} onChange={(e) => set('special_conditions', e.target.value)} /></label>
          </div>
        </Card>
        <div className="row"><span className="spacer" /><button className="btn" onClick={() => navigate(-1)}>Cancel</button><button className="btn primary" disabled={busy} onClick={save}>{busy && <span className="spinner" />}Save draft</button></div>
      </div>
    </>
  );
}

export function QuotationDetailPage() {
  const { id } = useParams();
  const { can } = useAuth();
  const { data: q, error, reload } = useApi(`/api/quotations/${id}`);
  const [verId, setVerId] = useState<string | null>(null);
  const [modal, setModal] = useState<string | null>(null);
  const [compare, setCompare] = useState<any>(null);
  const navigate = useNavigate();
  const toast = useToast();
  useRecordVisit('quotation', id);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!q) return <Loading rows={8} />;
  const v = q.versions.find((x: any) => x.id === (verId ?? q.current_version_id)) ?? q.versions[0];
  const isCurrent = v.id === q.current_version_id;
  const status = q.expired && q.status === 'issued' ? 'expired' : q.status;
  const final = ['accepted', 'converted', 'cancelled'].includes(q.status);
  const pendingApproval = q.approvals.find((a: any) => ['submitted', 'under_review'].includes(a.status));
  return (
    <>
      <PageHeader title={q.title} crumbs={[{ to: '/quotations', label: 'Quotations' }, { to: `/opportunities/${q.opportunity_id}`, label: q.opportunity_number }]}
        sub={<>{q.number} · v{v.version_no} · <Pill value={status} /> · <Link to={`/customers/${q.customer_id}`}>{q.customer_name}</Link> · owner {q.owner_name}</>}
        actions={<>
          <FavoriteButton type="quotation" id={q.id} />
          {['issued', 'accepted', 'rejected', 'expired', 'converted'].includes(q.status) && <button className="btn" onClick={() => download(`/api/quotations/${q.id}/pdf`, `${q.number}.pdf`).catch((e) => toast(errorText(e), 'bad'))}><Icon name="download" />PDF</button>}
          {can('quotations.create') && q.status === 'draft' && <Link className="btn" to={`/quotations/${q.id}/edit`}>Edit draft</Link>}
          {can('quotations.create') && !final && q.status !== 'pending_approval' && q.status !== 'draft' && <button className="btn" onClick={() => setModal('revise')}>Revise</button>}
          {can('quotations.create') && !final && <button className="btn danger" onClick={() => setModal('cancel')}>Cancel</button>}
          {can('quotations.submit') && q.status === 'draft' && <button className="btn primary" onClick={() => setModal('submit')}>Submit</button>}
          {can('quotations.issue') && q.status === 'approved' && <ActionButton className="btn primary" confirm="Issue this quotation to the customer? The version is locked and a PDF is generated." action={() => post(`/api/quotations/${q.id}/issue`)} done={() => { toast('Quotation issued', 'good'); void reload(); }}>Issue to customer</ActionButton>}
          {can('quotations.record_decision') && q.status === 'issued' && !q.expired && <button className="btn primary" onClick={() => setModal('decision')}>Record decision</button>}
          {q.project && <Link className="btn primary" to={`/projects/${q.project.id}`}>Open project</Link>}
        </>} />
      {pendingApproval && <div className="alert warn" style={{ marginBottom: 16 }}><Icon name="clock" /><div>Waiting for approval <b>{pendingApproval.number}</b> ({label(pendingApproval.required_permission.split('.')[1])}) — requested by {pendingApproval.requested_by_name}. {can('approvals.view') && <Link to={`/approvals/${pendingApproval.id}`}>Open approval</Link>}</div></div>}
      {q.status === 'rejected' && q.rejection_reason && <div className="alert bad" style={{ marginBottom: 16 }}><Icon name="alert" /><div>Customer rejected: {q.rejection_reason}</div></div>}
      {q.status === 'accepted' && <div className="alert good" style={{ marginBottom: 16 }}><Icon name="checkCircle" /><div>Accepted by <b>{q.accepted_by_name}</b> on {dateTime(q.accepted_at)}{q.acceptance_meta?.channel ? ` via ${label(q.acceptance_meta.channel)}` : ''}.</div></div>}
      {q.versions.length > 1 && (
        <div className="row wrap" style={{ marginBottom: 12 }}>
          <span className="muted small">Version:</span>
          {q.versions.map((x: any) => <button key={x.id} className={`btn sm ${x.id === v.id ? 'primary' : ''}`} onClick={() => setVerId(x.id)}>v{x.version_no} · {label(x.status)}</button>)}
          {q.versions.length > 1 && <button className="btn sm ghost" onClick={async () => {
            const nos = q.versions.map((x: any) => x.version_no).sort((a: number, b: number) => a - b);
            try { const a = nos[nos.length - 2], b = nos[nos.length - 1]; setCompare({ ...(await get(`/api/quotations/${q.id}/compare${qs({ a, b })}`)), a, b }); } catch (e) { toast(errorText(e), 'bad'); }
          }}>Compare last two</button>}
        </div>
      )}
      {compare && (
        <Card title={`What changed: v${compare.a} → v${compare.b}`} flush actions={<button className="btn sm ghost" onClick={() => setCompare(null)}>Close</button>}>
          <div className="table-wrap"><table className="t"><thead><tr><th>Item</th><th className="num">v{compare.a}</th><th className="num">v{compare.b}</th></tr></thead><tbody>
            {[...compare.commercial.map((r: any) => ({ ...r, k: label(r.field), money: !['lift_count', 'delivery_weeks', 'installation_weeks', 'warranty_months', 'discount_pct'].includes(r.field) })),
              ...compare.specs.map((r: any) => ({ ...r, k: `Spec · ${label(r.field)}` })), ...compare.lines.map((r: any) => ({ ...r, k: `Line · ${r.line}`, money: true }))]
              .filter((r: any) => r.changed).map((r: any) => <tr key={r.k}><td>{r.k}</td><td className="num">{r.a === null ? '—' : r.money ? inr(r.a) : String(r.a)}</td><td className="num">{r.b === null ? '—' : r.money ? inr(r.b) : String(r.b)}</td></tr>)}
          </tbody></table></div>
        </Card>
      )}
      <div className="detail">
        <div className="stack">
          <Card title={`Commercials · v${v.version_no}${isCurrent ? '' : ' (previous version)'}`} flush>
            <div className="table-wrap"><table className="t">
              <thead><tr><th>Line</th><th>Category</th><th className="num">Qty</th><th className="num">Unit price</th><th className="num">Amount</th></tr></thead>
              <tbody>{v.items.map((i: any) => <tr key={i.id}><td>{i.description}</td><td>{label(i.category)}</td><td className="num">{Number(i.quantity)}</td><td className="num">{inr(i.unit_price)}</td><td className="num">{inr(i.amount)}</td></tr>)}</tbody>
              <tfoot>
                <tr><td colSpan={4} className="num">Subtotal</td><td className="num">{inr(v.subtotal)}</td></tr>
                {Number(v.discount_amount) > 0 && <tr><td colSpan={4} className="num">Discount ({v.discount_type === 'percent' ? `${Number(v.discount_value)}%` : 'fixed'} · effective {Number(v.discount_pct).toFixed(2)}%)</td><td className="num">− {inr(v.discount_amount)}</td></tr>}
                <tr><td colSpan={4} className="num">Taxable value</td><td className="num">{inr(v.taxable_amount)}</td></tr>
                {(v.pricing_snapshot?.tax_breakdown ?? []).map((t: any) => <tr key={t.rate}><td colSpan={4} className="num">GST {t.rate}% on {inr(t.taxable)}</td><td className="num">{inr(t.tax)}</td></tr>)}
                <tr><td colSpan={4} className="num"><b>Total</b></td><td className="num"><b>{inr(v.total, true)}</b></td></tr>
              </tfoot>
            </table></div>
          </Card>
          <Card title="Payment schedule" flush>
            <div className="table-wrap"><table className="t"><thead><tr><th>Milestone</th><th className="num">%</th><th className="num">Amount</th><th>Trigger</th></tr></thead>
              <tbody>{v.payment_schedule.map((s: any) => <tr key={s.key}><td>{s.name}</td><td className="num">{s.percentage}%</td><td className="num">{inr(s.amount)}</td><td>{label(s.trigger_type)}{s.trigger_ref ? ` · ${label(s.trigger_ref)}` : ''}</td></tr>)}</tbody></table></div>
          </Card>
          <Card title="Terms">
            <KV items={[['Delivery', v.delivery_weeks != null ? `${v.delivery_weeks} weeks` : null], ['Installation', v.installation_weeks != null ? `${v.installation_weeks} weeks` : null], ['Warranty', v.warranty_months != null ? `${v.warranty_months} months` : null], ['Change note', v.change_note]]} />
            {v.exclusions && <><h4 style={{ marginTop: 12 }}>Exclusions</h4><p style={{ whiteSpace: 'pre-wrap' }} className="small">{v.exclusions}</p></>}
            {v.terms && <details style={{ marginTop: 8 }}><summary>Terms & conditions</summary><p style={{ whiteSpace: 'pre-wrap' }} className="small">{v.terms}</p></details>}
            {v.special_conditions && <><h4 style={{ marginTop: 12 }}>Special conditions</h4><p style={{ whiteSpace: 'pre-wrap' }} className="small">{v.special_conditions}</p></>}
          </Card>
          <ActivityPanel entityType="quotation" entityId={q.id} />
        </div>
        <div className="stack">
          <Card title="Specification">
            <KV items={[['Product', q.product_name], ['Lifts', v.lift_count], ...q.spec_fields.filter((f: any) => v.specs?.[f.key] !== undefined && v.specs?.[f.key] !== '').map((f: any) => [f.label, `${label(String(v.specs[f.key]))}${f.unit ? ` ${f.unit}` : ''}`] as [string, string])]} />
          </Card>
          <Card title="Status">
            <KV items={[['Valid until', date(q.valid_until)], ['Issued', dateTime(q.issued_at)], ['Approval level', label(v.approval_required)], ['Prepared by', v.created_by_name], ['Site', [q.site_address, q.site_city, q.site_state].filter(Boolean).join(', ')]]} />
          </Card>
          <Card title="Approvals">
            {!q.approvals.length ? <Empty title="No approvals requested" /> : <Timeline items={q.approvals.map((a: any) => ({ id: a.id, title: <>{a.number} <Pill value={a.status} /></>, meta: `${a.requested_by_name} · ${dateTime(a.created_at)}${a.decided_by_name ? ` → ${a.decided_by_name} ${dateTime(a.decided_at)}` : ''}`, body: a.decision_comment }))} />}
          </Card>
          <DocumentsPanel entityType="quotation" entityId={q.id} defaultCategory="quotation" />
          <AuditPanel entityType="quotation" entityId={q.id} />
        </div>
      </div>
      {modal === 'submit' && <FormModal title="Submit quotation" submitLabel="Submit" onClose={() => setModal(null)} onDone={() => void reload()}
        intro={<p className="muted">If the discount or margin is outside your limits the quotation is routed for approval; otherwise it is approved automatically.</p>}
        fields={[{ name: 'reason', label: 'Justification for discount (if any)', type: 'textarea' }]} onSubmit={(b) => post(`/api/quotations/${q.id}/submit`, b)} />}
      {modal === 'revise' && <FormModal title="Create a revision" submitLabel="Create revision" onClose={() => setModal(null)} onDone={() => navigate(`/quotations/${q.id}/edit`)}
        fields={[{ name: 'change_note', label: 'What is changing?', type: 'textarea', required: true }]} onSubmit={(b) => post(`/api/quotations/${q.id}/revise`, b)} />}
      {modal === 'cancel' && <FormModal title="Cancel quotation" submitLabel="Cancel quotation" onClose={() => setModal(null)} onDone={() => void reload()}
        fields={[{ name: 'reason', label: 'Reason', type: 'textarea', required: true }]} onSubmit={(b) => post(`/api/quotations/${q.id}/cancel`, b)} />}
      {modal === 'decision' && <FormModal title="Record customer decision" onClose={() => setModal(null)} onDone={() => void reload()} initial={{ decision: 'accepted' }}
        intro={<p className="muted">Acceptance creates the project and its payment milestones from this version's schedule.</p>}
        fields={[{ name: 'decision', label: 'Decision', type: 'select', required: true, options: opts(['accepted', 'rejected']) },
          { name: 'accepted_by_name', label: 'Accepted by (name)', help: 'Required for acceptance' }, { name: 'reason', label: 'Rejection reason', type: 'textarea', help: 'Required for rejection' }]}
        onSubmit={(b) => post(`/api/quotations/${q.id}/decision`, b)} />}
    </>
  );
}
