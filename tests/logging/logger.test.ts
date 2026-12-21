import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLogger, log, logTarget } from '../../src/logging/logger';

/**
 * Console text, level filtering, and failure-safety tests for the logger.
 *
 * The console/journald copy is always human text: `[ISO] [LEVEL] [scope] msg`
 * followed by `key=value` fields (Error values print their stack). The file is
 * always JSON Lines and is covered by logger-json.test.ts.
 *
 * LOG_FILE is redirected to a temp file per test so nothing here writes to the
 * real logs/kevbot.log, and console output is stubbed to keep the run quiet.
 */

let tempDir: string;
let logFile: string;
const savedEnv = { ...process.env };

let debugSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kevbot-log-'));
  logFile = path.join(tempDir, 'kevbot.log');
  process.env = { ...savedEnv, LOG_FILE: logFile, LOG_LEVEL: 'debug' };

  debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function fileLines(file = logFile): string[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
}

function firstCall(spy: ReturnType<typeof vi.spyOn>): string {
  return String(spy.mock.calls[0]?.[0] ?? '');
}

describe('console text format', () => {
  it('pads the level to 5 and routes each level to its console method', () => {
    log.debug('d');
    log.info('i');
    log.warn('w');
    log.error('e');

    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    expect(firstCall(debugSpy)).toMatch(/^\[[^\]]+\] \[DEBUG\] d$/);
    expect(firstCall(logSpy)).toMatch(/^\[[^\]]+\] \[INFO \] i$/);
    expect(firstCall(warnSpy)).toMatch(/^\[[^\]]+\] \[WARN \] w$/);
    expect(firstCall(errorSpy)).toMatch(/^\[[^\]]+\] \[ERROR\] e$/);
  });

  it('adds a scope segment only when scope is set', () => {
    createLogger('  purge  ').info('scoped message');
    log.info('root message');
    createLogger('   ').info('blank scope');
    createLogger().info('unset scope');

    expect(firstCall(logSpy)).toMatch(/^\[[^\]]+\] \[INFO \] \[purge\] scoped message$/);
    expect(String(logSpy.mock.calls[1][0])).toMatch(/^\[[^\]]+\] \[INFO \] root message$/);
    expect(String(logSpy.mock.calls[2][0])).toMatch(/^\[[^\]]+\] \[INFO \] blank scope$/);
    expect(String(logSpy.mock.calls[3][0])).toMatch(/^\[[^\]]+\] \[INFO \] unset scope$/);
  });

  it('renders fields as key=value, JSON-quoting strings that need it', () => {
    log.warn('kick skipped', {
      guildId: '123',
      reason: 'user is a bot',
      attempts: 2,
      dryRun: false,
      note: 'a=b',
    });

    const line = firstCall(warnSpy);
    expect(line).toMatch(/^\[[^\]]+\] \[WARN \] kick skipped guildId=123 /);
    expect(line).toContain('reason="user is a bot"');
    expect(line).toContain('attempts=2');
    expect(line).toContain('dryRun=false');
    expect(line).toContain('note="a=b"');
  });

  it('renders nested objects and arrays as compact JSON', () => {
    log.info('nested', { meta: { retries: 2, tags: ['a', 'b'] }, ok: true });

    const line = firstCall(logSpy);
    expect(line).toContain('meta={"retries":2,"tags":["a","b"]}');
    expect(line).toContain('ok=true');
  });

  it('prints an Error field with its message and stack', () => {
    const err = new Error('boom');
    err.stack = 'Error: boom\n    at purge (/app/src/commands/purge.ts:10:5)';

    log.error('Purge failed', { guildId: '1', err });

    const line = firstCall(errorSpy);
    expect(line).toMatch(/^\[[^\]]+\] \[ERROR\] Purge failed guildId=1 err=/);
    expect(line).toContain('Error: boom');
    expect(line).toContain('at purge (/app/src/commands/purge.ts:10:5)');
  });

  it('prints the stack whether the Error is the only field or one of several', () => {
    const err = new Error('boom');
    err.stack = 'Error: boom\n    at foo';

    log.error('only error', { err });
    log.error('with context', { guildId: '7', err, attempt: 2 });

    for (const call of errorSpy.mock.calls) {
      const line = String(call[0]);
      expect(line).toContain('Error: boom');
      expect(line).toContain('at foo');
    }
    expect(String(errorSpy.mock.calls[1][0])).toContain('with context guildId=7 err=Error: boom');
  });

  it('includes an Error code and cause chain in the console text', () => {
    const root = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const top = new Error('write failed', { cause: root });
    top.stack = 'Error: write failed\n    at write';

    log.error('write failed', { err: top });

    const line = firstCall(errorSpy);
    expect(line).toContain('Error: write failed');
    expect(line).toContain('at write');
    expect(line).toContain('Caused by: Error: disk full');
    expect(line).toContain('code=ENOSPC');
  });
});

