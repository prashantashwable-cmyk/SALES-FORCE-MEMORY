import pg from 'pg';
import { config } from '../config.js';

// numeric -> number (money values are numeric(14,2); safe within JS precision for this domain)
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
// int8 -> number (counts)
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
// date -> 'YYYY-MM-DD' string (avoid timezone shifts)
pg.types.setTypeParser(1082, (v) => v);

export type Queryable = Pick<pg.PoolClient, 'query'>;

let appPool: pg.Pool | null = null;
let adminPool: pg.Pool | null = null;

/** Runtime pool: every connection switches to the RLS-bound application role. */
export function getAppPool(): pg.Pool {
  if (!appPool) {
    appPool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
    appPool.on('connect', (client) => {
      client.query(`SET ROLE ${pg.escapeIdentifier(config.appRole)}`).catch((err) => {
        // eslint-disable-next-line no-console
        console.error('Failed to SET ROLE for application connection', err);
      });
    });
  }
  return appPool;
}

/** Admin pool: migrations, organization bootstrap and demo seeding only. */
export function getAdminPool(): pg.Pool {
  if (!adminPool) adminPool = new pg.Pool({ connectionString: config.databaseAdminUrl, max: 4 });
  return adminPool;
}

export async function closePools(): Promise<void> {
  await Promise.all([appPool?.end(), adminPool?.end()]);
  appPool = null;
  adminPool = null;
}

export async function rows<T = any>(db: Queryable, sql: string, params: unknown[] = []): Promise<T[]> {
  const res = await db.query(sql, params as any[]);
  return res.rows as T[];
}

export async function maybeOne<T = any>(db: Queryable, sql: string, params: unknown[] = []): Promise<T | null> {
  const res = await db.query(sql, params as any[]);
  return (res.rows[0] as T) ?? null;
}

export async function one<T = any>(db: Queryable, sql: string, params: unknown[] = []): Promise<T> {
  const res = await db.query(sql, params as any[]);
  if (!res.rows[0]) throw new Error('Expected a row but query returned none');
  return res.rows[0] as T;
}
