import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError, get, post, qs } from '../lib/api';
import { label as fmtLabel } from '../lib/format';
import { useDebounced } from '../lib/hooks';
import { Icon } from './icons';

/* ------------------------------------------------------------------ Toasts */
type Toast = { id: number; text: string; tone?: 'good' | 'bad' | 'warn' };
const ToastCtx = createContext<(text: string, tone?: 'good' | 'bad' | 'warn') => void>(() => {});
export function ToastProvider({ children }: { children: ReactNode }) {
  const [list, setList] = useState<Toast[]>([]);
  const push = useCallback((text: string, tone?: 'good' | 'bad' | 'warn') => {
    const id = Date.now() + Math.random();
    setList((l) => [...l, { id, text, tone }]);
    setTimeout(() => setList((l) => l.filter((t) => t.id !== id)), tone === 'bad' ? 8000 : 4000);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {list.map((t) => <div key={t.id} className={`toast ${t.tone ?? ''}`}><Icon name={t.tone === 'bad' ? 'alert' : 'checkCircle'} size={18} /><span>{t.text}</span></div>)}
      </div>
    </ToastCtx.Provider>
  );
}
export const useToast = () => useContext(ToastCtx);

/** Human-readable error text including business-rule details returned by the API. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const d = e.details;
    const extra = Array.isArray(d) ? d.map((x: any) => (x.path ? `${x.path}: ${x.message}` : x.message ?? String(x))).join('; ')
      : d?.problems ? d.problems.join('; ') : d?.missing ? `Missing: ${d.missing.join(', ')}` : d?.reasons ? d.reasons.join('; ') : d?.allowed ? `Allowed: ${d.allowed.join(', ')}` : '';
    return extra ? `${e.message} — ${extra}` : e.message;
  }
  return (e as Error)?.message ?? 'Something went wrong';
}

/* ------------------------------------------------------------------ Status pills */
const TONES: Record<string, string> = {
  // positive
  approved: 'good', verified: 'good', accepted: 'good', converted: 'good', closed_won: 'good', active: 'good', paid: 'good', passed: 'good', completed: 'good',
  project_completed: 'good', compliant: 'good', signed: 'good', resolved: 'good', closed: 'good', succeeded: 'good', test_passed: 'good', done: 'good', test: 'info',
  // attention
  pending: 'warn', pending_approval: 'warn', submitted: 'warn', under_review: 'warn', under_verification: 'warn', proof_submitted: 'warn', due: 'warn', partially_paid: 'warn',
  accrued: 'info', issued: 'info', in_progress: 'info', scheduled: 'info', new: 'info', requested: 'info', planned: 'info', draft: 'plain', open: 'info',
  installation_in_progress: 'info', quality_inspection: 'warn', customer_confirmation: 'warn', documents_pending: 'warn', under_verification_p: 'warn',
  // negative
  rejected: 'bad', failed: 'bad', overdue: 'bad', expired: 'bad', cancelled: 'plain', disputed: 'serious', blocked: 'bad', rectification: 'serious', suspended: 'bad',
  non_compliant: 'bad', critical: 'bad', safety: 'bad', major: 'serious', high: 'serious', urgent: 'bad', medium: 'warn', minor: 'plain', low: 'plain', closed_lost: 'bad',
  lost: 'bad', dead: 'bad', test_failed: 'bad', not_configured: 'plain', reopened: 'serious', refunded: 'plain', reversed: 'plain', not_eligible: 'plain', skipped: 'plain',
};
export function Pill({ value, tone, children }: { value?: string | null; tone?: string; children?: ReactNode }) {
  if (!value && !children) return <span className="muted">—</span>;
  const t = tone ?? TONES[value ?? ''] ?? '';
  return <span className={`pill ${t}`}>{children ?? fmtLabel(value)}</span>;
}

/* ------------------------------------------------------------------ Layout bits */
export function PageHeader({ title, sub, crumbs, actions }: { title: ReactNode; sub?: ReactNode; crumbs?: { to: string; label: string }[]; actions?: ReactNode }) {
  useEffect(() => { if (typeof title === 'string') document.title = `${title} · AIEC`; }, [title]);
  return (
    <div className="page-h">
      <div className="titles">
        {crumbs && <div className="crumbs">{crumbs.map((c, i) => <span key={c.to}>{i > 0 && ' / '}<Link to={c.to}>{c.label}</Link></span>)}</div>}
        <h1>{title}</h1>
        {sub && <div className="sub">{sub}</div>}
      </div>
      {actions && <div className="row wrap">{actions}</div>}
    </div>
  );
}

export function Card({ title, actions, children, flush, className }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; flush?: boolean; className?: string }) {
  return (
    <section className={`card ${className ?? ''}`}>
      {(title || actions) && <div className="card-h">{typeof title === 'string' ? <h3>{title}</h3> : <div style={{ flex: 1 }}>{title}</div>}{actions}</div>}
      <div className={`card-b ${flush ? 'flush' : ''}`}>{children}</div>
    </section>
  );
}

