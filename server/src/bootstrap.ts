import type pg from 'pg';
import { hashPassword } from './lib/crypto.js';
import { PERMISSIONS, ROLE_TEMPLATES } from './rbac/catalog.js';

export const LEAD_STAGES = [
  ['new', 'New'], ['contact_attempted', 'Contact Attempted'], ['contacted', 'Contacted'],
  ['requirement_understanding', 'Requirement Understanding'], ['site_visit_scheduled', 'Site Visit Scheduled'],
  ['site_survey_completed', 'Site Survey Completed'], ['qualified', 'Qualified'], ['quotation_requested', 'Quotation Requested'],
  ['negotiation', 'Negotiation'], ['converted', 'Converted'], ['lost', 'Lost'], ['on_hold', 'On Hold'],
] as const;

export const OPPORTUNITY_STAGES: [string, string, number][] = [
  ['qualification', 'Qualification', 10], ['technical_evaluation', 'Technical Evaluation', 20], ['site_survey', 'Site Survey', 30],
  ['quotation_preparation', 'Quotation Preparation', 40], ['quotation_submitted', 'Quotation Submitted', 50],
  ['negotiation', 'Negotiation', 60], ['commercial_approval', 'Commercial Approval', 75],
  ['order_confirmation', 'Order Confirmation', 90], ['closed_won', 'Closed Won', 100], ['closed_lost', 'Closed Lost', 0],
];

const LEAD_SOURCES = ['Website', 'Google', 'Facebook', 'Instagram', 'WhatsApp', 'Referral', 'Builder', 'Architect',
  'Direct enquiry', 'Existing customer', 'Dealer / partner', 'Exhibition', 'Other'];

const SEQUENCES: [string, string][] = [
  ['lead', 'LEAD'], ['customer', 'CUST'], ['opportunity', 'OPP'], ['quotation', 'QUO'], ['partner', 'PTR'], ['project', 'PRJ'],
  ['invoice', 'INV'], ['payment', 'PAY'], ['refund', 'RFD'], ['credit_note', 'CRN'], ['commission', 'COM'], ['payout', 'PYT'],
  ['asset', 'AST'], ['amc', 'AMC'], ['ticket', 'TKT'], ['approval', 'APR'], ['document', 'DOC'],
];

const SPEC_FIELDS: [string, string, string, string[] | null, string | null, boolean][] = [
  ['lift_category', 'Lift category', 'select', ['passenger', 'goods', 'home', 'hospital', 'car', 'dumbwaiter'], null, true],
  ['system_type', 'Drive system', 'select', ['traction', 'mrl_traction', 'hydraulic', 'screw', 'pneumatic', 'other'], null, true],
  ['capacity_kg', 'Capacity', 'number', null, 'kg', true],
  ['passengers', 'Passengers', 'number', null, 'persons', false],
  ['speed_mps', 'Speed', 'number', null, 'm/s', true],
  ['floors', 'Number of floors', 'number', null, null, true],
  ['stops', 'Stops', 'number', null, null, true],
  ['travel_height_m', 'Travel height', 'number', null, 'm', false],
  ['door_type', 'Door configuration', 'select', ['automatic_centre_opening', 'automatic_side_opening', 'manual_swing', 'collapsible'], null, false],
  ['cabin_finish', 'Cabin specification', 'text', null, null, false],
  ['machine', 'Machine details', 'text', null, null, false],
  ['controller', 'Controller details', 'text', null, null, false],
  ['safety_features', 'Safety specifications', 'textarea', null, null, false],
  ['civil_requirements', 'Civil work requirements', 'textarea', null, null, false],
];

export interface BootstrapInput {
  code: string;
  name: string;
  adminEmail: string;
  adminName: string;
  adminPassword: string;
  isDemo?: boolean;
}

