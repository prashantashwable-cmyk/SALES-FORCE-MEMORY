/** Pure partner logic: eligibility, compliance, performance score, tiers (unit-tested). */

export interface LicenceLike {
  licence_category: string;
  state: string | null;
  expiry_date: string;
  verification_status: string;
}

export interface RequirementLike {
  state: string | null;
  lift_category: string | null;
  licence_category: string;
  mandatory: boolean;
}

const norm = (s: string | null | undefined) => (s ?? '').trim().toLowerCase();

/** Requirements that apply to a jurisdiction + project type. */
export function applicableRequirements(reqs: RequirementLike[], state: string | null, liftCategory: string | null): RequirementLike[] {
  return reqs.filter(
    (r) => r.mandatory && (!r.state || norm(r.state) === norm(state)) && (!r.lift_category || norm(r.lift_category) === norm(liftCategory)),
  );
}

/** Missing licence categories: a requirement is met only by a VERIFIED licence valid on `onDate` for that jurisdiction. */
export function missingLicences(licences: LicenceLike[], reqs: RequirementLike[], onDate: string): string[] {
  const missing: string[] = [];
  for (const r of reqs) {
    const ok = licences.some(
      (l) =>
        l.verification_status === 'verified' &&
        norm(l.licence_category) === norm(r.licence_category) &&
        (!r.state || !l.state || norm(l.state) === norm(r.state)) &&
        l.expiry_date >= onDate,
    );
    if (!ok) missing.push(`${r.licence_category}${r.state ? ` (${r.state})` : ''}`);
  }
  return missing;
}

export interface EligibilityInput {
  partner: { stage: string; compliance_status: string; max_active_projects: number; agreement_status: string };
  activeProjects: number;
  capabilities: { lift_category: string; system_type: string | null; max_floors: number | null; can_install: boolean }[];
  areas: { state: string; city: string | null }[];
  licences: LicenceLike[];
  requirements: RequirementLike[];
  project: { lift_category: string | null; system_type: string | null; floors: number | null; state: string | null; city: string | null; required_date: string };
}

export function evaluateEligibility(i: EligibilityInput): { eligible: boolean; reasons: string[]; checks: Record<string, boolean> } {
  const reasons: string[] = [];
  const checks: Record<string, boolean> = {};
  checks.active = i.partner.stage === 'active';
  if (!checks.active) reasons.push(`Partner status is ${i.partner.stage} (must be active)`);
  checks.agreement = i.partner.agreement_status === 'signed';
  if (!checks.agreement) reasons.push('Partner agreement is not signed');
  checks.capability = i.capabilities.some(
    (c) =>
      c.can_install &&
      norm(c.lift_category) === norm(i.project.lift_category) &&
      (!c.system_type || !i.project.system_type || norm(c.system_type) === norm(i.project.system_type)) &&
      (!c.max_floors || !i.project.floors || c.max_floors >= i.project.floors),
  );
  if (!checks.capability) reasons.push(`No installation capability for ${i.project.lift_category ?? 'this lift category'}${i.project.system_type ? ` / ${i.project.system_type}` : ''}`);
  checks.service_area = i.areas.some((a) => norm(a.state) === norm(i.project.state) && (!a.city || norm(a.city) === norm(i.project.city)));
  if (!checks.service_area) reasons.push(`Does not serve ${[i.project.city, i.project.state].filter(Boolean).join(', ')}`);
  checks.capacity = i.activeProjects < i.partner.max_active_projects;
  if (!checks.capacity) reasons.push(`At capacity (${i.activeProjects}/${i.partner.max_active_projects} active projects)`);
  const reqs = applicableRequirements(i.requirements, i.project.state, i.project.lift_category);
  const missing = missingLicences(i.licences, reqs, i.project.required_date);
  checks.licences = missing.length === 0;
  if (!checks.licences) reasons.push(`Missing/expired/unverified licence(s) valid on ${i.project.required_date}: ${missing.join(', ')}`);
  return { eligible: reasons.length === 0, reasons, checks };
}