export function KV({ items }: { items: [ReactNode, ReactNode][] }) {
  return <dl className="kv">{items.map(([k, v], i) => <div key={i}><dt>{k}</dt><dd>{v === null || v === undefined || v === '' ? <span className="muted">—</span> : v}</dd></div>)}</dl>;
}

export function Loading({ rows = 4 }: { rows?: number }) {
  return <div className="stack" aria-busy="true" aria-label="Loading">{Array.from({ length: rows }, (_, i) => <div key={i} className="skeleton" style={{ width: `${90 - i * 12}%` }} />)}</div>;
}

export function ErrorBox({ error, retry }: { error: unknown; retry?: () => void }) {
  if (!error) return null;
  const forbidden = error instanceof ApiError && error.status === 403;
  return (
    <div className={`alert ${forbidden ? 'warn' : 'bad'}`} role="alert">
      <Icon name="alert" />
      <div style={{ flex: 1 }}>{forbidden ? 'You do not have access to this. ' : ''}{errorText(error)}</div>
      {retry && <button className="btn sm" onClick={retry}>Retry</button>}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty"><b>{title}</b>{children}</div>;
}

/* ------------------------------------------------------------------ Modal */
export function Modal({ title, onClose, children, footer, wide }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-h"><h2>{title}</h2><button className="btn ghost icon" onClick={onClose} aria-label="Close"><Icon name="x" /></button></div>
        <div className="modal-b">{children}</div>
        {footer && <div className="modal-f">{footer}</div>}
      </div>
    </div>
  );
}

/**
 * Generic form modal: fields described declaratively, submitted to an API call.
 * Server validation and business-rule errors are shown inline — never swallowed.
 */
export interface FieldDef {
  name: string;
  label: string;
  type?: 'text' | 'number' | 'date' | 'datetime' | 'email' | 'tel' | 'textarea' | 'select' | 'checkbox' | 'password';
  options?: { value: string; label: string }[];
  required?: boolean;
  placeholder?: string;
  help?: string;
  full?: boolean;
  min?: number;
  max?: number;
  step?: string;
}
export function FormModal({ title, fields, initial, submitLabel = 'Save', onSubmit, onClose, onDone, intro, wide }: {
  title: string; fields: FieldDef[]; initial?: Record<string, any>; submitLabel?: string; intro?: ReactNode; wide?: boolean;
  onSubmit: (values: Record<string, any>) => Promise<any>; onClose: () => void; onDone?: (result: any) => void;
}) {
  const [values, setValues] = useState<Record<string, any>>(() => ({ ...Object.fromEntries(fields.map((f) => [f.name, f.type === 'checkbox' ? false : ''])), ...initial }));
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const clean: Record<string, any> = {};
      for (const f of fields) {
        const v = values[f.name];
        if (v === '' || v === undefined) { if (!f.required) continue; }
        clean[f.name] = f.type === 'number' && v !== '' ? Number(v) : f.type === 'datetime' && v ? new Date(v).toISOString() : v;
      }
      for (const [k, v] of Object.entries(values)) if (!(k in clean) && !fields.some((f) => f.name === k) && v !== '') clean[k] = v;
      const r = await onSubmit(clean);
      toast(`${title}: saved`, 'good');
      onDone?.(r);
      onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={title} onClose={onClose} wide={wide} footer={<><button className="btn" type="button" onClick={onClose}>Cancel</button><button className="btn primary" form="fm" disabled={busy}>{busy ? 'Saving…' : submitLabel}</button></>}>
      {intro}
      <ErrorBox error={error} />
      <form id="fm" className="form-grid" onSubmit={submit}>
        {fields.map((f) => <Input key={f.name} def={f} value={values[f.name]} onChange={(v) => setValues((s) => ({ ...s, [f.name]: v }))} />)}
      </form>
    </Modal>
  );
}