/** Ensures the global permission catalog exists (idempotent). */
export async function syncPermissions(client: pg.ClientBase): Promise<void> {
  for (const [key, p] of Object.entries(PERMISSIONS)) {
    await client.query(
      `INSERT INTO permissions (key, module, description) VALUES ($1,$2,$3)
       ON CONFLICT (key) DO UPDATE SET module = EXCLUDED.module, description = EXCLUDED.description`,
      [key, p.module, p.description],
    );
  }
}

/**
 * Creates an organization with default roles, configurable stages, numbering and a super admin.
 * Runs with the admin connection (outside RLS) — used by setup scripts and tests only.
 */
export async function bootstrapOrganization(client: pg.ClientBase, input: BootstrapInput): Promise<{ orgId: string; adminId: string; roleIds: Record<string, string> }> {
  await client.query('BEGIN');
  try {
    await syncPermissions(client);
    const org = await client.query(`INSERT INTO organizations (code, name, is_demo) VALUES ($1,$2,$3) RETURNING id`, [
      input.code,
      input.name,
      input.isDemo ?? false,
    ]);
    const orgId: string = org.rows[0].id;
    const roleIds: Record<string, string> = {};
    for (const [key, tpl] of Object.entries(ROLE_TEMPLATES)) {
      const r = await client.query(
        `INSERT INTO roles (org_id, key, name, description, is_system) VALUES ($1,$2,$3,$4,true) RETURNING id`,
        [orgId, key, tpl.name, tpl.description],
      );
      roleIds[key] = r.rows[0].id;
      for (const perm of tpl.permissions) {
        await client.query(`INSERT INTO role_permissions (role_id, permission_key, org_id) VALUES ($1,$2,$3)`, [roleIds[key], perm, orgId]);
      }
    }
    for (const [i, [key, name]] of LEAD_STAGES.entries()) {
      await client.query(`INSERT INTO lead_stages (org_id, key, name, sort, is_closed, is_won) VALUES ($1,$2,$3,$4,$5,$6)`, [
        orgId, key, name, i + 1, key === 'converted' || key === 'lost', key === 'converted',
      ]);
    }
    for (const [i, [key, name, prob]] of OPPORTUNITY_STAGES.entries()) {
      await client.query(
        `INSERT INTO opportunity_stages (org_id, key, name, sort, default_probability, is_closed, is_won) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [orgId, key, name, i + 1, prob, key.startsWith('closed'), key === 'closed_won'],
      );
    }
    for (const [i, s] of LEAD_SOURCES.entries()) {
      await client.query(`INSERT INTO lead_sources (org_id, name, sort) VALUES ($1,$2,$3)`, [orgId, s, i]);
    }
    for (const [key, prefix] of SEQUENCES) {
      await client.query(`INSERT INTO number_sequences (org_id, key, prefix) VALUES ($1,$2,$3)`, [orgId, key, prefix]);
    }
    for (const [i, [key, label, type, options, unit, required]] of SPEC_FIELDS.entries()) {
      await client.query(
        `INSERT INTO lift_specifications (org_id, key, label, field_type, options, unit, required, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [orgId, key, label, type, options, unit, required, i],
      );
    }
    await client.query(
      `INSERT INTO quotation_terms (org_id, name, body, is_default) VALUES ($1, 'Standard terms', $2, true)`,
      [orgId, [
        '1. Prices are valid until the validity date stated on this quotation.',
        '2. Payment as per the stage-wise schedule; work proceeds on receipt of verified payments.',
        '3. Delivery and installation timelines start after site readiness and receipt of the booking advance.',
        '4. Civil, electrical supply and statutory approvals are the customer\'s responsibility unless included.',
        '5. Warranty covers manufacturing defects for the stated period from commissioning.',
      ].join('\n')],
    );
    const passwordHash = await hashPassword(input.adminPassword);
    const admin = await client.query(
      `INSERT INTO users (org_id, email, name, password_hash) VALUES ($1,$2,$3,$4) RETURNING id`,
      [orgId, input.adminEmail, input.adminName, passwordHash],
    );
    const adminId: string = admin.rows[0].id;
    await client.query(`INSERT INTO user_roles (user_id, role_id, org_id) VALUES ($1,$2,$3)`, [adminId, roleIds.super_admin, orgId]);
    await installDefaultWorkflows(client, orgId, adminId);
    await client.query(
      `INSERT INTO audit_logs (org_id, actor_id, action, entity_type, entity_id, after_data) VALUES ($1,$2,'organization.bootstrap','organization',$1,$3)`,
      [orgId, adminId, JSON.stringify({ code: input.code, name: input.name })],
    );
    await client.query('COMMIT');
    return { orgId, adminId, roleIds };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

/** Default automations (editable/deactivatable by administrators). */
async function installDefaultWorkflows(client: pg.ClientBase, orgId: string, adminId: string) {
  const wfs = [
    {
      name: 'Builder leads: high priority + manager alert',
      description: 'Leads from builders get high priority and the sales managers are notified.',
      trigger: 'lead.created',
      conditions: { op: 'and', rules: [{ field: 'source_name', operator: 'equals', value: 'Builder' }] },
      actions: [
        { type: 'update_field', field: 'priority', value: 'high' },
        { type: 'notify_permission', permission: 'leads.assign', title: 'New builder lead {{number}}', body: '{{customer_name}} — {{city}}' },
      ],
    },
    {
      name: 'Follow-up task on lead assignment',
      description: 'Create a first-contact task for the assignee when a lead is assigned.',
      trigger: 'lead.assigned',
      conditions: { op: 'and', rules: [] },
      actions: [{ type: 'create_task', subject: 'First contact with {{customer_name}}', due_in_hours: 24, assign_to: 'owner' }],
    },
    {
      name: 'High-value quotation alert',
      description: 'Notify owners when a submitted quotation exceeds ₹50,00,000 (illustrative threshold).',
      trigger: 'quotation.submitted',
      conditions: { op: 'and', rules: [{ field: 'total', operator: 'gt', value: 5000000 }] },
      actions: [{ type: 'notify_permission', permission: 'quotations.approve_exception', title: 'High-value quotation {{number}} submitted', body: 'Total ₹{{total}}' }],
    },
    {
      name: 'Payment milestone due → finance',
      description: 'Notify finance when a payment milestone becomes due.',
      trigger: 'payment_milestone.due',
      conditions: { op: 'and', rules: [] },
      actions: [{ type: 'notify_permission', permission: 'finance.invoice', title: 'Payment milestone due: {{name}}', body: 'Project {{project_number}} — ₹{{amount_due}}' }],
    },
    {
      name: 'Inspection rejected → escalate',
      description: 'Notify project managers and create a rectification task when an inspection fails.',
      trigger: 'inspection.failed',
      conditions: { op: 'and', rules: [] },
      actions: [
        { type: 'notify_permission', permission: 'projects.manage', title: 'Inspection failed: {{title}}', body: 'Project {{project_number}}' },
        { type: 'create_task', subject: 'Rectify: {{title}}', due_in_hours: 72, assign_to: 'project_manager' },
      ],
    },
    {
      name: 'Critical ticket escalation',
      description: 'Critical service tickets are escalated to maintenance managers immediately.',
      trigger: 'service_ticket.created',
      conditions: { op: 'and', rules: [{ field: 'severity', operator: 'equals', value: 'critical' }] },
      actions: [{ type: 'notify_permission', permission: 'tickets.manage', title: 'CRITICAL ticket {{number}}', body: '{{complaint}}' }],
    },
  ];
  for (const wf of wfs) {
    await client.query(
      `INSERT INTO workflow_definitions (org_id, name, description, trigger_event, conditions, actions, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [orgId, wf.name, wf.description, wf.trigger, JSON.stringify(wf.conditions), JSON.stringify(wf.actions), adminId],
    );
  }
}
