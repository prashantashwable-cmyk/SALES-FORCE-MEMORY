import { createHash } from 'node:crypto';
import path from 'node:path';

function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing required environment variable ${name}`);
  }
  return v;
}

const nodeEnv = process.env.NODE_ENV ?? 'development';
const isProd = nodeEnv === 'production';

function secret(name: string, devDefault: string): string {
  const v = process.env[name];
  if (v) return v;
  if (isProd) throw new Error(`${name} must be set in production`);
  return devDefault;
}

const appSecret = secret('APP_SECRET', 'dev-only-app-secret-change-me');

export const config = {
  nodeEnv,
  isProd,
  port: Number(env('PORT', '4000')),
  host: env('HOST', '0.0.0.0'),
  databaseUrl: env('DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/aiec'),
  databaseAdminUrl: process.env.DATABASE_ADMIN_URL || env('DATABASE_URL', 'postgres://postgres:postgres@localhost:5432/aiec'),
  appRole: env('DATABASE_APP_ROLE', 'aiec_app'),
  appSecret,
  // 32-byte key for AES-256-GCM (secrets at rest: bank details, MFA seeds, integration credentials)
  encryptionKey: createHash('sha256').update(secret('ENCRYPTION_KEY', 'dev-only-encryption-key')).digest(),
  storageDir: path.resolve(env('STORAGE_DIR', './storage')),
  maxUploadBytes: Number(env('MAX_UPLOAD_MB', '25')) * 1024 * 1024,
  sessionTtlHours: Number(env('SESSION_TTL_HOURS', '12')),
  signedUrlTtlSeconds: Number(env('SIGNED_URL_TTL_SECONDS', '300')),
  cookieSecure: env('COOKIE_SECURE', isProd ? 'true' : 'false') === 'true',
  publicUrl: env('PUBLIC_URL', 'http://localhost:5173'),
  jobsEnabled: env('JOBS_ENABLED', 'true') === 'true',
  jobsIntervalMs: Number(env('JOBS_INTERVAL_MS', '15000')),
  webDistDir: path.resolve(env('WEB_DIST_DIR', '../web/dist')),
  rateLimitPerMinute: Number(env('RATE_LIMIT_PER_MINUTE', '600')),
  loginRateLimitPerMinute: Number(env('LOGIN_RATE_LIMIT_PER_MINUTE', '10')),
  logLevel: env('LOG_LEVEL', isProd ? 'info' : 'warn'),
};

export type Config = typeof config;
