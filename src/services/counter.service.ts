import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getDataDir, getDatabase } from './database.service';
import { log } from '../logging/logger';

/**
 * The single Matthew Oopsie counter, stored in `data/kevbot.db`.
 *
 * The count is one row (`id = 1`), which makes the single-counter invariant a
 * schema constraint rather than an application convention. Increment is one
 * UPSERT with RETURNING, so concurrent calls cannot lose writes the way a JSON
 * read-modify-write could.
 *
 * Older installs kept the count in `data/counter.json`. The first call against
 * a database with no oopsie_counter row seeds it once from that file if it
 * parses to a non-negative integer, otherwise from 0. A malformed or unreadable
 * file logs a warning and falls back to 0 instead of crashing. INSERT OR IGNORE
 * settles a first-run race, and after the row exists counter.json is never read
 * again. The tracked `data/counter.json` stays in git so existing hosts have
 * something to migrate from. As with the death counters, the data directory is
 * resolved per call so tests can point KEVBOT_DATA_DIR at a temp dir.
 */

const LEGACY_COUNTER_FILE = 'counter.json';

function readLegacyCount(legacyPath: string): number {
  let raw: string;
  try {
    raw = fs.readFileSync(legacyPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    log.warn('Legacy Oopsie counter file could not be read; starting from 0', {
      path: legacyPath,
      err,
    });
    return 0;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    const count =
      parsed !== null && typeof parsed === 'object'
        ? (parsed as { count?: unknown }).count
        : undefined;
    if (typeof count === 'number' && Number.isInteger(count) && count >= 0) {
      return count;
    }
  } catch (err) {
    log.warn('Legacy Oopsie counter file is not valid JSON; starting from 0', {
      path: legacyPath,
      err,
    });
    return 0;
  }

  log.warn('Legacy Oopsie counter file has an invalid count; starting from 0', {
    path: legacyPath,
  });
  return 0;
}

function ensureOopsiesRow(connection: DatabaseSync): void {
  const existing = connection
    .prepare('SELECT 1 AS present FROM oopsie_counter WHERE id = 1')
    .get();
  if (existing) return;

  const seed = readLegacyCount(path.join(getDataDir(), LEGACY_COUNTER_FILE));
  // INSERT OR IGNORE keeps a race between two first-time callers safe:
  // whichever inserts first wins and the other keeps the stored row.
  connection
    .prepare('INSERT OR IGNORE INTO oopsie_counter (id, count) VALUES (1, ?)')
    .run(seed);
}

export class CounterService {
  /**
   * Retrieves the current value of the counter.
   * @returns {number} The current counter value.
   */
  static getCount(): number {
    const connection = getDatabase();
    ensureOopsiesRow(connection);
    const row = connection
      .prepare('SELECT count FROM oopsie_counter WHERE id = 1')
      .get() as { count: number } | undefined;
    if (!row) throw new Error('Oopsie counter row missing after initialization.');
    return row.count;
  }

  /**
   * Increments the counter value and returns the new total. The increment is a
   * single atomic SQL statement, so two quick `/oopsie` calls cannot lose an
   * increment and nothing is cached between calls.
   *
   * @returns {number} The newly incremented counter value.
   */
  static increment(): number {
    const connection = getDatabase();
    ensureOopsiesRow(connection);
    const row = connection
      .prepare(
        `INSERT INTO oopsie_counter (id, count)
         VALUES (1, 1)
         ON CONFLICT(id) DO UPDATE SET count = oopsie_counter.count + 1
         RETURNING count`
      )
      .get() as { count: number } | undefined;
    if (!row) throw new Error('Failed to increment the Oopsie counter.');
    return row.count;
  }
}
