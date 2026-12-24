import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DeathCounterService,
  MAX_NAME_LENGTH,
  normalizeName,
  type DeathCounter,
  type DecrementResult,
} from '../../src/services/death-counter.service';
import { closeDatabase } from '../../src/services/database.service';
import { log } from '../../src/logging/logger';

/**
 * Tests for the SQLite death counters.
 *
 * Each test gets its own temp data dir via KEVBOT_DATA_DIR, so the real
 * data/kevbot.db the live bot writes is never touched. That isolation is why
 * the service resolves its path per call instead of caching it at import time.
 */

let tempDir: string;
const originalDataDir = process.env.KEVBOT_DATA_DIR;
const originalLogFile = process.env.LOG_FILE;

const FIRST_TIME = '2026-03-01T12:00:00.000Z';
const SECOND_TIME = '2026-03-01T12:00:05.000Z';

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kevbot-death-'));
  process.env.KEVBOT_DATA_DIR = tempDir;
  process.env.LOG_FILE = path.join(tempDir, 'kevbot.log');
});

afterEach(() => {
  vi.useRealTimers();
  closeDatabase();
  if (originalDataDir === undefined) delete process.env.KEVBOT_DATA_DIR;
  else process.env.KEVBOT_DATA_DIR = originalDataDir;
  if (originalLogFile === undefined) delete process.env.LOG_FILE;
  else process.env.LOG_FILE = originalLogFile;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function withRawDb<T>(fn: (db: DatabaseSync) => T): T {
  const direct = new DatabaseSync(path.join(tempDir, 'kevbot.db'));
  try {
    return fn(direct);
  } finally {
    direct.close();
  }
}

interface RawTimestamps {
  key: string;
  created_at: string;
  updated_at: string;
}

function rawTimestamps(): RawTimestamps[] {
  return withRawDb(
    (db) =>
      db
        .prepare('SELECT key, created_at, updated_at FROM death_counters ORDER BY key')
        .all() as unknown as RawTimestamps[]
  );
}

function countRows(where = '1 = 1'): number {
  return withRawDb(
    (db) =>
      (
        db
          .prepare(`SELECT COUNT(*) AS count FROM death_counters WHERE ${where}`)
          .get() as { count: number }
      ).count
  );
}

const SERVICE_MODULE = path.resolve(__dirname, '../../src/services/death-counter.service.ts');

type CounterOperation = 'increment' | 'decrement';

interface CounterWorker<T> {
  ready: Promise<void>;
  result: Promise<T>;
}

function startCounterWorker<T>(operation: CounterOperation, name: string): CounterWorker<T> {
  const workerPath = path.join(tempDir, `worker-${randomUUID()}.mjs`);
  fs.writeFileSync(
    workerPath,
    [
      `import { DeathCounterService } from ${JSON.stringify(SERVICE_MODULE)};`,
      `process.send?.({ kind: 'ready' }, () => {`,
      `  const result = DeathCounterService.${operation}(${JSON.stringify(name)});`,
      `  process.send?.(result, () => process.disconnect());`,
      `});`,
    ].join('\n')
  );

  const child = fork(workerPath, [], {
    cwd: path.resolve(__dirname, '../..'),
    execArgv: ['--import', 'tsx'],
    env: {
      ...process.env,
      KEVBOT_DATA_DIR: tempDir,
      LOG_FILE: path.join(tempDir, 'kevbot.log'),
      LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });

  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
  });

  let readySettled = false;
  const ready = new Promise<void>((resolve, reject) => {
    child.on('message', (message) => {
      if ((message as { kind?: string }).kind === 'ready') {
        readySettled = true;
        resolve();
      }
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (!readySettled) {
        reject(new Error(`Worker exited before ready (${signal ?? code}): ${stderr}`));
      }
    });
  });

  let resultSettled = false;
  const result = new Promise<T>((resolve, reject) => {
    let readySeen = false;
    child.on('message', (message) => {
      if (!readySeen) {
        readySeen = true;
        return;
      }
      resultSettled = true;
      resolve(message as T);
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (!resultSettled) {
        reject(new Error(`Worker exited before returning a result (${signal ?? code}): ${stderr}`));
      }
    });
  });

  return { ready, result };
}

async function runInWorker<T>(operation: CounterOperation, name: string): Promise<T> {
  const { ready, result } = startCounterWorker<T>(operation, name);
  const [, value] = await Promise.all([ready, result]);
  return value;
}

describe('normalizeName', () => {
  it('trims, collapses inner whitespace, and lowercases the key', () => {
    expect(normalizeName('  Big   Bob  ')).toEqual({ key: 'big bob', name: 'Big Bob' });
  });

  it('keeps the original casing for display', () => {
    expect(normalizeName('Matthew').name).toBe('Matthew');
  });

  it('rejects an empty or whitespace-only name', () => {
    expect(() => normalizeName('   ')).toThrow(/name is required/i);
  });

  it(`rejects a name longer than ${MAX_NAME_LENGTH} characters`, () => {
    expect(() => normalizeName('a'.repeat(MAX_NAME_LENGTH + 1))).toThrow(/characters or fewer/);
  });
});

describe('increment', () => {
  it('creates a character at 1 death', () => {
    expect(DeathCounterService.increment('Matthew')).toEqual({ name: 'Matthew', deaths: 1 });
  });

  it('accumulates across calls', () => {
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');
    expect(DeathCounterService.increment('Matthew')).toEqual({ name: 'Matthew', deaths: 3 });
  });

  it('treats names case-insensitively as one character', () => {
    DeathCounterService.increment('Matthew');
    const second = DeathCounterService.increment('matthew');
    expect(second).toEqual({ name: 'matthew', deaths: 2 });
    expect(DeathCounterService.list()).toHaveLength(1);
  });

  it('updates the display name to the most recent casing', () => {
    DeathCounterService.increment('matthew');
    DeathCounterService.increment('MATTHEW');
    expect(DeathCounterService.get('matthew')).toEqual({ name: 'MATTHEW', deaths: 2 });
  });

  it('stores user input literally instead of interpolating it into SQL', () => {
    // Parameterized statements should make this just a weird character name.
    const hostile = "a' OR '1'='1";
    expect(DeathCounterService.increment(hostile)).toEqual({ name: hostile, deaths: 1 });
    expect(DeathCounterService.list()).toEqual([{ name: hostile, deaths: 1 }]);
  });
});

describe('get', () => {
  it('returns null for a character that was never recorded', () => {
    expect(DeathCounterService.get('Nobody')).toBeNull();
  });

  it('does not create a row just by looking a name up', () => {
    DeathCounterService.get('Nobody');
    expect(DeathCounterService.list()).toEqual([]);
  });

  it('returns the current total', () => {
    DeathCounterService.increment('Kevin');
    DeathCounterService.increment('Kevin');
    expect(DeathCounterService.get('KEVIN')).toEqual({ name: 'Kevin', deaths: 2 });
  });
});

describe('decrement', () => {
  it('takes 3 deaths to 2, keeps the row, and bumps only updated_at', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIRST_TIME));
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');

    vi.setSystemTime(new Date(SECOND_TIME));
    expect(DeathCounterService.decrement('Matthew')).toEqual({
      kind: 'decremented',
      counter: { name: 'Matthew', deaths: 2 },
    });

    expect(DeathCounterService.get('Matthew')).toEqual({ name: 'Matthew', deaths: 2 });
    expect(DeathCounterService.list()).toEqual([{ name: 'Matthew', deaths: 2 }]);
    expect(countRows()).toBe(1);
    expect(rawTimestamps()).toEqual([
      { key: 'matthew', created_at: FIRST_TIME, updated_at: SECOND_TIME },
    ]);
  });

  it('takes 2 deaths to 1 without deleting the row', () => {
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');

    expect(DeathCounterService.decrement('Matthew')).toEqual({
      kind: 'decremented',
      counter: { name: 'Matthew', deaths: 1 },
    });
    expect(DeathCounterService.get('Matthew')).toEqual({ name: 'Matthew', deaths: 1 });
    expect(DeathCounterService.list()).toEqual([{ name: 'Matthew', deaths: 1 }]);
    expect(countRows()).toBe(1);
  });

  it('deletes the row when the only death is removed', () => {
    DeathCounterService.increment('Matthew');

    expect(DeathCounterService.decrement('Matthew')).toEqual({ kind: 'removed', name: 'Matthew' });
    expect(DeathCounterService.get('Matthew')).toBeNull();
    expect(DeathCounterService.list()).toEqual([]);
    expect(countRows()).toBe(0);
    expect(countRows('deaths <= 0')).toBe(0);
  });

  it('matches case-insensitively but keeps the stored display name', () => {
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');

    expect(DeathCounterService.decrement('matthew')).toEqual({
      kind: 'decremented',
      counter: { name: 'Matthew', deaths: 1 },
    });
    expect(DeathCounterService.decrement('MATTHEW')).toEqual({
      kind: 'removed',
      name: 'Matthew',
    });
    expect(countRows()).toBe(0);
  });

  it('normalizes whitespace in the name like /died does', () => {
    DeathCounterService.increment('Big Bob');
    DeathCounterService.increment('Big Bob');

    expect(DeathCounterService.decrement('  big   BOB ')).toEqual({
      kind: 'decremented',
      counter: { name: 'Big Bob', deaths: 1 },
    });
  });

  it('leaves the database untouched for an unknown name', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIRST_TIME));
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');
    const before = rawTimestamps();

    vi.setSystemTime(new Date(SECOND_TIME));
    expect(DeathCounterService.decrement('Nobody')).toEqual({ kind: 'not-found' });

    expect(DeathCounterService.get('Nobody')).toBeNull();
    expect(DeathCounterService.list()).toEqual([{ name: 'Matthew', deaths: 2 }]);
    expect(countRows()).toBe(1);
    expect(rawTimestamps()).toEqual(before);
  });

  it('does nothing on repeated corrections of a missing name', () => {
    expect(DeathCounterService.decrement('Nobody')).toEqual({ kind: 'not-found' });
    expect(DeathCounterService.decrement('Nobody')).toEqual({ kind: 'not-found' });

    expect(DeathCounterService.get('Nobody')).toBeNull();
    expect(DeathCounterService.list()).toEqual([]);
    expect(countRows()).toBe(0);
  });

  it('starts a fresh one-death row when /died follows a removal', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIRST_TIME));
    DeathCounterService.increment('Matthew');
    expect(DeathCounterService.decrement('Matthew')).toEqual({ kind: 'removed', name: 'Matthew' });

    vi.setSystemTime(new Date(SECOND_TIME));
    expect(DeathCounterService.increment('Matthew')).toEqual({ name: 'Matthew', deaths: 1 });
    expect(DeathCounterService.get('Matthew')).toEqual({ name: 'Matthew', deaths: 1 });
    expect(countRows()).toBe(1);
    expect(rawTimestamps()).toEqual([
      { key: 'matthew', created_at: SECOND_TIME, updated_at: SECOND_TIME },
    ]);
  });

  it('serializes concurrent decrements across connections', async () => {
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');

    const results = await Promise.all(
      Array.from({ length: 5 }, () => runInWorker<DecrementResult>('decrement', 'Matthew'))
    );

    const decremented = results.flatMap((result) =>
      result.kind === 'decremented' ? [result.counter.deaths] : []
    );
    expect(decremented.sort((a, b) => a - b)).toEqual([1, 2]);
    expect(results.filter((result) => result.kind === 'removed')).toEqual([
      { kind: 'removed', name: 'Matthew' },
    ]);
    expect(results.filter((result) => result.kind === 'not-found')).toHaveLength(2);
    expect(DeathCounterService.get('Matthew')).toBeNull();
    expect(DeathCounterService.list()).toEqual([]);
    expect(countRows()).toBe(0);
    expect(countRows('deaths < 0')).toBe(0);
  });

  it('keeps a consistent count when /died races /undied across connections', async () => {
    DeathCounterService.increment('Matthew');

    const [incremented, decremented] = await Promise.all([
      runInWorker<DeathCounter>('increment', 'Matthew'),
      runInWorker<DecrementResult>('decrement', 'Matthew'),
    ]);

    if (decremented.kind === 'removed') {
      expect(incremented).toEqual({ name: 'Matthew', deaths: 1 });
    } else {
      expect(decremented).toEqual({
        kind: 'decremented',
        counter: { name: 'Matthew', deaths: 1 },
      });
      expect(incremented).toEqual({ name: 'Matthew', deaths: 2 });
    }
    expect(DeathCounterService.get('Matthew')).toEqual({ name: 'Matthew', deaths: 1 });
    expect(countRows()).toBe(1);
  });

  it('waits for another connection to release its write lock', async () => {
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');

    const locker = new DatabaseSync(path.join(tempDir, 'kevbot.db'));
    locker.exec('BEGIN IMMEDIATE');
    let locked = true;
    try {
      const worker = startCounterWorker<DecrementResult>('decrement', 'Matthew');
      let settled = false;
      void worker.result.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        }
      );

      await worker.ready;
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);

      locker.exec('COMMIT');
      locked = false;
      await expect(worker.result).resolves.toEqual({
        kind: 'decremented',
        counter: { name: 'Matthew', deaths: 1 },
      });
    } finally {
      if (locked) locker.exec('COMMIT');
      locker.close();
    }
    expect(DeathCounterService.get('Matthew')).toEqual({ name: 'Matthew', deaths: 1 });
  });

  it('rolls back the update and releases the transaction when the UPDATE fails', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIRST_TIME));
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');
    const before = rawTimestamps();
    withRawDb((db) =>
      db.exec(
        `CREATE TRIGGER block_decrement_update BEFORE UPDATE ON death_counters
         BEGIN SELECT RAISE(ABORT, 'update blocked'); END`
      )
    );

    vi.setSystemTime(new Date(SECOND_TIME));
    try {
      expect(() => DeathCounterService.decrement('Matthew')).toThrow(/update blocked/);
      expect(DeathCounterService.get('Matthew')).toEqual({ name: 'Matthew', deaths: 2 });
      expect(countRows()).toBe(1);
      expect(rawTimestamps()).toEqual(before);
    } finally {
      withRawDb((db) => db.exec('DROP TRIGGER block_decrement_update'));
    }

    expect(DeathCounterService.decrement('Matthew')).toEqual({
      kind: 'decremented',
      counter: { name: 'Matthew', deaths: 1 },
    });
  });

  it('rolls back the delete when the DELETE fails, keeping the one-death row', () => {
    DeathCounterService.increment('Matthew');
    const before = rawTimestamps();
    withRawDb((db) =>
      db.exec(
        `CREATE TRIGGER block_decrement_delete BEFORE DELETE ON death_counters
         BEGIN SELECT RAISE(ABORT, 'delete blocked'); END`
      )
    );

    try {
      expect(() => DeathCounterService.decrement('Matthew')).toThrow(/delete blocked/);
      expect(DeathCounterService.get('Matthew')).toEqual({ name: 'Matthew', deaths: 1 });
      expect(countRows()).toBe(1);
      expect(rawTimestamps()).toEqual(before);
    } finally {
      withRawDb((db) => db.exec('DROP TRIGGER block_decrement_delete'));
    }

    expect(DeathCounterService.decrement('Matthew')).toEqual({ kind: 'removed', name: 'Matthew' });
    expect(countRows()).toBe(0);
  });

  it('logs an audit line when it removes a row', () => {
    const infoSpy = vi.spyOn(log, 'info').mockImplementation(() => {});
    try {
      DeathCounterService.increment('Matthew');
      DeathCounterService.decrement('Matthew');

      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(infoSpy.mock.calls[0][0]).toContain('Matthew');
      expect(infoSpy.mock.calls[0][0]).toContain('removed');
    } finally {
      infoSpy.mockRestore();
    }
  });
});

