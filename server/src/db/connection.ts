import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA_DIR = process.env.RICE_MILL_DATA_DIR || path.resolve(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export const DB_PATH = process.env.RICE_MILL_DB_PATH || path.join(DATA_DIR, 'ricemill.sqlite');

let dbInstance: DatabaseSync | null = null;
let inTransaction = false;
let dirtyVersion = 0;

export function getDb(): DatabaseSync {
  if (!dbInstance) {
    const dir = path.dirname(DB_PATH);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    dbInstance = new DatabaseSync(DB_PATH);
    dbInstance.exec('PRAGMA journal_mode = WAL;');
    dbInstance.exec('PRAGMA foreign_keys = ON;');
    dbInstance.exec('PRAGMA busy_timeout = 5000;');
  }
  return dbInstance;
}

export function closeDb() {
  if (dbInstance) {
    try {
      dbInstance.close();
    } catch {
      // ignore close errors
    }
    dbInstance = null;
  }
  inTransaction = false;
}

export function getDirtyVersion(): number {
  return dirtyVersion;
}

export function markDbDirty() {
  dirtyVersion += 1;
}

/**
 * Produces a consistent single-file SQLite snapshot (including all WAL changes)
 * without interrupting open connections.
 */
export function createConsistentSnapshotBytes(): Buffer {
  const db = getDb();
  const tmpSnap = path.join(os.tmpdir(), `ricemill-snap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.sqlite`);
  const escaped = tmpSnap.replace(/'/g, "''");
  try {
    db.exec(`VACUUM INTO '${escaped}';`);
    return fs.readFileSync(tmpSnap);
  } finally {
    try {
      if (fs.existsSync(tmpSnap)) fs.unlinkSync(tmpSnap);
    } catch {
      // ignore temp cleanup failure
    }
  }
}

export function queryAll<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
  const stmt = getDb().prepare(sql);
  return stmt.all(...(params as any[])) as T[];
}

export function queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T | undefined {
  const stmt = getDb().prepare(sql);
  return stmt.get(...(params as any[])) as T | undefined;
}

export function execute(sql: string, params: unknown[] = []) {
  const stmt = getDb().prepare(sql);
  const res = stmt.run(...(params as any[]));
  dirtyVersion += 1;
  return res;
}

export function withTransaction<T>(fn: () => T): T {
  if (inTransaction) {
    return fn();
  }
  const db = getDb();
  inTransaction = true;
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    dirtyVersion += 1;
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore rollback errors if already rolled back
    }
    throw err;
  } finally {
    inTransaction = false;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}
