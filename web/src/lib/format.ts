const inrFmt = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const inrFmt2 = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const numFmt = new Intl.NumberFormat('en-IN');

export const inr = (v: unknown, exact = false) => (v === null || v === undefined || v === '' ? '—' : (exact ? inrFmt2 : inrFmt).format(Number(v)));
export const num = (v: unknown) => (v === null || v === undefined ? '—' : numFmt.format(Number(v)));

/** Compact Indian notation: ₹12.4 L, ₹1.2 Cr */
export function inrShort(v: unknown): string {
  if (v === null || v === undefined) return '—';
  const n = Number(v);
  const a = Math.abs(n);
  if (a >= 1e7) return `₹${(n / 1e7).toFixed(a >= 1e8 ? 0 : 2)} Cr`;
  if (a >= 1e5) return `₹${(n / 1e5).toFixed(a >= 1e6 ? 1 : 2)} L`;
  if (a >= 1e3) return `₹${(n / 1e3).toFixed(1)} K`;
  return inrFmt.format(n);
}

export function date(v: unknown): string {
  if (!v) return '—';
  const d = new Date(String(v).length === 10 ? `${v}T00:00:00` : String(v));
  return isNaN(d.getTime()) ? String(v) : d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

export function dateTime(v: unknown): string {
  if (!v) return '—';
  const d = new Date(String(v));
  return isNaN(d.getTime()) ? String(v) : d.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function ago(v: unknown): string {
  if (!v) return '';
  const s = (Date.now() - new Date(String(v)).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} d ago`;
  return date(v);
}

export const label = (s: unknown) => (s ? String(s).replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) : '—');

export const today = () => new Date().toISOString().slice(0, 10);
