import type { Queryable } from '../db/pool.js';

export interface InstallationStageTemplate {
  key: string;
  name: string;
  phase: 'installation' | 'qa' | 'commissioning' | 'handover';
  min_photos: number;
  checklist: string[];
  inspections: { key: string; title: string; expected: string; mandatory: boolean; handover?: boolean }[];
}

export interface PaymentTemplateItem {
  key: string;
  name: string;
  percentage: number;
  trigger_type: 'on_order' | 'project_status' | 'installation_milestone' | 'manual';
  trigger_ref?: string;
}

const stage = (
  key: string,
  name: string,
  phase: InstallationStageTemplate['phase'],
  min_photos: number,
  checklist: string[],
  inspections: InstallationStageTemplate['inspections'] = [],
): InstallationStageTemplate => ({ key, name, phase, min_photos, checklist, inspections });

/**
 * DEFAULT configuration. Every value is overridable per organization in
 * system_settings (Settings screen). These defaults are illustrative and must be
 * reviewed against applicable standards, contracts and statutory requirements.
 */
export const DEFAULT_SETTINGS: Record<string, { value: unknown; description: string }> = {
  'lead.conversion_required_fields': {
    value: ['customer_name', 'mobile', 'site_address', 'city', 'state', 'lift_type', 'floors'],
    description: 'Lead fields that must be completed before conversion to an opportunity',
  },
  'lead.duplicate_gps_radius_m': { value: 150, description: 'GPS proximity (metres) that flags a possible duplicate lead' },
  'lead.duplicate_min_score': { value: 40, description: 'Minimum duplicate score to flag a lead for review' },
  'quotation.validity_days': { value: 30, description: 'Default quotation validity in days' },
  'quotation.require_manager_approval': { value: true, description: 'Every quotation requires manager approval before issue' },
  'quotation.manager_discount_limit_pct': {
    value: 5,
    description: 'Maximum discount % a sales manager may approve; above this owner approval (quotations.approve_exception) is required',
  },
  'quotation.default_warranty_months': { value: 12, description: 'Default warranty period on quotations' },
  'quotation.default_exclusions': {
    value: 'Civil work, shaft construction, power supply up to the machine room/controller, scaffolding unless specified.',
    description: 'Default exclusions text',
  },
  'tax.category_rates': {
    value: { equipment: 18, manufacturing: 18, installation: 18, transportation: 18, civil: 18, electrical: 18, other: 18 },
    description: 'Tax rate % by quotation line category (configure per applicable tax law)',
  },
  'finance.payment_template': {
    value: [
      { key: 'booking_advance', name: 'Booking advance', percentage: 10, trigger_type: 'on_order' },
      { key: 'manufacturing', name: 'Manufacturing payment', percentage: 40, trigger_type: 'project_status', trigger_ref: 'project_planning' },
      { key: 'material_dispatch', name: 'Material dispatch payment', percentage: 25, trigger_type: 'installation_milestone', trigger_ref: 'material_delivery' },
      { key: 'installation_stage', name: 'Installation stage payment', percentage: 15, trigger_type: 'installation_milestone', trigger_ref: 'guide_rail_installation' },
      { key: 'commissioning', name: 'Commissioning payment', percentage: 5, trigger_type: 'installation_milestone', trigger_ref: 'commissioning' },
      { key: 'final_handover', name: 'Final handover payment', percentage: 5, trigger_type: 'project_status', trigger_ref: 'customer_handover' },
    ] satisfies PaymentTemplateItem[],
    description: 'Approved default payment milestone template (percentages must total 100)',
  },
  'finance.invoice_due_days': { value: 15, description: 'Days until a raised invoice / due milestone becomes payable' },
  'finance.overdue_grace_days': { value: 0, description: 'Grace days after due date before a milestone is marked overdue' },
  'finance.require_independent_verification': {
    value: true,
    description: 'A payment cannot be verified by the same user who recorded it',
  },
  'project.require_contract_document': { value: true, description: 'Contract document must be uploaded before advancing past contract stage' },
  'project.require_advance_before_planning': { value: true, description: 'Booking advance must be verified before project planning' },
  'project.default_duration_days': { value: 120, description: 'Default target duration for new projects' },
  'installation.templates': {
    value: {
      default: [
        stage('site_inspection', 'Site inspection', 'installation', 2, ['Site access verified', 'Safety barricading in place']),
        stage('site_readiness', 'Site readiness verification', 'installation', 2, ['Shaft dimensions measured', 'Pit and headroom verified'], [
          { key: 'shaft_readiness', title: 'Shaft readiness', expected: 'Shaft, pit and headroom match approved drawing', mandatory: true },
        ]),
        stage('material_delivery', 'Material delivery', 'installation', 2, ['Packing list matched', 'Material stored securely']),
        stage('material_inspection', 'Material inspection', 'installation', 1, ['No transit damage'], [
          { key: 'material_conformity', title: 'Material conformity', expected: 'Delivered material matches order and is undamaged', mandatory: true },
        ]),
        stage('shaft_preparation', 'Shaft preparation', 'installation', 1, ['Scaffolding / platform secured', 'Plumb lines set']),
        stage('guide_rail_installation', 'Guide rail installation', 'installation', 2, ['Brackets fixed', 'Rails aligned'], [
          { key: 'rail_alignment', title: 'Guide rail alignment', expected: 'Rail alignment within the configured tolerance', mandatory: true },
        ]),
        stage('machine_installation', 'Machine installation', 'installation', 2, ['Machine mounted', 'Ropes / hydraulic unit installed'], [
          { key: 'machine_mounting', title: 'Machine mounting', expected: 'Machine mounted and secured per manufacturer specification', mandatory: true },
        ]),
        stage('door_installation', 'Door installation', 'installation', 2, ['Landing doors fixed', 'Door locks fitted'], [
          { key: 'door_locks', title: 'Door interlocks', expected: 'Landing door interlocks operate correctly at every floor', mandatory: true },
        ]),
        stage('electrical_installation', 'Electrical installation', 'installation', 1, ['Controller mounted', 'Earthing completed'], [
          { key: 'electrical_safety', title: 'Electrical safety', expected: 'Earthing and insulation results within limits', mandatory: true },
        ]),
        stage('cabin_installation', 'Cabin installation', 'installation', 2, ['Car frame assembled', 'Cabin panels fitted']),
        stage('wiring_connections', 'Wiring and connections', 'installation', 1, ['Travelling cable connected', 'Shaft wiring completed']),
        stage('testing', 'Testing', 'qa', 1, ['Load test performed', 'Safety gear test performed', 'Overspeed governor tested'], [
          { key: 'load_safety_test', title: 'Load and safety device test', expected: 'Rated load, safety gear and governor tests passed', mandatory: true },
        ]),
        stage('quality_inspection', 'Quality inspection', 'qa', 2, ['Ride quality checked', 'Levelling accuracy checked'], [
          { key: 'final_quality', title: 'Final quality inspection', expected: 'All quality checkpoints satisfied, no open major defects', mandatory: true },
        ]),
        stage('commissioning', 'Commissioning', 'commissioning', 1, ['Commissioning report prepared', 'Statutory documentation compiled'], [
          { key: 'commissioning_check', title: 'Commissioning verification', expected: 'Lift commissioned and documented by competent person', mandatory: true },
        ]),
        stage('customer_handover', 'Customer handover', 'handover', 1, ['Customer trained', 'Keys and manuals handed over'], [
          { key: 'handover_inspection', title: 'Handover inspection', expected: 'Customer walkthrough completed, handover checklist signed', mandatory: true, handover: true },
        ]),
      ],
      home_lift: [
        stage('site_inspection', 'Site inspection', 'installation', 1, ['Site access verified']),
        stage('site_readiness', 'Site readiness verification', 'installation', 1, ['Pit and headroom verified'], [
          { key: 'shaft_readiness', title: 'Shaft readiness', expected: 'Pit and headroom match approved drawing', mandatory: true },
        ]),
        stage('material_delivery', 'Material delivery', 'installation', 1, ['Packing list matched']),
        stage('guide_rail_installation', 'Rail and structure installation', 'installation', 1, ['Structure plumb'], [
          { key: 'rail_alignment', title: 'Rail alignment', expected: 'Structure and rails aligned', mandatory: true },
        ]),
        stage('door_installation', 'Door installation', 'installation', 1, ['Doors fitted'], [
          { key: 'door_locks', title: 'Door interlocks', expected: 'Interlocks operate at every landing', mandatory: true },
        ]),
        stage('electrical_installation', 'Electrical installation', 'installation', 1, ['Earthing completed']),
        stage('testing', 'Testing', 'qa', 1, ['Load test performed'], [
          { key: 'load_safety_test', title: 'Load and safety test', expected: 'Rated load and safety tests passed', mandatory: true },
        ]),
        stage('commissioning', 'Commissioning', 'commissioning', 1, ['Commissioning report prepared'], [
          { key: 'commissioning_check', title: 'Commissioning verification', expected: 'Commissioned and documented', mandatory: true },
        ]),
        stage('customer_handover', 'Customer handover', 'handover', 1, ['Customer trained'], [
          { key: 'handover_inspection', title: 'Handover inspection', expected: 'Handover checklist signed', mandatory: true, handover: true },
        ]),
      ],
    } satisfies Record<string, InstallationStageTemplate[]>,
    description: 'Installation stage templates by lift category (stages, evidence, checklists, inspection checkpoints)',
  },
  'installation.template_by_category': {
    value: { home: 'home_lift' },
    description: 'Map lift category → installation template key (unmapped categories use "default")',
  },
  'partners.score_weights': {
    value: {
      installation_quality: 20,
      on_time_completion: 15,
      inspection_results: 15,
      customer_feedback: 15,
      safety_compliance: 10,
      documentation: 10,
      complaint_rate: 5,
      response_time: 5,
      commercial_compliance: 5,
    },
    description: 'Partner performance score weights',
  },
  'partners.tier_rules': {
    value: [
      { tier: 'premium', min_score: 85, min_completed_projects: 10 },
      { tier: 'preferred', min_score: 70, min_completed_projects: 3 },
      { tier: 'verified', min_score: 0, min_completed_projects: 0, requires_verified_licence: true },
      { tier: 'registered', min_score: 0, min_completed_projects: 0 },
    ],
    description: 'Partner tier rules (evaluated top-down). Tier changes always require human approval.',
  },
  'partners.assignment_requires_approval': { value: false, description: 'Partner assignments require owner approval before being sent' },
  'amc.renewal_reminder_days': { value: [60, 30, 7], description: 'Days before AMC expiry when renewal reminders are generated' },
  'amc.pm_horizon_days': { value: 90, description: 'How far ahead preventive maintenance schedules are generated' },
  'amc.warranty_visit_frequency_months': { value: 3, description: 'Preventive maintenance visit interval during the free warranty period (months)' },
  'amc.discount_approval_threshold': { value: 0, description: 'AMC discounts above this amount (INR) need approval' },
  'service.sla_hours': {
    value: {
      critical: { response: 2, resolution: 8 },
      high: { response: 4, resolution: 24 },
      medium: { response: 8, resolution: 48 },
      low: { response: 24, resolution: 96 },
    },
    description: 'Service ticket response / resolution targets by severity',
  },
  'service.ticket_categories': {
    value: ['door', 'breakdown', 'noise_vibration', 'leveling', 'electrical', 'controller', 'emergency_alarm', 'trapped_passenger', 'cabin', 'other'],
    description: 'Complaint categories offered when a service ticket is raised',
  },
  'security.max_failed_logins': { value: 5, description: 'Failed logins before temporary lockout' },
  'security.lockout_minutes': { value: 15, description: 'Lockout duration' },
  'documents.expiry_notice_days': { value: 30, description: 'Notify document owners this many days before document expiry' },
};

export async function getSetting<T = unknown>(db: Queryable, orgId: string, key: string): Promise<T> {
  const res = await db.query('SELECT value FROM system_settings WHERE org_id = $1 AND key = $2', [orgId, key]);
  if (res.rows[0]) return res.rows[0].value as T;
  const def = DEFAULT_SETTINGS[key];
  if (!def) throw new Error(`Unknown setting ${key}`);
  return def.value as T;
}

export async function getSettings(db: Queryable, orgId: string): Promise<Record<string, unknown>> {
  const res = await db.query('SELECT key, value FROM system_settings WHERE org_id = $1', [orgId]);
  const out: Record<string, unknown> = {};
  for (const [k, d] of Object.entries(DEFAULT_SETTINGS)) out[k] = d.value;
  for (const r of res.rows) out[r.key] = r.value;
  return out;
}