describe('level filtering', () => {
  it('defaults to info when LOG_LEVEL is unset', () => {
    delete process.env.LOG_LEVEL;

    log.debug('hidden');
    log.info('shown');

    expect(debugSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(fileLines()).toHaveLength(1);
    expect(JSON.parse(fileLines()[0]).msg).toBe('shown');
  });

  it('keeps only warn and above at LOG_LEVEL=warn', () => {
    process.env.LOG_LEVEL = 'warn';

    log.debug('d');
    log.info('i');
    log.warn('w');
    log.error('e');

    expect(debugSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(fileLines().map((line) => JSON.parse(line).level)).toEqual(['warn', 'error']);
  });

  it('falls back to info for an unknown LOG_LEVEL', () => {
    // A typo'd LOG_LEVEL must not silence the bot entirely.
    process.env.LOG_LEVEL = 'nonsense';

    log.debug('d');
    log.info('i');

    expect(fileLines()).toHaveLength(1);
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it('accepts LOG_LEVEL case-insensitively with surrounding whitespace', () => {
    process.env.LOG_LEVEL = '  ERROR  ';

    log.info('hidden');
    log.error('shown');

    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(fileLines()).toHaveLength(1);
  });

  it('reads LOG_LEVEL lazily on every call', () => {
    process.env.LOG_LEVEL = 'debug';
    log.debug('first');

    process.env.LOG_LEVEL = 'error';
    log.info('second');
    log.error('third');

    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(fileLines().map((line) => JSON.parse(line).msg)).toEqual(['first', 'third']);
  });

  it('drops filtered calls before touching their fields', () => {
    let reads = 0;
    const fields = {
      get expensive(): string {
        reads++;
        return 'value';
      },
    };
    process.env.LOG_LEVEL = 'warn';

    log.debug('dropped', fields);

    expect(reads).toBe(0);
    expect(debugSpy).not.toHaveBeenCalled();
    expect(fileLines()).toHaveLength(0);
  });
});

describe('LOG_FILE handling', () => {
  it('creates missing directories and appends instead of truncating', () => {
    const nested = path.join(tempDir, 'a', 'b', 'kevbot.log');
    process.env.LOG_FILE = nested;

    log.info('first');
    log.info('second');

    expect(fs.existsSync(nested)).toBe(true);
    const lines = fileLines(nested);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]).msg).toBe('first');
    expect(JSON.parse(lines[1]).msg).toBe('second');
  });

  it('creates each log directory once, not once per line', () => {
    const mkdirSpy = vi.spyOn(fs, 'mkdirSync');

    log.info('one');
    log.info('two');
    log.info('three');

    const made = mkdirSpy.mock.calls.filter(([dir]) => dir === path.dirname(logFile));
    expect(made).toHaveLength(1);
    expect(fileLines()).toHaveLength(3);
  });

  it('reads LOG_FILE lazily between calls', () => {
    log.info('first');

    const other = path.join(tempDir, 'other.log');
    process.env.LOG_FILE = other;
    log.info('second');

    expect(fileLines().map((line) => JSON.parse(line).msg)).toEqual(['first']);
    expect(fileLines(other).map((line) => JSON.parse(line).msg)).toEqual(['second']);
  });

  it('falls back to <project>/logs/kevbot.log when LOG_FILE is blank', () => {
    process.env.LOG_FILE = '   ';
    expect(logTarget().file).toBe(path.resolve(__dirname, '../../logs/kevbot.log'));

    delete process.env.LOG_FILE;
    expect(logTarget().file).toBe(path.resolve(__dirname, '../../logs/kevbot.log'));
  });
});

describe('never throws', () => {
  it('still logs to the console when the log file cannot be written', () => {
    // Point LOG_FILE at a path whose parent is a FILE, so mkdir/append fails.
    const blocker = path.join(tempDir, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    process.env.LOG_FILE = path.join(blocker, 'nested', 'kevbot.log');

    expect(() => log.info('still works')).not.toThrow();
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(firstCall(logSpy)).toContain('still works');
  });

  it('warns once per process when the log file stays unwritable', async () => {
    // A fresh module instance gives this test its own one-shot warning state.
    const blocker = path.join(tempDir, 'blocker');
    fs.writeFileSync(blocker, 'not a directory');
    process.env.LOG_FILE = path.join(blocker, 'nested', 'kevbot.log');

    vi.resetModules();
    const { log: freshLog } = await import('../../src/logging/logger');

    freshLog.info('one');
    freshLog.info('two');
    freshLog.info('three');

    expect(logSpy).toHaveBeenCalledTimes(3);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const warning = firstCall(errorSpy);
    expect(warning).toContain('[logger]');
    expect(warning).toContain('cannot write log file');
    expect(warning).toContain(process.env.LOG_FILE as string);
  });

  it('keeps the file copy when the console throws', () => {
    logSpy.mockImplementation(() => {
      throw new Error('console down');
    });

    expect(() => log.info('survives', { n: 1 })).not.toThrow();

    const lines = fileLines();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ msg: 'survives', fields: { n: 1 } });
  });

  it('never throws on circular, bigint, or throwing fields', () => {
    let reads = 0;
    const cyclic: Record<string, unknown> = { name: 'loop' };
    cyclic.self = cyclic;
    const fields = {
      count: 10n,
      cyclic,
      get bad(): string {
        reads++;
        throw new Error('getter exploded');
      },
    };

    expect(() => log.info('hostile', fields)).not.toThrow();

    expect(reads).toBe(1);
    const line = firstCall(logSpy);
    expect(line).toContain('count=10');
    expect(line).toContain('cyclic={"name":"loop","self":"[Circular]"}');
    expect(line).toContain('bad=[Unreadable]');
    expect(fileLines()).toHaveLength(1);
    expect(() => JSON.parse(fileLines()[0])).not.toThrow();
  });
});
