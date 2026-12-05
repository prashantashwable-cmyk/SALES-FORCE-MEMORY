import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { closePools } from '../src/db/pool.js';
import { runLifecycle } from '../src/seed/lifecycle.js';
import { newOrg, PASSWORD, testApp } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => { app = await testApp(); });
afterAll(async () => { await app.close(); await closePools(); });

describe('end-to-end business lifecycle (21 steps through the HTTP API)', () => {
  it('runs lead → quotation → partner → project → installation → payment → commission → asset → AMC → service', async () => {
    const { admin } = await newOrg(app);
    const steps: string[] = [];
    const { ids } = await runLifecycle(app, { admin }, {
      password: PASSWORD, tag: 'e2e', liftCount: 1,
      customer: { name: 'Skyline Developers', mobile: '+919876543210', email: 'projects@skyline.example', city: 'Navi Mumbai', state: 'Maharashtra', building: 'Skyline Heights' },
      log: (s) => steps.push(s),
    });
    console.log(steps.join('\n'));
    expect(steps.filter((s) => /^\d+\./.test(s)).length).toBe(21);
    for (const k of ['lead', 'opportunity', 'customer', 'quotation', 'project', 'partner', 'asset', 'amc', 'ticket']) expect(ids[k]).toBeTruthy();
  }, 240000);
});
