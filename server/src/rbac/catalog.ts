/**
 * Permission catalog and default role templates.
 * Roles are stored per organization and are editable by administrators;
 * these are only the defaults created when an organization is bootstrapped.
 */
export const PERMISSIONS: Record<string, { module: string; description: string }> = {
  'dashboard.view': { module: 'dashboard', description: 'View operational dashboard' },
  'dashboard.view_finance': { module: 'dashboard', description: 'View financial KPIs on dashboards' },

  'customers.view': { module: 'crm', description: 'View customers' },
  'customers.edit': { module: 'crm', description: 'Create and edit customers' },
  'leads.view_all': { module: 'crm', description: 'View all leads' },
  'leads.view_own': { module: 'crm', description: 'View leads assigned to or created by me' },
  'leads.create': { module: 'crm', description: 'Create leads' },
  'leads.edit': { module: 'crm', description: 'Edit leads I can see' },
  'leads.assign': { module: 'crm', description: 'Assign and transfer leads between employees' },
  'leads.archive': { module: 'crm', description: 'Archive leads' },
  'leads.import': { module: 'crm', description: 'Import leads from CSV' },
  'leads.export': { module: 'crm', description: 'Export leads' },
  'leads.convert': { module: 'crm', description: 'Convert qualified leads into opportunities' },
  'leads.review_duplicates': { module: 'crm', description: 'Review duplicate lead flags' },
  'opportunities.view_all': { module: 'sales', description: 'View all opportunities' },
  'opportunities.view_own': { module: 'sales', description: 'View my opportunities' },
  'opportunities.edit': { module: 'sales', description: 'Create and update opportunities' },

  'quotations.view': { module: 'sales', description: 'View quotations' },
  'quotations.create': { module: 'sales', description: 'Create and revise draft quotations' },
  'quotations.submit': { module: 'sales', description: 'Submit quotations for approval' },
  'quotations.approve': { module: 'sales', description: 'Approve quotations within the manager discount limit' },
  'quotations.approve_exception': { module: 'sales', description: 'Approve discounts and prices beyond the manager limit' },
  'quotations.issue': { module: 'sales', description: 'Issue approved quotations to customers' },
  'quotations.record_decision': { module: 'sales', description: 'Record customer acceptance or rejection' },
  'catalog.manage': { module: 'sales', description: 'Manage products, specification fields and terms' },

  'partners.view': { module: 'partners', description: 'View partner companies' },
  'partners.manage': { module: 'partners', description: 'Create and edit partner records' },
  'partners.verify': { module: 'partners', description: 'Verify partner licences and documents' },
  'partners.approve': { module: 'partners', description: 'Approve partner onboarding and tier changes' },
  'partners.assign': { module: 'partners', description: 'Assign projects to partners' },
  'partners.view_bank': { module: 'partners', description: 'View partner bank details' },
  'partner_portal.access': { module: 'partners', description: 'Partner company self-service portal' },
  'partner_portal.manage_team': { module: 'partners', description: 'Partner admin: manage own technicians' },

  'projects.view_all': { module: 'projects', description: 'View all projects' },
  'projects.view_assigned': { module: 'projects', description: 'View projects I am assigned to' },
  'projects.create': { module: 'projects', description: 'Create projects from accepted quotations' },
  'projects.manage': { module: 'projects', description: 'Manage project plan, team, stages and documents' },
  'installation.execute': { module: 'installation', description: 'Update tasks, checklists, evidence and blockers' },
  'installation.approve_milestone': { module: 'installation', description: 'Approve installation milestones' },
  'inspections.perform': { module: 'quality', description: 'Perform inspections and record defects' },
  'inspections.view': { module: 'quality', description: 'View inspections' },

  'finance.view': { module: 'finance', description: 'View invoices, payments and ledgers' },
  'finance.invoice': { module: 'finance', description: 'Create invoices' },
  'finance.record_payment': { module: 'finance', description: 'Record customer receipts' },
  'finance.verify_payment': { module: 'finance', description: 'Verify or reject collections' },
  'finance.request_adjustment': { module: 'finance', description: 'Request refunds and credit notes' },
  'finance.approve_adjustment': { module: 'finance', description: 'Approve refunds, credit notes and payment adjustments' },
  'finance.close_project': { module: 'finance', description: 'Financially close projects' },
  'commissions.view': { module: 'commissions', description: 'View commission ledger' },
  'commissions.manage': { module: 'commissions', description: 'Review commission entries and prepare payouts' },
  'commissions.approve': { module: 'commissions', description: 'Approve commission entries and payouts' },
  'commissions.rules': { module: 'commissions', description: 'Manage commission rules (agreements)' },

  'maintenance.view': { module: 'maintenance', description: 'View assets, AMC contracts and tickets' },
  'maintenance.manage': { module: 'maintenance', description: 'Manage assets, AMC contracts and schedules' },
  'tickets.create': { module: 'maintenance', description: 'Raise service requests' },
  'tickets.manage': { module: 'maintenance', description: 'Assign, escalate and close tickets' },
  'tickets.work': { module: 'maintenance', description: 'Work on assigned tickets and visits' },

  'approvals.view': { module: 'approvals', description: 'View approval inbox' },
  'documents.view': { module: 'documents', description: 'View documents' },
  'documents.upload': { module: 'documents', description: 'Upload documents' },
  'documents.approve': { module: 'documents', description: 'Approve documents' },
  'activities.manage': { module: 'activities', description: 'Create activities and tasks' },
  'reports.view': { module: 'reports', description: 'View operational reports' },
  'reports.view_finance': { module: 'reports', description: 'View financial reports' },
  'reports.export': { module: 'reports', description: 'Export reports' },
  'workflows.manage': { module: 'platform', description: 'Configure workflow automations' },
  'users.manage': { module: 'platform', description: 'Manage users and role assignments' },
  'roles.manage': { module: 'platform', description: 'Manage roles and permissions' },
  'settings.manage': { module: 'platform', description: 'Manage system configuration' },
  'integrations.manage': { module: 'platform', description: 'Configure integrations' },
  'audit.view': { module: 'platform', description: 'View audit history' },
  'portal.customer': { module: 'portal', description: 'Customer portal access' },
};