describe('list', () => {
  it('returns an empty array before anyone has died', () => {
    expect(DeathCounterService.list()).toEqual([]);
  });

  it('orders by deaths descending', () => {
    DeathCounterService.increment('Kevin');
    DeathCounterService.increment('Kevin');
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');

    expect(DeathCounterService.list()).toEqual([
      { name: 'Matthew', deaths: 3 },
      { name: 'Kevin', deaths: 2 },
    ]);
  });

  it('breaks ties by name, case-insensitively', () => {
    DeathCounterService.increment('carol');
    DeathCounterService.increment('Alice');
    DeathCounterService.increment('bob');

    expect(DeathCounterService.list().map((c) => c.name)).toEqual(['Alice', 'bob', 'carol']);
  });
});

describe('persistence', () => {
  it('keeps counts after the database handle is closed and reopened', () => {
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');
    expect(fs.existsSync(path.join(tempDir, 'kevbot.db'))).toBe(true);

    closeDatabase();

    expect(DeathCounterService.get('Matthew')).toEqual({ name: 'Matthew', deaths: 2 });
  });
});

describe('isolation', () => {
  it('does not touch the real data/kevbot.db', () => {
    // Guards the reason KEVBOT_DATA_DIR exists: without it these tests would
    // write to the database the live bot is using.
    const realPath = path.resolve(__dirname, '../../data/kevbot.db');
    const before = fs.existsSync(realPath) ? fs.readFileSync(realPath, 'utf8') : null;

    DeathCounterService.increment('Matthew');
    DeathCounterService.list();

    const after = fs.existsSync(realPath) ? fs.readFileSync(realPath, 'utf8') : null;
    expect(after).toBe(before);
  });
});
