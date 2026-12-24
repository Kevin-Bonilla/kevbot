import { getDatabase, withImmediateTransaction } from './database.service';
import { log } from '../logging/logger';

/**
 * Persistent per-character death counters, backed by SQLite.
 *
 * Both this and the single-number Oopsie counter (counter.service.ts) live in
 * the shared database owned by database.service.ts. Death counters need
 * case-insensitive lookups, an ordered leaderboard, and an increment that
 * cannot lose a write; those are one-line SQL statements, where JSON would
 * need hand-rolled read-modify-write code.
 *
 * The database uses Node's built-in `node:sqlite` (unflagged since Node
 * 22.13, still marked experimental) so there is no native module to compile in
 * the alpine image and no database server to run on the host. One file,
 * `data/kevbot.db`, lives on the same volume as the rest of the bot's state.
 *
 * The data directory is overridable (KEVBOT_DATA_DIR); database.service.ts
 * resolves it per call rather than at import time so a test can set the env
 * var in beforeEach and get a clean database per case.
 */

/** Discord string options max out at this, so the service enforces it too. */
export const MAX_NAME_LENGTH = 32;

export interface DeathCounter {
  name: string;
  deaths: number;
}

/** Outcome of undoing one death. */
export type DecrementResult =
  | { kind: 'not-found' }
  | { kind: 'decremented'; counter: DeathCounter }
  | { kind: 'removed'; name: string };

interface DeathCounterRow {
  name: string;
  deaths: number;
}

/**
 * Normalizes a character name into its storage key and display form.
 *
 * WoW character names are case-insensitive, and friends will type "matthew",
 * "Matthew", or " Matthew " for the same person. The key collapses all of
 * those onto one row; the display name keeps the casing from the most recent
 * call, which is what the replies show.
 *
 * @throws if the name is empty or longer than MAX_NAME_LENGTH.
 */
export function normalizeName(raw: string): { key: string; name: string } {
  const name = raw.trim().replace(/\s+/g, ' ');
  if (name.length === 0) {
    throw new Error('A character name is required.');
  }
  if (name.length > MAX_NAME_LENGTH) {
    throw new Error(`Character names must be ${MAX_NAME_LENGTH} characters or fewer.`);
  }
  return { key: name.toLowerCase(), name };
}

export class DeathCounterService {
  /**
   * Records one death, creating the character on first use.
   *
   * The whole operation is a single UPSERT with RETURNING: SQLite applies it
   * atomically, so two quick `/died` calls cannot lose an increment the way a
   * read-modify-write JSON file can.
   *
   * @returns the character's display name and new death total.
   */
  static increment(rawName: string): DeathCounter {
    const { key, name } = normalizeName(rawName);
    const now = new Date().toISOString();
    const row = getDatabase()
      .prepare(
        `INSERT INTO death_counters (key, name, deaths, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           name = excluded.name,
           deaths = death_counters.deaths + 1,
           updated_at = excluded.updated_at
         RETURNING name, deaths`
      )
      .get(key, name, now, now) as DeathCounterRow | undefined;

    // RETURNING on an INSERT ... ON CONFLICT always produces one row.
    if (!row) throw new Error(`Failed to record a death for ${name}.`);
    return row;
  }

  /** Removes one death, deleting the character when its last death is undone. */
  static decrement(rawName: string): DecrementResult {
    const { key } = normalizeName(rawName);

    const result = withImmediateTransaction<DecrementResult>((connection) => {
      const now = new Date().toISOString();
      const updated = connection
        .prepare(
          `UPDATE death_counters
              SET deaths = deaths - 1,
                  updated_at = ?
            WHERE key = ? AND deaths > 1
            RETURNING name, deaths`
        )
        .get(now, key) as DeathCounterRow | undefined;

      if (updated) return { kind: 'decremented', counter: updated };

      const removed = connection
        .prepare(
          `DELETE FROM death_counters
            WHERE key = ? AND deaths = 1
            RETURNING name`
        )
        .get(key) as { name: string } | undefined;

      return removed ? { kind: 'removed', name: removed.name } : { kind: 'not-found' };
    });

    if (result.kind === 'decremented') {
      log.info(
        `Death correction: ${result.counter.name} is back to ${result.counter.deaths} ` +
          `death${result.counter.deaths === 1 ? '' : 's'}.`
      );
    } else if (result.kind === 'removed') {
      log.info(`Death correction: ${result.name} removed from the counter at zero deaths.`);
    }
    return result;
  }

  /**
   * Looks up one character. Returns null for a name that was never recorded;
   * unlike increment(), a lookup must not create a zero-death row.
   */
  static get(rawName: string): DeathCounter | null {
    const { key } = normalizeName(rawName);
    const row = getDatabase()
      .prepare('SELECT name, deaths FROM death_counters WHERE key = ?')
      .get(key) as DeathCounterRow | undefined;
    return row ?? null;
  }

  /**
   * Every tracked character, most deaths first. Ties break on name so the
   * leaderboard order is stable between calls instead of SQLite's whim.
   */
  static list(): DeathCounter[] {
    return getDatabase()
      .prepare(
        `SELECT name, deaths
         FROM death_counters
         ORDER BY deaths DESC, name COLLATE NOCASE ASC`
      )
      .all() as unknown as DeathCounter[];
  }
}
