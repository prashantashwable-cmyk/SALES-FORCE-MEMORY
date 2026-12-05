import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { bootstrapOrganization } from '../src/bootstrap.js';
import { getAdminPool } from '../src/db/pool.js';
import { login, type Api } from '../src/seed/lifecycle.js';

export const PASSWORD = 'Str0ng!Passw0rd#2026';

let counter = 0;
/** Creates an isolated organization with a super admin; returns the app and an admin API client. */
export async function newOrg(app: FastifyInstance, code = `T${Date.now().toString(36)}${counter++}`): Promise<{ orgId: string; admin: Api; code: string }> {
  const client = await getAdminPool().connect();
  try {
    const email = `admin.${code.toLowerCase()}@test.aiec.example`;
    const { orgId } = await bootstrapOrganization(client, { code, name: `Test Org ${code}`, adminEmail: email, adminName: 'Test Admin', adminPassword: PASSWORD });
    return { orgId, admin: await login(app, email, PASSWORD, 'Super admin'), code };
  } finally {
    client.release();
  }
}

export async function testApp() {
  return buildApp({ logger: false });
}
