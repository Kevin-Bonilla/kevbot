import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CounterService } from '../../src/services/counter.service';
import { closeDatabase } from '../../src/services/database.service';

/**
 * Tests for the persistent Oopsie counter behind `/oopsie` and
 * `/oopsiecounter`.
 *
 * Each test gets its own temp data dir via KEVBOT_DATA_DIR, so the real
 * data/counter.json and data/kevbot.db — shared with the running bot — are
 * never read or written. That isolation is why the service resolves its path
 * per call instead of caching it at import time.
 */

let tempDir: string;
const originalDataDir = process.env.KEVBOT_DATA_DIR;
const originalLogFile = process.env.LOG_FILE;

function withRawDb<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path.join(tempDir, 'kevbot.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function seedDb(count: number): void {
  withRawDb((db) => {
    db.exec(
      `CREATE TABLE IF NOT EXISTS oopsie_counter (
        id    INTEGER PRIMARY KEY CHECK (id = 1),
        count INTEGER NOT NULL CHECK (count >= 0)
      )`
    );
    db.prepare(
      `INSERT INTO oopsie_counter (id, count) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET count = excluded.count`
    ).run(count);
  });
}

function readDbCount(): number {
  return withRawDb(
    (db) =>
      (db.prepare('SELECT count FROM oopsie_counter WHERE id = 1').get() as {
        count: number;
      }).count
  );
}

function writeLegacyCounter(raw: string): void {
  fs.writeFileSync(path.join(tempDir, 'counter.json'), raw);
}

function snapshot(file: string): string | null {
  return fs.existsSync(file) ? fs.readFileSync(file, 'base64') : null;
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kevbot-counter-'));
  process.env.KEVBOT_DATA_DIR = tempDir;
  process.env.LOG_FILE = path.join(tempDir, 'kevbot.log');
});

afterEach(() => {
  closeDatabase();
  if (originalDataDir === undefined) delete process.env.KEVBOT_DATA_DIR;
  else process.env.KEVBOT_DATA_DIR = originalDataDir;
  if (originalLogFile === undefined) delete process.env.LOG_FILE;
  else process.env.LOG_FILE = originalLogFile;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('getCount', () => {
  it('returns the persisted value', () => {
    seedDb(7);
    expect(CounterService.getCount()).toBe(7);
  });

  it('returns 0 for a fresh database', () => {
    expect(CounterService.getCount()).toBe(0);
  });
});

describe('increment', () => {
  it('returns the new value and persists it', () => {
    seedDb(4);
    expect(CounterService.increment()).toBe(5);
    expect(readDbCount()).toBe(5);
  });

  it('accumulates across successive calls', () => {
    seedDb(0);
    expect(CounterService.increment()).toBe(1);
    expect(CounterService.increment()).toBe(2);
    expect(CounterService.increment()).toBe(3);
    expect(readDbCount()).toBe(3);
  });

  it('is visible to getCount immediately after', () => {
    seedDb(10);
    CounterService.increment();
    expect(CounterService.getCount()).toBe(11);
  });

  it('reads fresh state rather than a cached copy', () => {
    // The regression this guards: an earlier version cached the count in a
    // static field, so an external write (a second process, a manual edit) was
    // invisible and the next increment silently overwrote it.
    seedDb(1);
    expect(CounterService.getCount()).toBe(1);

    withRawDb((db) =>
      db.prepare('UPDATE oopsie_counter SET count = ? WHERE id = 1').run(99)
    );

    expect(CounterService.getCount()).toBe(99);
    expect(CounterService.increment()).toBe(100);
    expect(readDbCount()).toBe(100);
  });
});

describe('legacy counter.json migration', () => {
  it('seeds an empty database from counter.json once', () => {
    writeLegacyCounter(JSON.stringify({ count: 12 }, null, 2));
    expect(CounterService.getCount()).toBe(12);
    expect(readDbCount()).toBe(12);

    writeLegacyCounter(JSON.stringify({ count: 999 }));
    expect(CounterService.getCount()).toBe(12);

    fs.rmSync(path.join(tempDir, 'counter.json'));
    expect(CounterService.getCount()).toBe(12);
    expect(CounterService.increment()).toBe(13);
    expect(readDbCount()).toBe(13);
  });

  it('does not overwrite an existing database row from counter.json', () => {
    seedDb(5);
    writeLegacyCounter(JSON.stringify({ count: 99 }));
    expect(CounterService.getCount()).toBe(5);
  });

  it('migrates the legacy value before the first increment', () => {
    writeLegacyCounter(JSON.stringify({ count: 4 }));
    expect(CounterService.increment()).toBe(5);
    expect(CounterService.getCount()).toBe(5);
    expect(readDbCount()).toBe(5);
  });

  it('falls back to 0 when counter.json is malformed', () => {
    writeLegacyCounter('{ not json');
    expect(CounterService.getCount()).toBe(0);
    expect(readDbCount()).toBe(0);
  });

  it('falls back to 0 when counter.json has an invalid count', () => {
    writeLegacyCounter(JSON.stringify({ count: -3 }));
    expect(CounterService.getCount()).toBe(0);
  });

  it('falls back to 0 when counter.json cannot be read', () => {
    fs.mkdirSync(path.join(tempDir, 'counter.json'));
    expect(CounterService.getCount()).toBe(0);
  });
});

describe('closeDatabase', () => {
  it('releases the handle without losing the stored count', () => {
    expect(CounterService.increment()).toBe(1);
    expect(CounterService.increment()).toBe(2);

    closeDatabase();

    expect(CounterService.getCount()).toBe(2);
  });
});

describe('isolation', () => {
  it('does not touch the real data/counter.json or data/kevbot.db', () => {
    // Guards the reason KEVBOT_DATA_DIR exists at all: without it these tests
    // would read or rewrite state the live bot is using.
    const realJson = path.resolve(__dirname, '../../data/counter.json');
    const realDb = path.resolve(__dirname, '../../data/kevbot.db');
    const jsonBefore = snapshot(realJson);
    const dbBefore = snapshot(realDb);

    writeLegacyCounter(JSON.stringify({ count: 0 }));
    CounterService.increment();
    CounterService.increment();
    CounterService.getCount();

    expect(snapshot(realJson)).toBe(jsonBefore);
    expect(snapshot(realDb)).toBe(dbBefore);
  });
});
