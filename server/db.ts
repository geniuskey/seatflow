import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  settings TEXT NOT NULL,
  data_rev INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  emp_no TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  dept TEXT NOT NULL DEFAULT '',
  kind_input TEXT NOT NULL DEFAULT '',
  cur_building TEXT NOT NULL DEFAULT '',
  cur_floor TEXT NOT NULL DEFAULT '',
  cur_zone TEXT NOT NULL DEFAULT '',
  cur_number TEXT NOT NULL DEFAULT '',
  new_building TEXT NOT NULL DEFAULT '',
  new_floor TEXT NOT NULL DEFAULT '',
  new_zone TEXT NOT NULL DEFAULT '',
  new_number TEXT NOT NULL DEFAULT '',
  unavailable_text TEXT NOT NULL DEFAULT '',
  mandatory_text TEXT NOT NULL DEFAULT '',
  staging_pref TEXT NOT NULL DEFAULT 'auto',
  note TEXT NOT NULL DEFAULT '',
  row_no INTEGER,
  token TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS employees_project ON employees(project_id);
CREATE TABLE IF NOT EXISTS staging_areas (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  building TEXT NOT NULL DEFAULT '',
  floor TEXT NOT NULL DEFAULT '',
  zone TEXT NOT NULL DEFAULT '',
  capacity INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS resources (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  building TEXT NOT NULL DEFAULT '',
  applies_to TEXT NOT NULL DEFAULT 'cross_floor',
  capacity INTEGER NOT NULL DEFAULT 1,
  windows TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS empty_seats (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  building TEXT NOT NULL,
  floor TEXT NOT NULL,
  zone TEXT NOT NULL,
  number TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS empty_seats_project ON empty_seats(project_id);
CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  kind TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  base_plan_id INTEGER,
  input_rev INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS plans_project ON plans(project_id, status);
CREATE TABLE IF NOT EXISTS progress (
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  employee_id INTEGER PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE,
  vacated_at INTEGER,
  vacated_by TEXT,
  moved_in_at INTEGER,
  moved_in_by TEXT,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS progress_project ON progress(project_id);
CREATE TABLE IF NOT EXISTS progress_log (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  employee_id INTEGER NOT NULL,
  field TEXT NOT NULL,
  value INTEGER,
  actor TEXT NOT NULL,
  at INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS progress_log_emp ON progress_log(employee_id);
CREATE TABLE IF NOT EXISTS floor_plans (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  building TEXT NOT NULL,
  floor TEXT NOT NULL,
  doc TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 1,
  bg_mime TEXT,
  bg_data BLOB,
  bg_rev INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS floor_plans_project ON floor_plans(project_id);
`;

export type Db = DatabaseSync;

export function openDb(file: string): Db {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return db;
}

export function tx<T>(db: Db, fn: () => T): T {
  // 이미 트랜잭션 안이면 그 트랜잭션에 묶는다
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