export const ALL_PERMISSIONS = Object.keys(PERMISSIONS);

const exclude = (...keys: string[]) => ALL_PERMISSIONS.filter((k) => !keys.includes(k));

export const ROLE_TEMPLATES: Record<string, { name: string; description: string; permissions: string[] }> = {
  super_admin: {
    name: 'Super Admin / Owner',
    description: 'Complete system access',
    permissions: exclude('partner_portal.access', 'partner_portal.manage_team', 'portal.customer'),
  },
  sales_manager: {
    name: 'Sales Manager',
    description: 'Manages sales team, pipeline, quotations and approvals within limits',
    permissions: [
      'dashboard.view', 'customers.view', 'customers.edit', 'leads.view_all', 'leads.create', 'leads.edit', 'leads.assign',
      'leads.archive', 'leads.import', 'leads.export', 'leads.convert', 'leads.review_duplicates', 'opportunities.view_all',
      'opportunities.edit', 'quotations.view', 'quotations.create', 'quotations.submit', 'quotations.approve',
      'quotations.issue', 'quotations.record_decision', 'projects.view_all', 'projects.create', 'partners.view',
      'approvals.view', 'documents.view', 'documents.upload', 'activities.manage', 'reports.view', 'reports.export',
    ],
  },
  sales_executive: {
    name: 'Sales Executive',
    description: 'Creates and follows up own leads; prepares draft quotations',
    permissions: [
      'dashboard.view', 'customers.view', 'leads.view_own', 'leads.create', 'leads.edit', 'leads.convert',
      'opportunities.view_own', 'opportunities.edit', 'quotations.view', 'quotations.create', 'quotations.submit',
      'quotations.record_decision', 'approvals.view', 'documents.view', 'documents.upload', 'activities.manage', 'reports.view',
    ],
  },
  operations_manager: {
    name: 'Operations / Project Manager',
    description: 'Partner allocation, project planning and installation control',
    permissions: [
      'dashboard.view', 'customers.view', 'partners.view', 'partners.manage', 'partners.verify', 'partners.assign',
      'projects.view_all', 'projects.create', 'projects.manage', 'installation.execute', 'installation.approve_milestone',
      'inspections.view', 'finance.view', 'maintenance.view', 'approvals.view', 'documents.view', 'documents.upload',
      'documents.approve', 'activities.manage', 'reports.view', 'reports.export',
    ],
  },
  partner_admin: {
    name: 'Licensed Partner (Company Admin)',
    description: 'Independent partner company account — sees only its own company and authorised projects',
    permissions: [
      'partner_portal.access', 'partner_portal.manage_team', 'projects.view_assigned', 'installation.execute',
      'inspections.view', 'documents.view', 'documents.upload', 'commissions.view', 'finance.view', 'maintenance.view',
      'tickets.work', 'activities.manage',
    ],
  },
  technician: {
    name: 'Technician / Installation Team',
    description: 'Executes assigned installation work',
    permissions: ['projects.view_assigned', 'installation.execute', 'inspections.view', 'documents.view', 'documents.upload', 'activities.manage'],
  },
  quality_inspector: {
    name: 'Quality Inspector',
    description: 'Performs inspections and approves milestones',
    permissions: [
      'dashboard.view', 'projects.view_all', 'inspections.view', 'inspections.perform', 'installation.approve_milestone',
      'documents.view', 'documents.upload', 'activities.manage', 'reports.view',
    ],
  },
  finance_manager: {
    name: 'Finance Manager',
    description: 'Invoices, collections, verification, commissions and payouts',
    permissions: [
      'dashboard.view', 'dashboard.view_finance', 'customers.view', 'projects.view_all', 'partners.view', 'partners.view_bank',
      'finance.view', 'finance.invoice', 'finance.record_payment', 'finance.verify_payment', 'finance.request_adjustment',
      'finance.close_project', 'commissions.view', 'commissions.manage', 'approvals.view', 'documents.view',
      'documents.upload', 'activities.manage', 'reports.view', 'reports.view_finance', 'reports.export',
    ],
  },
  maintenance_manager: {
    name: 'Maintenance Manager',
    description: 'AMC contracts, service tickets and preventive maintenance',
    permissions: [
      'dashboard.view', 'customers.view', 'partners.view', 'projects.view_all', 'maintenance.view', 'maintenance.manage',
      'tickets.create', 'tickets.manage', 'tickets.work', 'approvals.view', 'documents.view', 'documents.upload',
      'activities.manage', 'reports.view', 'reports.export',
    ],
  },
  service_technician: {
    name: 'Service Technician',
    description: 'Attends service tickets and preventive maintenance visits',
    permissions: ['maintenance.view', 'tickets.work', 'documents.view', 'documents.upload', 'activities.manage'],
  },
  customer: {
    name: 'Customer',
    description: 'Restricted customer portal',
    permissions: ['portal.customer', 'tickets.create'],
  },
};

/** Roles a partner company administrator may grant to their own staff. */
export const PARTNER_GRANTABLE_ROLES = ['technician', 'service_technician'];