export function Input({ def: f, value, onChange }: { def: FieldDef; value: any; onChange: (v: any) => void }) {
  const id = `f_${f.name}`;
  const common = { id, name: f.name, required: f.required, placeholder: f.placeholder, className: 'input' };
  let control: ReactNode;
  if (f.type === 'textarea') control = <textarea {...common} value={value ?? ''} onChange={(e) => onChange(e.target.value)} />;
  else if (f.type === 'select') control = (
    <select {...common} value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
      <option value="">{f.required ? 'Select…' : '—'}</option>
      {f.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  );
  else if (f.type === 'checkbox') return <label className={`check ${f.full ? 'full' : ''}`}><input type="checkbox" checked={!!value} onChange={(e) => onChange(e.target.checked)} />{f.label}</label>;
  else control = <input {...common} type={f.type === 'datetime' ? 'datetime-local' : f.type ?? 'text'} value={value ?? ''} min={f.min} max={f.max} step={f.step ?? (f.type === 'number' ? 'any' : undefined)} onChange={(e) => onChange(e.target.value)} />;
  return (
    <label className={`field ${f.full || f.type === 'textarea' ? 'full' : ''}`} htmlFor={id}>
      <span>{f.label}{f.required && <em> *</em>}</span>
      {control}
      {f.help && <small>{f.help}</small>}
    </label>
  );
}

/** Button that runs an async action, shows progress and reports errors as a toast. */
export function ActionButton({ action, children, className = 'btn', confirm, done, disabled, title }: {
  action: () => Promise<any>; children: ReactNode; className?: string; confirm?: string; done?: string | ((r: any) => void); disabled?: boolean; title?: string;
}) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  return (
    <button className={className} disabled={busy || disabled} title={title} onClick={async () => {
      if (confirm && !window.confirm(confirm)) return;
      setBusy(true);
      try {
        const r = await action();
        if (typeof done === 'string') toast(done, 'good');
        else done?.(r);
      } catch (e) {
        toast(errorText(e), 'bad');
      } finally {
        setBusy(false);
      }
    }}>{busy ? <span className="spinner" /> : null}{children}</button>
  );
}

/* ------------------------------------------------------------------ Data table + list page */
export interface Column<T = any> {
  key: string;
  label: string;
  render?: (row: T) => ReactNode;
  sort?: string;
  align?: 'right';
  width?: string;
}

