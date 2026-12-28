import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * The bot's single SQLite database, `data/kevbot.db`.
 *
 * The death counters, the single Oopsie counter, and the Wordle reminder
 * subscriptions/runs live here. The database uses Node's built-in `node:sqlite`
 * (unflagged since Node 22.13, still marked experimental) so there is no native
 * module to compile in the alpine image and no database server to run on the
 * host. One file lives on
 * the same volume as the rest of the bot's state.
 *
 * The data directory is overridable (KEVBOT_DATA_DIR) for the same reason as
 * in purge-users.service.ts: tests must be able to point at a temp dir instead
 * of the real data/kevbot.db that the running bot writes. The path is resolved
 * per call rather than at import time so a test can set the env var in
 * beforeEach and get a clean database per case.
 */

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS death_counters (
    key        TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    deaths     INTEGER NOT NULL CHECK (deaths >= 0),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS oopsie_counter (
    id    INTEGER PRIMARY KEY CHECK (id = 1),
    count INTEGER NOT NULL CHECK (count >= 0)
  );

  CREATE TABLE IF NOT EXISTS wordle_reminder_subscribers (
    user_id    TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS wordle_reminder_runs (
    day            TEXT NOT NULL,
    slot           TEXT NOT NULL,
    sent_at        TEXT NOT NULL,
    reminded_count INTEGER NOT NULL CHECK (reminded_count >= 0),
    PRIMARY KEY (day, slot)
  );
`;

// One connection, reopened when KEVBOT_DATA_DIR changes (tests do this per
// case). Opening per call would also work, but this keeps the schema check to
// once per database and avoids an open/close on every leaderboard refresh.
let db: DatabaseSync | null = null;
let openPath: string | null = null;

/** Resolves the data directory for the current call (KEVBOT_DATA_DIR override). */
export function getDataDir(): string {
  return process.env.KEVBOT_DATA_DIR
    ? path.resolve(process.env.KEVBOT_DATA_DIR)
    : path.resolve(__dirname, '../../data');
}

const dbPath = (): string => path.join(getDataDir(), 'kevbot.db');

export function getDatabase(): DatabaseSync {
  const file = dbPath();
  if (db?.isOpen && openPath === file) return db;

  closeDatabase();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const opened = new DatabaseSync(file);
  try {
    // Wait for another connection's write lock instead of failing immediately
    // with SQLITE_BUSY. The PRAGMA works on every Node version; the constructor
    // `timeout` option only arrived in Node 22.16.
    opened.exec('PRAGMA busy_timeout = 5000');
    opened.exec(SCHEMA);
  } catch (err) {
    // Never cache a connection whose schema was not established.
    opened.close();
    throw err;
  }
  db = opened;
  openPath = file;
  return db;
}

/** Releases the SQLite handle (tests and clean shutdown). */
export function closeDatabase(): void {
  if (!db) return;
  try {
    if (db.isOpen) db.close();
  } catch {
    // Already closed (or a close that failed); the next getDatabase() reopens.
  }
  db = null;
  openPath = null;
}

export function withImmediateTransaction<T>(work: (connection: DatabaseSync) => T): T {
  const connection = getDatabase();
  connection.exec('BEGIN IMMEDIATE');
  try {
    const result = work(connection);
    connection.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      connection.exec('ROLLBACK');
    } catch {
      closeDatabase();
    }
    throw err;
  }
}
