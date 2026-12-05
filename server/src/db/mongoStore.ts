import fs from 'node:fs';
import zlib from 'node:zlib';
import { Binary, MongoClient } from 'mongodb';
import {
  DB_PATH,
  closeDb,
  createConsistentSnapshotBytes,
  getDb,
  getDirtyVersion,
  queryAll,
} from './connection.js';

const SNAPSHOT_DOC_ID = 'hira_agro_primary';

let client: MongoClient | null = null;
let lastFlushedVersion = -1;
let lastSyncedAt: string | null = null;
let lastError: string | null = null;
let inFlightFlush: Promise<void> | null = null;

export function getMongoUri(): string {
  return (process.env.MONGODB_URI || '').trim();
}

export function getMongoDbName(): string {
  return (process.env.MONGODB_DB_NAME || 'hira_agro_erp').trim();
}

export function isMongoConfigured(): boolean {
  return getMongoUri().length > 0;
}

export function getLastFlushedVersion(): number {
  return lastFlushedVersion;
}

export function getStorageStatus() {
  return {
    engine: isMongoConfigured() ? ('MONGODB_ATLAS' as const) : ('LOCAL_SQLITE' as const),
    configured: isMongoConfigured(),
    connected: Boolean(client),
    dbName: isMongoConfigured() ? getMongoDbName() : 'ricemill.sqlite',
    lastSyncedAt,
    lastError,
  };
}

export function exportGzipSnapshot(): Buffer {
  const raw = createConsistentSnapshotBytes();
  return zlib.gzipSync(raw);
}

export function restoreFromGzipSnapshot(gzBytes: Buffer) {
  const raw = zlib.gunzipSync(gzBytes);
  closeDb();
  for (const p of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
    }
  }
  fs.writeFileSync(DB_PATH, raw);
  // Re-open immediately to ensure valid WAL state
  getDb();
}

async function getMongoClient(): Promise<MongoClient> {
  if (client) return client;
  const uri = getMongoUri();
  client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 8000,
    maxPoolSize: 5,
  });
  await client.connect();
  return client;
}

export async function closeMongoClient() {
  if (client) {
    try {
      await client.close();
    } catch {
      // ignore close errors
    }
    client = null;
  }
}

export async function restoreDatabaseFromMongo(): Promise<{ restored: boolean; updatedAt?: string }> {
  if (!isMongoConfigured()) {
    return { restored: false };
  }
  try {
    const mc = await getMongoClient();
    const mdb = mc.db(getMongoDbName());
    const snap = await mdb.collection<any>('erp_snapshots').findOne({ _id: SNAPSHOT_DOC_ID });
    if (snap?.dataGzip) {
      const buf = Buffer.isBuffer(snap.dataGzip)
        ? snap.dataGzip
        : Buffer.from(snap.dataGzip.buffer ?? snap.dataGzip);
      restoreFromGzipSnapshot(buf);
      lastFlushedVersion = getDirtyVersion();
      lastSyncedAt = snap.updatedAt || new Date().toISOString();
      lastError = null;
      console.log(`[MongoDB Atlas] Restored ERP database snapshot from ${lastSyncedAt} (${buf.length} bytes gz).`);
      return { restored: true, updatedAt: snap.updatedAt };
    }
    lastError = null;
    console.log('[MongoDB Atlas] Connected cleanly — no prior snapshot found, starting fresh cluster state.');
    return { restored: false };
  } catch (err: any) {
    lastError = err?.message || 'Failed to restore from MongoDB Atlas';
    console.error('[MongoDB Atlas] Restore warning:', lastError);
    return { restored: false };
  }
}

const MIRROR_TABLES: Array<{ table: string; scrub?: string[] }> = [
  { table: 'businesses', scrub: ['smtp_pass_enc'] },
  { table: 'users', scrub: ['password_hash', 'totp_secret_enc', 'totp_backup_codes_json'] },
  { table: 'suppliers' },
  { table: 'customers' },
  { table: 'warehouses' },
  { table: 'products' },
  { table: 'inbound_lots' },
  { table: 'bags' },
  { table: 'production_batches' },
  { table: 'sales_documents' },
  { table: 'purchase_documents' },
  { table: 'expenses' },
  { table: 'payments_receipts' },
];

async function syncMirrorCollections(mc: MongoClient) {
  const mdb = mc.db(getMongoDbName());
  for (const cfg of MIRROR_TABLES) {
    try {
      const rows = queryAll<Record<string, any>>(`SELECT * FROM ${cfg.table}`);
      const col = mdb.collection<any>(cfg.table);
      const ids = rows.map((r) => String(r.id));
      if (rows.length > 0) {
        const ops = rows.map((row) => {
          const clean: Record<string, any> = { ...row, _id: String(row.id) };
          for (const secretKey of cfg.scrub || []) {
            delete clean[secretKey];
          }
          return {
            replaceOne: {
              filter: { _id: clean._id },
              replacement: clean,
              upsert: true,
            },
          };
        });
        await col.bulkWrite(ops, { ordered: false });
      }
      await col.deleteMany({ _id: { $nin: ids } });
    } catch {
      // Non-fatal: authoritative state is always inside erp_snapshots
    }
  }
}

export async function flushDatabaseToMongo(force = false): Promise<void> {
  if (!isMongoConfigured()) return;
  const targetVersion = getDirtyVersion();
  if (!force && targetVersion === lastFlushedVersion) return;

  if (inFlightFlush) {
    await inFlightFlush;
    if (!force && getDirtyVersion() === lastFlushedVersion) return;
  }

  const runFlush = async () => {
    try {
      const mc = await getMongoClient();
      const mdb = mc.db(getMongoDbName());
      const currentVersion = getDirtyVersion();
      const gz = exportGzipSnapshot();
      const now = new Date().toISOString();

      await mdb.collection<any>('erp_snapshots').updateOne(
        { _id: SNAPSHOT_DOC_ID },
        {
          $set: {
            updatedAt: now,
            version: currentVersion,
            sizeBytes: gz.length,
            dataGzip: new Binary(gz),
          },
        },
        { upsert: true }
      );

      await syncMirrorCollections(mc);

      lastFlushedVersion = currentVersion;
      lastSyncedAt = now;
      lastError = null;
    } catch (err: any) {
      lastError = err?.message || 'MongoDB Atlas sync failed';
      console.error('[MongoDB Atlas] Flush warning:', lastError);
    } finally {
      inFlightFlush = null;
    }
  };

  inFlightFlush = runFlush();
  await inFlightFlush;
}
