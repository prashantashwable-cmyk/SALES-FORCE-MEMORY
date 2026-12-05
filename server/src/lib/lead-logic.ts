/** Pure lead/duplicate logic (unit-tested, no I/O). */

/** Normalizes Indian/international phone numbers to a comparable digit string (last 10 digits for +91/0-prefixed). */
export function normalizePhone(input: string | null | undefined): string {
  if (!input) return '';
  let d = input.replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  else if (d.length === 13 && d.startsWith('091')) d = d.slice(3);
  return d;
}

export function isValidMobile(input: string): boolean {
  const n = normalizePhone(input);
  return n.length >= 10 && n.length <= 15;
}

const STOP = new Set(['road', 'rd', 'street', 'st', 'near', 'opp', 'opposite', 'the', 'and', 'nagar', 'colony', 'sector', 'floor', 'no', 'plot']);

export function normalizeText(input: string | null | undefined): string {
  return (input ?? '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function addressTokens(input: string | null | undefined): Set<string> {
  return new Set(normalizeText(input).split(' ').filter((t) => t.length > 1 && !STOP.has(t)));
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Great-circle distance in metres. */
export function haversineMetres(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export interface DupInput {
  mobile?: string | null;
  email?: string | null;
  site_address?: string | null;
  building_name?: string | null;
  city?: string | null;
  latitude?: number | null;
  longitude?: number | null;
}

export interface DupResult {
  score: number;
  reasons: string[];
}

/** Scores how likely two leads describe the same enquiry. Never merges — only flags. */
export function scoreDuplicate(a: DupInput, b: DupInput, gpsRadiusM: number): DupResult {
  const reasons: string[] = [];
  let score = 0;
  const pa = normalizePhone(a.mobile);
  const pb = normalizePhone(b.mobile);
  if (pa && pa === pb) {
    score += 50;
    reasons.push('same_phone');
  }
  if (a.email && b.email && a.email.trim().toLowerCase() === b.email.trim().toLowerCase()) {
    score += 40;
    reasons.push('same_email');
  }
  const ba = normalizeText(a.building_name);
  const bb = normalizeText(b.building_name);
  const sameCity = normalizeText(a.city) === normalizeText(b.city);
  if (ba && ba === bb && sameCity) {
    score += 30;
    reasons.push('same_building');
  }
  const sim = jaccard(addressTokens(a.site_address), addressTokens(b.site_address));
  if (sim >= 0.7 && sameCity) {
    score += 25;
    reasons.push('similar_address');
  }
  if (a.latitude != null && a.longitude != null && b.latitude != null && b.longitude != null) {
    const d = haversineMetres(Number(a.latitude), Number(a.longitude), Number(b.latitude), Number(b.longitude));
    if (d <= gpsRadiusM) {
      score += 30;
      reasons.push('gps_proximity');
    }
  }
  return { score: Math.min(score, 100), reasons };
}

/** Returns the missing required fields for lead conversion. */
export function missingConversionFields(lead: Record<string, unknown>, required: string[]): string[] {
  return required.filter((f) => {
    const v = lead[f];
    return v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
  });
}

/** Minimal RFC 4180 CSV parser (quoted fields, escaped quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((x) => x.trim() !== '')) out.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((x) => x.trim() !== '')) out.push(row);
  return out;
}

export function toCsv(headers: string[], data: Record<string, unknown>[]): string {
  const esc = (v: unknown) => {
    if (v === null || v === undefined) return '';
    const s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
    // Neutralise spreadsheet formula injection.
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return '﻿' + [headers.join(','), ...data.map((r) => headers.map((h) => esc(r[h])).join(','))].join('\r\n');
}
