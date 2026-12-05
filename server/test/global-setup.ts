import pg from 'pg';
import { runMigrations } from '../src/db/migrate.js';

/** Creates a fresh throw-away test database and applies every migration. */
export default async function setup() {
  const base = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
  const dbName = process.env.TEST_DATABASE_NAME ?? 'aiec_test';
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
  await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(dbName)}`);
  await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(dbName)}`);
  await admin.end();
  const url = new URL(base);
  url.pathname = `/${dbName}`;
  process.env.DATABASE_URL = url.toString();
  await runMigrations(url.toString(), () => {});
}