export function DataTable<T extends Record<string, any>>({ rows, columns, onRow, sort, dir, onSort, empty = 'No records found' }: {
  rows: T[]; columns: Column<T>[]; onRow?: (r: T) => void; sort?: string; dir?: string; onSort?: (key: string) => void; empty?: string;
}) {
  if (!rows.length) return <Empty title={empty} />;
  return (
    <div className="table-wrap">
      <table className="t">
        <thead>
          <tr>{columns.map((c) => (
            <th key={c.key} className={`${c.sort && onSort ? 'sortable' : ''} ${c.align === 'right' ? 'num' : ''}`} style={{ width: c.width }} onClick={() => c.sort && onSort?.(c.sort)}
              aria-sort={sort === c.sort ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}>
              {c.label}{sort && sort === c.sort ? (dir === 'asc' ? ' ▲' : ' ▼') : ''}
            </th>))}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.id ?? i} className={onRow ? 'click' : ''} onClick={() => onRow?.(r)} tabIndex={onRow ? 0 : undefined} onKeyDown={(e) => e.key === 'Enter' && onRow?.(r)}>
              {columns.map((c) => <td key={c.key} className={c.align === 'right' ? 'num' : ''}>{c.render ? c.render(r) : (r[c.key] ?? <span className="muted">—</span>)}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface FilterDef { key: string; label: string; options: { value: string; label: string }[] }

/**
 * Server-driven list: search, filters, sort and pagination are URL state (shareable, back-button safe).
 * Saved views store the current filter set per module.
 */
export function ListView({ endpoint, columns, filters = [], rowLink, module, extraParams, toolbar, defaultSort }: {
  endpoint: string; columns: Column[]; filters?: FilterDef[]; rowLink?: (r: any) => string; module: string; extraParams?: Record<string, string>;
  toolbar?: ReactNode; defaultSort?: string;
}) {
  const [sp, setSp] = useSearchParams();
  const navigate = useNavigate();
  const [q, setQ] = useState(sp.get('q') ?? '');
  const dq = useDebounced(q, 300);
  const [data, setData] = useState<{ rows: any[]; total: number; page: number; pageSize: number } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [views, setViews] = useState<any[]>([]);
  const toast = useToast();
  const page = Number(sp.get('page') ?? 1);
  const sort = sp.get('sort') ?? defaultSort ?? '';
  const dir = sp.get('dir') ?? 'desc';
  const params: Record<string, string> = { ...extraParams };
  for (const f of filters) { const v = sp.get(f.key); if (v) params[f.key] = v; }
  const key = JSON.stringify([endpoint, dq, page, sort, dir, params]);

  const setParam = (k: string, v: string | null) => {
    const next = new URLSearchParams(sp);
    if (v) next.set(k, v); else next.delete(k);
    if (k !== 'page') next.delete('page');
    setSp(next, { replace: true });
  };
  useEffect(() => { if ((sp.get('q') ?? '') !== dq) setParam('q', dq || null); }, [dq]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    let live = true;
    setError(null);
    get(`${endpoint}${qs({ ...params, q: dq, page, sort, dir, pageSize: 25 })}`).then((d) => live && setData(d)).catch((e) => live && setError(e));
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const loadViews = useCallback(() => get(`/api/saved-views?module=${module}`).then(setViews).catch(() => setViews([])), [module]);
  useEffect(() => { void loadViews(); }, [loadViews]);

  const applyView = (v: any) => {
    const next = new URLSearchParams();
    for (const [k, val] of Object.entries(v.config.filters ?? {})) if (val) next.set(k, String(val));
    if (v.config.q) next.set('q', v.config.q);
    if (v.config.sort) next.set('sort', v.config.sort);
    if (v.config.dir) next.set('dir', v.config.dir);
    setQ(v.config.q ?? '');
    setSp(next, { replace: true });
  };
  const saveView = async () => {
    const name = window.prompt('Name this view (current search and filters)');
    if (!name) return;
    const filtersNow: Record<string, string> = {};
    for (const f of filters) { const v = sp.get(f.key); if (v) filtersNow[f.key] = v; }
    try {
      await post('/api/saved-views', { module, name, config: { filters: filtersNow, q: dq || undefined, sort: sort || undefined, dir } });
      toast('View saved', 'good');
      void loadViews();
    } catch (e) { toast(errorText(e), 'bad'); }
  };
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  return (
    <section className="card">
      <div className="toolbar">
        <div className="search" style={{ maxWidth: 320 }}>
          <Icon name="search" />
          <input aria-label="Search this list" placeholder="Search…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        {filters.map((f) => (
          <select key={f.key} className="input" aria-label={f.label} value={sp.get(f.key) ?? ''} onChange={(e) => setParam(f.key, e.target.value || null)}>
            <option value="">{f.label}: all</option>
            {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        ))}
        {views.length > 0 && (
          <select className="input" aria-label="Saved views" value="" onChange={(e) => { const v = views.find((x) => x.id === e.target.value); if (v) applyView(v); }}>
            <option value="">Saved views…</option>
            {views.map((v) => <option key={v.id} value={v.id}>{v.name}{v.mine ? '' : ` (${v.owner_name})`}</option>)}
          </select>
        )}
        <button className="btn sm ghost" onClick={saveView} title="Save the current search and filters as a view">Save view</button>
        <div className="spacer" />
        {toolbar}
      </div>
      {error ? <div className="card-b"><ErrorBox error={error} /></div> : !data ? <div className="card-b"><Loading /></div> : (
        <DataTable rows={data.rows} columns={columns} sort={sort} dir={dir}
          onSort={(s) => { const next = new URLSearchParams(sp); next.set('sort', s); next.set('dir', sort === s && dir === 'desc' ? 'asc' : 'desc'); setSp(next, { replace: true }); }}
          onRow={rowLink ? (r) => navigate(rowLink(r)) : undefined} />
      )}
      {data && data.total > 0 && (
        <div className="pager">
          <span>{data.total} record{data.total === 1 ? '' : 's'} · page {page} of {pages}</span>
          <button className="btn sm" disabled={page <= 1} onClick={() => setParam('page', String(page - 1))}>Previous</button>
          <button className="btn sm" disabled={page >= pages} onClick={() => setParam('page', String(page + 1))}>Next</button>
        </div>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ Timeline */
export function Timeline({ items }: { items: { id?: string; title: ReactNode; meta?: ReactNode; body?: ReactNode }[] }) {
  if (!items.length) return <Empty title="No activity yet" />;
  return <ol className="timeline">{items.map((it, i) => <li key={it.id ?? i}><div className="t-title">{it.title}</div>{it.meta && <div className="t-meta">{it.meta}</div>}{it.body && <div className="t-body">{it.body}</div>}</li>)}</ol>;
}

export function Progress({ value }: { value: number }) {
  const v = Math.max(0, Math.min(100, value || 0));
  return <div className="progress" role="progressbar" aria-valuenow={v} aria-valuemin={0} aria-valuemax={100}><div style={{ width: `${v}%` }} /></div>;
}

export function Tabs({ tabs, value, onChange }: { tabs: { key: string; label: string; count?: number }[]; value: string; onChange: (k: string) => void }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => <button key={t.key} role="tab" aria-selected={value === t.key} className={value === t.key ? 'on' : ''} onClick={() => onChange(t.key)}>{t.label}{t.count !== undefined && <span className="count">{t.count}</span>}</button>)}
    </div>
  );
}

export const opts = (list: readonly string[]) => list.map((v) => ({ value: v, label: fmtLabel(v) }));
