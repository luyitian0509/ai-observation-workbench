import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
export const ROOT_DIR = ROOT;
export const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT, 'data');
export const DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : path.join(DATA_DIR, 'app.db');

let db = null;

export function getDb() {
  if (db) return db;
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  const schema = fs.readFileSync(path.join(ROOT, 'src', 'schema.sql'), 'utf8');
  db.exec(schema);
  return db;
}

export function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

/** 简单事务包装：fn 内抛错则整体回滚 */
export function tx(fn) {
  const conn = getDb();
  conn.exec('BEGIN IMMEDIATE');
  try {
    const out = fn(conn);
    conn.exec('COMMIT');
    return out;
  } catch (err) {
    try { conn.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

export function resetDatabase() {
  const conn = getDb();
  const tables = [
    'audit_finding', 'audit_run', 'recovery_action', 'job', 'analysis', 'capture',
    'attempt', 'task', 'intent', 'asset', 'connector', 'metric_snapshot',
    'recovery_fixture', 'import_batch'
  ];
  conn.exec('PRAGMA foreign_keys = OFF;');
  for (const t of tables) conn.exec(`DELETE FROM ${t};`);
  conn.exec("DELETE FROM sqlite_sequence;");
  conn.exec('PRAGMA foreign_keys = ON;');
}
