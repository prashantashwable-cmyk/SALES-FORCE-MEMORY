/**
 * Demo data seed. Creates a clearly-labelled DEMO organization (organizations.is_demo = true,
 * shown as a banner in the UI and on every PDF) and drives several projects through the real
 * API so every dashboard, report and record page shows data produced by the actual workflows.
 *
 *   npm run seed            (uses DATABASE_URL; refuses if the demo org already exists)
 *   SEED_PASSWORD=...       password for every demo account (default below — change it)
 */
import './seed-env.js';
import { buildApp } from '../app.js';
import { bootstrapOrganization } from '../bootstrap.js';
import { closePools, getAdminPool } from '../db/pool.js';
import { runSweeps } from '../jobs/scheduler.js';
import { login, runLifecycle, type LifecycleUsers } from './lifecycle.js';

const PASSWORD = process.env.SEED_PASSWORD ?? 'Demo@AIEC-2026!';
const ORG_CODE = process.env.SEED_ORG_CODE ?? 'AIECDEMO';
const ADMIN_EMAIL = 'admin@demo.aiec.example';


async function main() {
  const pool = getAdminPool();
  const exists = await pool.query('SELECT id FROM organizations WHERE code = $1', [ORG_CODE]);
  if (exists.rowCount) {
    console.log(`Demo organization ${ORG_CODE} already exists — nothing to do. Drop the database to reseed.`);
    return;
  }
  const client = await pool.connect();
  try {
    await bootstrapOrganization(client, { code: ORG_CODE, name: 'All India Elevators Company (Demo)', adminEmail: ADMIN_EMAIL, adminName: 'Demo Owner', adminPassword: PASSWORD, isDemo: true });
  } finally {
    client.release();
  }
  const app = await buildApp({ logger: false });
  const admin = await login(app, ADMIN_EMAIL, PASSWORD, 'Owner');
  const log = (s: string) => console.log(`  ${s}`);

  console.log('Project 1 — complete lifecycle (handover, AMC, service ticket)');
  const first = await runLifecycle(app, { admin }, {
    password: PASSWORD, tag: 'demo', liftCount: 2, log,
    customer: { name: 'Skyline Developers', mobile: '+919876543210', email: 'projects@skyline.example', city: 'Navi Mumbai', state: 'Maharashtra', building: 'Skyline Heights', lat: 19.033, lng: 73.0297 },
  });
  const users = first.users as LifecycleUsers;
  const partnerId = first.ids.partner;

  const scenarios: { label: string; stopAfter: number; customer: any }[] = [
    { label: 'Project 2 — installation in progress', stopAfter: 13, customer: { name: 'Green Valley Hospital Trust', mobile: '+919822011223', email: 'admin@greenvalley.example', city: 'Pune', state: 'Maharashtra', building: 'Green Valley Hospital', lat: 18.5204, lng: 73.8567 } },
    { label: 'Project 3 — awaiting booking advance', stopAfter: 9, customer: { name: 'Orchid Residency CHS', mobile: '+919833044556', email: 'secretary@orchid.example', city: 'Thane', state: 'Maharashtra', building: 'Orchid Residency', lat: 19.2183, lng: 72.9781 } },
    { label: 'Quotation issued, awaiting customer decision', stopAfter: 7, customer: { name: 'Lotus Business Park', mobile: '+919844077889', email: 'facilities@lotuspark.example', city: 'Mumbai', state: 'Maharashtra', building: 'Lotus Business Park', lat: 19.1136, lng: 72.8697 } },
    { label: 'Quotation pending approval', stopAfter: 5, customer: { name: 'Shree Ganesh Builders', mobile: '+919855001122', email: 'office@shreeganesh.example', city: 'Nashik', state: 'Maharashtra', building: 'Ganesh Towers', lat: 19.9975, lng: 73.7898 } },
    { label: 'Opportunity (converted lead)', stopAfter: 3, customer: { name: 'Sunrise Apartments', mobile: '+919866334455', email: 'sunrise@example.com', city: 'Nagpur', state: 'Maharashtra', building: 'Sunrise Apartments', lat: 21.1458, lng: 79.0882 } },
    { label: 'Qualified lead', stopAfter: 2, customer: { name: 'Meera Kapoor', mobile: '+919877665544', email: 'meera.k@example.com', city: 'Mumbai', state: 'Maharashtra', building: 'Kapoor Villa', lat: 19.0596, lng: 72.8295 } },
    { label: 'New lead', stopAfter: 1, customer: { name: 'Coastal Logistics', mobile: '+919888223344', email: 'ops@coastal.example', city: 'Panvel', state: 'Maharashtra', building: 'Coastal Warehouse 3', lat: 18.9894, lng: 73.1175 } },
  ];
  for (const [i, s] of scenarios.entries()) {
    console.log(s.label);
    await runLifecycle(app, { ...users, admin }, { password: PASSWORD, tag: `demo${i + 2}`, partnerId, stopAfter: s.stopAfter, customer: s.customer, log });
  }

  console.log('Running scheduled sweeps (SLA, reminders, PM horizon)');
  await runSweeps();
  await app.close();

  console.log(`\nDemo organization ${ORG_CODE} ready. Every account uses the password from SEED_PASSWORD (default shown in seed-cli.ts).`);
  console.log(`  Owner / super admin   ${ADMIN_EMAIL}`);
  for (const [role, label] of [['sales.executive', 'Sales executive'], ['sales.manager', 'Sales manager'], ['operations.manager', 'Operations / PM'], ['quality.inspector', 'Quality inspector'],
    ['finance.manager', 'Finance manager'], ['maintenance.manager', 'Maintenance manager'], ['service.technician', 'Service technician']]) {
    console.log(`  ${label.padEnd(21)} ${role}.demo@demo.aiec.example`);
  }
  console.log('  Partner admin         partner.admin@demo.aiec.example');
  console.log('  Partner technician    partner.tech@demo.aiec.example');
  console.log('  Customer              customer.demo@demo.aiec.example');
}

main()
  .then(() => closePools())
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error(err);
    await closePools();
    process.exit(1);
  });
