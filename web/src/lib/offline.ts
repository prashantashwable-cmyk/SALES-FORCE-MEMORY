/**
 * Offline queue for field work (IndexedDB). Requests carry a client_ref so the server treats
 * replays idempotently. Photos are stored as blobs and uploaded before their evidence record.
 */
import { api, uploadFile } from './api';

export interface QueuedItem {
  id: string;
  createdAt: number;
  label: string;
  method: 'POST' | 'PUT';
  url: string;
  body: Record<string, any>;
  /** If present, uploaded first and its file id written into body.file_id */
  blob?: Blob;
  filename?: string;
  attempts: number;
  lastError?: string;
}

const DB = 'aiec-offline';
const STORE = 'queue';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const r = fn(t.objectStore(STORE));
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export const listQueue = () => tx<QueuedItem[]>('readonly', (s) => s.getAll() as IDBRequest<QueuedItem[]>).then((l) => l.sort((a, b) => a.createdAt - b.createdAt));
const save = (item: QueuedItem) => tx('readwrite', (s) => s.put(item));
const remove = (id: string) => tx('readwrite', (s) => s.delete(id));

function notifyChange() { window.dispatchEvent(new CustomEvent('aiec:queue')); }

export async function enqueue(item: Omit<QueuedItem, 'id' | 'createdAt' | 'attempts'>) {
  const id = crypto.randomUUID();
  await save({ ...item, id, createdAt: Date.now(), attempts: 0, body: { client_ref: id, ...item.body } });
  notifyChange();
  return id;
}

/** Sends now if online; otherwise (or on network failure) queues for later sync. */
export async function sendOrQueue(item: Omit<QueuedItem, 'id' | 'createdAt' | 'attempts'>): Promise<'sent' | 'queued'> {
  const ref = crypto.randomUUID();
  const withRef = { ...item, body: { client_ref: ref, ...item.body } };
  if (navigator.onLine) {
    try {
      await deliver({ ...withRef, id: ref, createdAt: Date.now(), attempts: 0 });
      return 'sent';
    } catch (e: any) {
      if (e?.status) throw e; // a real server answer (validation, rule) — surface it, don't queue
    }
  }
  await save({ ...withRef, id: ref, createdAt: Date.now(), attempts: 0 });
  notifyChange();
  return 'queued';
}

async function deliver(item: QueuedItem) {
  const body = { ...item.body };
  if (item.blob) {
    const f = await uploadFile(item.blob, item.filename ?? 'photo.jpg');
    body.file_id = f.id;
  }
  await api(item.method, item.url, body);
}

let syncing = false;
/** Replays queued items in order. Server-rejected items are kept with the error for the user to review. */
export async function syncQueue(): Promise<{ sent: number; failed: number }> {
  if (syncing || !navigator.onLine) return { sent: 0, failed: 0 };
  syncing = true;
  let sent = 0, failed = 0;
  try {
    for (const item of await listQueue()) {
      try {
        await deliver(item);
        await remove(item.id);
        sent++;
      } catch (e: any) {
        if (!e?.status) break; // still offline
        failed++;
        await save({ ...item, attempts: item.attempts + 1, lastError: e.message });
      }
    }
  } finally {
    syncing = false;
    notifyChange();
  }
  return { sent, failed };
}

export async function discard(id: string) { await remove(id); notifyChange(); }

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => { void syncQueue(); });
}
