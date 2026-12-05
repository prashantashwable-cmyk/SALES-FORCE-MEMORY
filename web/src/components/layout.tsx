import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../lib/auth';
import { get, post } from '../lib/api';
import { useDebounced, useOnline } from '../lib/hooks';
import { ago, label } from '../lib/format';
import { listQueue } from '../lib/offline';
import { Icon } from './icons';
import { errorText } from './ui';

interface NavItem { to: string; label: string; icon: string; perms?: string[]; badge?: number }
interface NavSection { title: string; items: NavItem[] }

/** Internal navigation, filtered by permission so users only see what they can open. */
export function internalNav(can: (...p: string[]) => boolean, counts: { approvals?: number }): NavSection[] {
  const sections: NavSection[] = [
    { title: 'Overview', items: [
      { to: '/', label: 'Dashboard', icon: 'home', perms: ['dashboard.view'] },
      { to: '/approvals', label: 'Approvals', icon: 'checkCircle', perms: ['approvals.view'], badge: counts.approvals },
      { to: '/tasks', label: 'My tasks', icon: 'clock', perms: ['activities.manage', 'leads.view_own', 'leads.view_all'] },
    ] },
    { title: 'Sales', items: [
      { to: '/leads', label: 'Leads', icon: 'leads', perms: ['leads.view_all', 'leads.view_own'] },
      { to: '/customers', label: 'Customers', icon: 'users', perms: ['customers.view'] },
      { to: '/opportunities', label: 'Opportunities', icon: 'target', perms: ['leads.view_all', 'leads.view_own', 'opportunities.edit'] },
      { to: '/quotations', label: 'Quotations', icon: 'doc', perms: ['quotations.view'] },
    ] },
    { title: 'Delivery', items: [
      { to: '/partners', label: 'Licensed partners', icon: 'partner', perms: ['partners.view'] },
      { to: '/projects', label: 'Projects', icon: 'project', perms: ['projects.view_all', 'projects.view_assigned'] },
      { to: '/field', label: 'Field app', icon: 'phone', perms: ['inspections.perform', 'installation.approve_milestone', 'projects.view_assigned'] },
    ] },
    { title: 'Finance', items: [
      { to: '/payments', label: 'Payments', icon: 'money', perms: ['finance.view'] },
      { to: '/invoices', label: 'Invoices', icon: 'doc', perms: ['finance.view'] },
      { to: '/commissions', label: 'Commissions', icon: 'percent', perms: ['commissions.view'] },
    ] },
    { title: 'Service', items: [
      { to: '/assets', label: 'Lifts & AMC', icon: 'lift', perms: ['maintenance.view'] },
      { to: '/tickets', label: 'Service tickets', icon: 'ticket', perms: ['maintenance.view'] },
    ] },
    { title: 'Insights', items: [
      { to: '/reports', label: 'Reports', icon: 'chart', perms: ['reports.view', 'dashboard.view'] },
      { to: '/documents', label: 'Documents', icon: 'folder', perms: ['documents.view'] },
    ] },
    { title: 'Administration', items: [
      { to: '/admin/users', label: 'Users & roles', icon: 'shield', perms: ['users.manage', 'roles.manage'] },
      { to: '/admin/settings', label: 'Business rules', icon: 'settings', perms: ['settings.manage'] },
      { to: '/admin/workflows', label: 'Workflows', icon: 'workflow', perms: ['workflows.manage'] },
      { to: '/admin/integrations', label: 'Integrations', icon: 'plug', perms: ['integrations.manage'] },
      { to: '/admin/audit', label: 'Audit log', icon: 'list', perms: ['audit.view'] },
    ] },
  ];
  return sections.map((s) => ({ ...s, items: s.items.filter((i) => !i.perms || can(...i.perms)) })).filter((s) => s.items.length);
}

function partnerNav(can: (...p: string[]) => boolean): NavSection[] {
  // Partner technicians only get the field app; the company portal needs partner_portal.access.
  if (!can('partner_portal.access')) return [{ title: 'Field work', items: [{ to: '/field', label: 'My work', icon: 'phone' }, { to: '/field/sync', label: 'Sync queue', icon: 'upload' }] }];
  return [{ title: 'Partner portal', items: [
    { to: '/partner', label: 'Overview', icon: 'home' },
    { to: '/partner/projects', label: 'Projects', icon: 'project' },
    { to: '/field', label: 'Field app', icon: 'phone' },
    { to: '/partner/commissions', label: 'Commissions', icon: 'percent' },
    { to: '/partner/compliance', label: 'Licences & documents', icon: 'shield' },
    ...(can('partner_portal.manage_team') ? [{ to: '/partner/team', label: 'Team', icon: 'users' }] : []),
  ] }];
}

function customerNav(): NavSection[] {
  return [{ title: 'My account', items: [
    { to: '/portal', label: 'Overview', icon: 'home' },
    { to: '/portal/tickets', label: 'Service requests', icon: 'ticket' },
  ] }];
}

