import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { one } from '../db/pool.js';
import type { Ctx } from './ctx.js';
import { sha256 } from './crypto.js';
import { badRequest } from './errors.js';

/** Storage driver abstraction. Local private disk is implemented; cloud drivers plug in here. */
export interface StorageDriver {
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
}

class LocalDriver implements StorageDriver {
  constructor(private root: string) {}
  private resolve(key: string) {
    const p = path.resolve(this.root, key);
    if (!p.startsWith(this.root + path.sep)) throw new Error('Invalid storage key');
    return p;
  }
  async put(key: string, data: Buffer) {
    const p = this.resolve(key);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, data, { mode: 0o600 });
  }
  async get(key: string) {
    return readFile(this.resolve(key));
  }
}

export const storage: StorageDriver = new LocalDriver(config.storageDir);

const ALLOWED_MIME = new Set([
  'application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/gif', 'video/mp4', 'video/quicktime',
  'text/csv', 'text/plain', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/msword', 'application/vnd.ms-excel',
  'application/dwg', 'image/vnd.dwg', 'application/octet-stream',
]);

export interface StoredFile {
  id: string;
  storage_key: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
}

export async function saveFile(ctx: Ctx, data: Buffer, filename: string, mime: string): Promise<StoredFile> {
  if (!ALLOWED_MIME.has(mime)) throw badRequest(`File type ${mime} is not allowed`);
  if (data.length > config.maxUploadBytes) throw badRequest('File too large');
  const id = randomUUID();
  const now = new Date();
  const ext = path.extname(filename).replace(/[^.\w]/g, '').slice(0, 10);
  const key = `${ctx.actor.orgId}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${id}${ext}`;
  await storage.put(key, data);
  // Inserted without RETURNING (partner/customer read policies), then re-read.
  await ctx.db.query(
    `INSERT INTO files (id, org_id, storage_key, filename, mime_type, size_bytes, sha256, uploaded_by, partner_id, customer_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, ctx.actor.orgId, key, filename.slice(0, 250), mime, data.length, sha256(data), ctx.actor.userId, ctx.actor.partnerId, ctx.actor.customerId],
  );
  return one<StoredFile>(ctx.db, 'SELECT id, storage_key, filename, mime_type, size_bytes, sha256 FROM files WHERE id = $1', [id]);
}
