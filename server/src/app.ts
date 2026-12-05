import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { config } from './config.js';
import { AppError, mapDbError } from './lib/errors.js';
import { createRouter } from './http/router.js';
import { authenticate, registerAuthRoutes } from './modules/auth.js';
import { registerAdminRoutes } from './modules/admin.js';
import { registerCrmRoutes } from './modules/crm.js';
import { registerOpportunityRoutes } from './modules/opportunities.js';
import { registerQuotationRoutes } from './modules/quotations.js';
import { registerApprovalRoutes } from './modules/approvals.js';
import { registerPartnerRoutes } from './modules/partners.js';
import { registerProjectRoutes } from './modules/projects.js';
import { registerInstallationRoutes } from './modules/installation.js';
import { registerFinanceRoutes } from './modules/finance.js';
import { registerCommissionRoutes } from './modules/commissions.js';
import { registerMaintenanceRoutes } from './modules/maintenance.js';
import { registerDocumentRoutes } from './modules/documents.js';
import { registerNotificationRoutes } from './modules/notifications.js';
import { registerWorkflowRoutes } from './modules/workflows.js';
import { registerDashboardRoutes } from './modules/dashboard.js';
import { registerReportRoutes } from './modules/reports.js';
import { registerSearchRoutes } from './modules/search.js';
import { registerIntegrationRoutes } from './modules/integrations.js';
import { registerPortalRoutes } from './modules/portal.js';

export async function buildApp(opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger === false ? false : { level: config.logLevel },
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'"],
        connectSrc: ["'self'"],
        workerSrc: ["'self'"],
        frameSrc: ["'self'"],
        objectSrc: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: config.maxUploadBytes, files: 10 } });
  await app.register(rateLimit, {
    max: config.rateLimitPerMinute,
    timeWindow: '1 minute',
    keyGenerator: (req) => req.ip,
  });

  // Keep the raw JSON body so inbound webhooks can verify provider signatures byte-for-byte.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as any).rawBody = body;
    if (!body) return done(null, {});
    try {
      done(null, JSON.parse(body as string));
    } catch {
      const err: any = new Error('Malformed JSON body');
      err.statusCode = 400;
      err.code = 'BAD_JSON';
      done(err, undefined);
    }
  });

  app.addHook('onRequest', async (req) => {
    await authenticate(req);
  });

  app.setErrorHandler((err, req, reply) => {
    const mapped = err instanceof AppError ? err : mapDbError(err);
    if (mapped) {
      return reply.status(mapped.status).send({ error: { code: mapped.code, message: mapped.message, details: mapped.details } });
    }
    const e = err as { statusCode?: number; message?: string; code?: string };
    if (e.statusCode && e.statusCode < 500) {
      return reply.status(e.statusCode).send({ error: { code: e.code ?? 'REQUEST_ERROR', message: e.message } });
    }
    req.log.error({ err }, 'Unhandled error');
    if (opts.logger === false && process.env.AIEC_LOG_ERRORS !== '0') console.error(`[500] ${req.method} ${req.url}`, err);
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'An unexpected error occurred. It has been logged.' } });
  });

  app.get('/api/health', async () => ({ status: 'ok', time: new Date().toISOString() }));

  const r = createRouter(app);
  registerAuthRoutes(app, r);
  registerAdminRoutes(r);
  registerCrmRoutes(app, r);
  registerOpportunityRoutes(r);
  registerQuotationRoutes(r);
  registerApprovalRoutes(r);
  registerPartnerRoutes(r);
  registerProjectRoutes(r);
  registerInstallationRoutes(app, r);
  registerFinanceRoutes(r);
  registerCommissionRoutes(r);
  registerMaintenanceRoutes(r);
  registerDocumentRoutes(app, r);
  registerNotificationRoutes(r);
  registerWorkflowRoutes(r);
  registerDashboardRoutes(r);
  registerReportRoutes(r);
  registerSearchRoutes(r);
  registerIntegrationRoutes(app, r);
  registerPortalRoutes(r);

  // Serve the built web app (SPA) when present.
  if (existsSync(config.webDistDir)) {
    // wildcard routing resolves files at request time, so a rebuilt dist is served without a restart.
    await app.register(fastifyStatic, { root: config.webDistDir, prefix: '/' });
    app.setNotFoundHandler((req, reply) => {
      const path = req.url.split('?')[0];
      // API routes and missing static files (anything with an extension) get a real 404, never the SPA shell.
      if (path.startsWith('/api/') || /\.[a-z0-9]+$/i.test(path)) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
      }
      return reply.header('cache-control', 'no-cache').sendFile('index.html');
    });
  }
  return app;
}