export function complianceStatus(licences: LicenceLike[], reqs: RequirementLike[], today: string): 'pending' | 'compliant' | 'non_compliant' | 'expired' {
  if (!licences.length) return 'pending';
  if (reqs.length === 0) return licences.some((l) => l.verification_status === 'verified' && l.expiry_date >= today) ? 'compliant' : 'pending';
  const missing = missingLicences(licences, reqs, today);
  if (!missing.length) return 'compliant';
  const hadVerifiedExpired = licences.some((l) => l.verification_status === 'verified' && l.expiry_date < today);
  if (hadVerifiedExpired) return 'expired';
  return licences.some((l) => l.verification_status === 'pending') ? 'pending' : 'non_compliant';
}

export interface PerformanceMetrics {
  inspections_total: number;
  inspections_first_pass: number;
  projects_completed: number;
  projects_on_time: number;
  avg_customer_rating: number | null; // 1..5
  critical_defects: number;
  documents_required: number;
  documents_verified: number;
  assets_serviced: number;
  complaints: number;
  avg_response_hours: number | null;
  target_response_hours: number;
  assignments_offered: number;
  assignments_accepted: number;
}

const clamp = (n: number) => Math.max(0, Math.min(100, n));

/** Each component 0-100; weighted average with configurable weights. Neutral 70 when no data yet. */
export function performanceScore(m: PerformanceMetrics, weights: Record<string, number>): { score: number; components: Record<string, number> } {
  const NEUTRAL = 70;
  const c: Record<string, number> = {
    installation_quality: m.inspections_total ? clamp((m.inspections_first_pass / m.inspections_total) * 100) : NEUTRAL,
    on_time_completion: m.projects_completed ? clamp((m.projects_on_time / m.projects_completed) * 100) : NEUTRAL,
    inspection_results: m.inspections_total ? clamp(100 - ((m.inspections_total - m.inspections_first_pass) / m.inspections_total) * 150) : NEUTRAL,
    customer_feedback: m.avg_customer_rating ? clamp(((m.avg_customer_rating - 1) / 4) * 100) : NEUTRAL,
    safety_compliance: clamp(100 - m.critical_defects * 25),
    documentation: m.documents_required ? clamp((m.documents_verified / m.documents_required) * 100) : NEUTRAL,
    complaint_rate: m.assets_serviced ? clamp(100 - (m.complaints / m.assets_serviced) * 50) : NEUTRAL,
    response_time: m.avg_response_hours !== null ? clamp(100 - Math.max(0, m.avg_response_hours - m.target_response_hours) * 10) : NEUTRAL,
    commercial_compliance: m.assignments_offered ? clamp((m.assignments_accepted / m.assignments_offered) * 100) : NEUTRAL,
  };
  let wsum = 0;
  let total = 0;
  for (const [k, w] of Object.entries(weights)) {
    if (!(k in c) || w <= 0) continue;
    wsum += w;
    total += c[k] * w;
  }
  const score = wsum ? Math.round((total / wsum) * 100) / 100 : NEUTRAL;
  for (const k of Object.keys(c)) c[k] = Math.round(c[k] * 100) / 100;
  return { score, components: c };
}

export function suggestTier(
  score: number,
  completed: number,
  hasVerifiedLicence: boolean,
  rules: { tier: string; min_score: number; min_completed_projects: number; requires_verified_licence?: boolean }[],
): string {
  for (const r of rules) {
    if (score >= r.min_score && completed >= r.min_completed_projects && (!r.requires_verified_licence || hasVerifiedLicence)) return r.tier;
  }
  return rules[rules.length - 1]?.tier ?? 'registered';
}

export const PARTNER_STAGE_FLOW: Record<string, string[]> = {
  application_received: ['documents_pending', 'under_verification', 'rejected'],
  documents_pending: ['under_verification', 'rejected'],
  under_verification: ['technical_assessment', 'documents_pending', 'rejected'],
  technical_assessment: ['commercial_review', 'documents_pending', 'rejected'],
  commercial_review: ['rejected'], // approval happens through the partner_onboarding approval
  approved: ['active', 'suspended'],
  active: ['suspended', 'expired'],
  suspended: ['active', 'rejected'],
  expired: ['under_verification'],
  rejected: [],
};