/* ------------------------------------------------------------------ Global search */
const SEARCH_ROUTES: Record<string, (id: string, title: string) => string> = {
  lead: (id) => `/leads/${id}`, customer: (id) => `/customers/${id}`, opportunity: (id) => `/opportunities/${id}`,
  quotation: (id) => `/quotations/${id}`, partner: (id) => `/partners/${id}`, project: (id) => `/projects/${id}`,
  asset: (id) => `/assets/${id}`, service_ticket: (id) => `/tickets/${id}`, payment: (id) => `/payments/${id}`, amc_contract: (id) => `/amc/${id}`,
  invoice: (_id, title) => `/invoices?q=${encodeURIComponent(title.split(' ')[0])}`, document: (_id, title) => `/documents?q=${encodeURIComponent(title)}`,
};

function GlobalSearch() {
  const [q, setQ] = useState('');
  const dq = useDebounced(q.trim(), 250);
  const [res, setRes] = useState<{ groups: Record<string, any[]> } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [sel, setSel] = useState(0);
  const navigate = useNavigate();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (dq.length < 2) { setRes(null); return; }
    let live = true;
    get(`/api/search?q=${encodeURIComponent(dq)}`).then((r) => { if (live) { setRes(normalise(r)); setErr(null); setSel(0); } })
      .catch((e) => live && setErr(errorText(e)));
    return () => { live = false; };
  }, [dq]);
  useEffect(() => {
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key === 'k') { e.preventDefault(); box.current?.querySelector('input')?.focus(); } };
    document.addEventListener('mousedown', close); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', key); };
  }, []);
  const flat = res ? Object.entries(res.groups).flatMap(([type, list]) => list.map((r) => ({ ...r, type }))) : [];
  const go = (r: any) => { const to = SEARCH_ROUTES[r.type]?.(r.id, r.title ?? ''); if (to) { navigate(to); setOpen(false); setQ(''); } };
  return (
    <div className="search" ref={box}>
      <Icon name="search" />
      <input aria-label="Search records" placeholder="Search leads, customers, projects, partners…  (Ctrl K)" value={q}
        onChange={(e) => { setQ(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setSel((s) => Math.min(flat.length - 1, s + 1)); }
          if (e.key === 'ArrowUp') { e.preventDefault(); setSel((s) => Math.max(0, s - 1)); }
          if (e.key === 'Enter' && flat[sel]) go(flat[sel]);
          if (e.key === 'Escape') setOpen(false);
        }} />
      {open && dq.length >= 2 && (
        <div className="search-pop" role="listbox">
          {err && <div className="muted small" style={{ padding: 10 }}>{err}</div>}
          {res && flat.length === 0 && <div className="muted small" style={{ padding: 10 }}>No matches for “{dq}”.</div>}
          {res && Object.entries(res.groups).map(([type, list]) => list.length > 0 && (
            <div key={type}>
              <div className="grp">{label(type)}s</div>
              {list.map((r) => {
                const idx = flat.findIndex((f) => f.id === r.id && f.type === type);
                return (
                  <a key={r.id} href={SEARCH_ROUTES[type]?.(r.id, r.title ?? '')} className={idx === sel ? 'sel' : ''} onClick={(e) => { e.preventDefault(); go({ ...r, type }); }}>
                    {r.label ?? r.title ?? r.name}<small>{r.sub ?? r.subtitle ?? ''}</small>
                  </a>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** The search API returns {groups:[{type,label,results:[{id,title,subtitle}]}]}. */
function normalise(r: any): { groups: Record<string, any[]> } {
  const groups: Record<string, any[]> = {};
  for (const g of r?.groups ?? []) groups[g.type] = g.results ?? [];
  return { groups };
}

/* ------------------------------------------------------------------ Notifications */
function NotificationsBell() {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ rows: any[]; unread: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const load = () => get('/api/notifications?limit=15').then(setData).catch(() => {});
  useEffect(() => { void load(); const t = setInterval(load, 60_000); return () => clearInterval(t); }, []);
  useEffect(() => {
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close); return () => document.removeEventListener('mousedown', close);
  }, []);
  const navigate = useNavigate();
  return (
    <div style={{ position: 'relative' }} ref={box}>
      <button className="btn ghost icon" aria-label={`Notifications${data?.unread ? `, ${data.unread} unread` : ''}`} onClick={() => { setOpen((o) => !o); void load(); }}>
        <Icon name="bell" />
        {!!data?.unread && <span className="dot-badge">{data.unread > 99 ? '99+' : data.unread}</span>}
      </button>
      {open && (
        <div className="search-pop" style={{ left: 'auto', right: 0, width: 360 }}>
          <div className="row" style={{ padding: '4px 8px 8px' }}>
            <b style={{ flex: 1 }}>Notifications</b>
            {!!data?.unread && <button className="btn ghost sm" onClick={() => post('/api/notifications/read-all').then(load)}>Mark all read</button>}
          </div>
          {!data?.rows.length && <div className="muted small" style={{ padding: 10 }}>You're all caught up.</div>}
          {data?.rows.map((n) => (
            <a key={n.id} href={n.link ?? '#'} style={{ fontWeight: n.read_at ? 400 : 600 }} onClick={(e) => {
              e.preventDefault(); void post(`/api/notifications/${n.id}/read`).then(load);
              if (n.link) { navigate(n.link); setOpen(false); }
            }}>
              {n.title}<small>{n.body ? `${n.body} · ` : ''}{ago(n.created_at)}</small>
            </a>
          ))}
          <Link to="/notifications" className="small" style={{ padding: 8, display: 'block' }} onClick={() => setOpen(false)}>All notifications & preferences →</Link>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ Theme */
export function useTheme() {
  const [theme, setTheme] = useState<string>(() => localStorage.getItem('aiec-theme') ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem('aiec-theme', theme); }, [theme]);
  return [theme, () => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))] as const;
}

/* ------------------------------------------------------------------ Shell */
export function Shell({ children }: { children?: ReactNode }) {
  const { me, can, kind, logout } = useAuth();
  const [theme, toggleTheme] = useTheme();
  const [navOpen, setNavOpen] = useState(false);
  const [approvals, setApprovals] = useState<number | undefined>();
  const [queued, setQueued] = useState(0);
  const online = useOnline();
  const loc = useLocation();
  useEffect(() => setNavOpen(false), [loc.pathname]);
  useEffect(() => {
    if (kind !== 'internal' || !can('approvals.view')) return;
    get('/api/approvals?pageSize=100').then((r) => setApprovals(r.rows.filter((a: any) => a.can_decide).length || undefined)).catch(() => {});
  }, [kind, loc.pathname]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const upd = () => listQueue().then((l) => setQueued(l.length)).catch(() => {});
    upd(); window.addEventListener('aiec:queue', upd); return () => window.removeEventListener('aiec:queue', upd);
  }, []);
  if (!me) return null;
  const sections = kind === 'partner' ? partnerNav(can) : kind === 'customer' ? customerNav() : internalNav(can, { approvals });
  const subtitle = kind === 'partner' ? me.user.partner_name : kind === 'customer' ? me.user.customer_name : me.user.org_name;
  const bottom = sections.flatMap((s) => s.items).slice(0, 4);
  return (
    <div className={`shell ${navOpen ? 'nav-open' : ''}`}>
      <aside className="sidebar" aria-label="Main navigation">
        <Link to="/" className="brand">
          <img src="/icon.svg" alt="" />
          <div><b>AIEC</b><span>{subtitle}</span></div>
        </Link>
        <nav className="nav">
          {sections.map((s) => (
            <div key={s.title} style={{ display: 'contents' }}>
              <div className="nav-section">{s.title}</div>
              {s.items.map((i) => (
                <NavLink key={i.to} to={i.to} end={i.to === '/' || i.to === '/partner' || i.to === '/portal'}>
                  <Icon name={i.icon} />{i.label}{!!i.badge && <span className="badge">{i.badge}</span>}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div style={{ marginTop: 'auto', padding: '12px 18px', fontSize: 12, color: '#9fb4cc', borderTop: '1px solid rgba(255,255,255,.08)' }}>
          <div style={{ color: '#fff', fontWeight: 600 }}>{me.user.name}</div>
          <div>{me.roles.map(label).join(', ')}</div>
        </div>
      </aside>
      {navOpen && <div className="nav-scrim" onClick={() => setNavOpen(false)} />}
      <div className="main">
        {me.user.is_demo && <div className="demo-banner">Demonstration organisation — all records here are sample data and no real messages or payments are processed.</div>}
        <header className="topbar">
          <button className="btn ghost icon menu-btn" aria-label="Open navigation" onClick={() => setNavOpen(true)}><Icon name="menu" /></button>
          {kind === 'internal' ? <GlobalSearch /> : <div style={{ flex: 1, fontWeight: 600 }}>{subtitle}</div>}
          {(!online || queued > 0) && (
            <Link to="/field/sync" className={`pill ${online ? 'warn' : 'bad'}`} title="Offline queue">
              {online ? `${queued} queued` : `Offline${queued ? ` · ${queued} queued` : ''}`}
            </Link>
          )}
          <button className="btn ghost icon" aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`} onClick={toggleTheme}><Icon name={theme === 'dark' ? 'sun' : 'moon'} /></button>
          <NotificationsBell />
          <Link to="/account" className="btn ghost sm" title="Account & security">{me.user.name.split(' ')[0]}</Link>
          <button className="btn ghost icon" aria-label="Sign out" onClick={() => void logout()}><Icon name="logout" /></button>
        </header>
        <main className="content" id="main">{children ?? <Outlet />}</main>
      </div>
      <nav className="bottom-nav" aria-label="Quick navigation">
        {bottom.map((i) => <NavLink key={i.to} to={i.to} end={i.to === '/' || i.to === '/partner' || i.to === '/portal'}><Icon name={i.icon} /><span>{i.label}</span></NavLink>)}
        <button onClick={() => setNavOpen(true)}><Icon name="menu" /><span>More</span></button>
      </nav>
    </div>
  );
}
