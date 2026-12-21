import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLogger, log, logTarget } from '../../src/logging/logger';

/**
 * Tests for the always-JSON-Lines log file and logTarget().
 *
 * The file is the structured copy, so these properties are load-bearing:
 *   - one JSON object per line, even for an Error with a multi-line stack
 *   - envelope fields plus optional scope and fields
 *   - fields are sanitized: Errors (with cause/code/stack), bigint, Date,
 *     circular references, and hostile getters cannot make serialization throw
 *   - LOG_LEVEL is applied before any of that work
 *
 * Console text is pinned by logger.test.ts.
 */

let tempDir: string;
let logFile: string;
const savedEnv = { ...process.env };

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kevbot-json-'));
  logFile = path.join(tempDir, 'kevbot.log');
  process.env = { ...savedEnv, LOG_FILE: logFile, LOG_LEVEL: 'debug' };

  // Quiet the console copy; these assertions read the JSON file.
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function lines(): string[] {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
}

function record(index = 0): Record<string, any> {
  const line = lines()[index];
  if (line === undefined) throw new Error(`no log line at index ${index}`);
  return JSON.parse(line);
}

describe('JSON Lines file', () => {
  it('writes one JSON object per line with the envelope fields', () => {
    log.info('hello');

    const all = lines();
    expect(all).toHaveLength(1);

    const rec = record();
    expect(rec).toEqual({
      time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
      level: 'info',
      service: 'kevbot',
      host: expect.any(String),
      pid: process.pid,
      msg: 'hello',
    });
    expect(rec.host.length).toBeGreaterThan(0);
  });

  it('writes one record per call and does not flatten fields into msg', () => {
    log.info('one');
    log.info('two', { id: '123' });

    const all = lines();
    expect(all).toHaveLength(2);
    expect(all.every((line) => line.startsWith('{') && line.endsWith('}'))).toBe(true);
    expect(record(0)).toMatchObject({ msg: 'one' });
    expect(record(0)).not.toHaveProperty('fields');
    expect(record(1)).toMatchObject({ msg: 'two', fields: { id: '123' } });
    expect(record(1).msg).toBe('two');
  });

  it('keeps an Error stack inside a single JSON line', () => {
    const err = new Error('boom');
    err.stack = 'Error: boom\n    at purge (/app/src/commands/purge.ts:10:5)';

    log.error('Purge failed', { guildId: '1', err });

    const all = lines();
    expect(all).toHaveLength(1);

    const rec = record();
    expect(rec.level).toBe('error');
    expect(rec.msg).toBe('Purge failed');
    expect(rec.fields).toEqual({
      guildId: '1',
      err: {
        name: 'Error',
        message: 'boom',
        stack: 'Error: boom\n    at purge (/app/src/commands/purge.ts:10:5)',
      },
    });

    // The raw file has exactly one newline, the record terminator: the stack's
    // newline is escaped inside the JSON string, so the entry stays one line.
    expect(fs.readFileSync(logFile, 'utf8').match(/\n/g)).toHaveLength(1);
  });
});

describe('scope', () => {
  it('adds a trimmed scope to each record and omits it when empty', () => {
    const purge = createLogger('  purge  ');
    purge.info('scoped');
    log.info('root');
    createLogger('   ').info('blank');

    expect(record(0)).toMatchObject({ scope: 'purge', msg: 'scoped' });
    expect(record(1)).not.toHaveProperty('scope');
    expect(record(2)).not.toHaveProperty('scope');
  });

  it('keeps the scope on warn and error records next to fields', () => {
    createLogger('deploy').warn('warned', { guildId: '1' });
    createLogger('deploy').error('failed', { guildId: '1', err: new Error('boom') });

    expect(record(0)).toMatchObject({
      level: 'warn',
      scope: 'deploy',
      msg: 'warned',
      fields: { guildId: '1' },
    });
    expect(record(1)).toMatchObject({ level: 'error', scope: 'deploy' });
    expect(record(1).fields.err).toMatchObject({ name: 'Error', message: 'boom' });
  });
});

describe('field sanitization', () => {
  it('keeps nested objects and arrays intact', () => {
    log.info('nested', {
      guildId: '1',
      meta: { retries: 2, tags: ['a', 'b'], ok: true },
      cutoff: null,
    });

    expect(record().fields).toEqual({
      guildId: '1',
      meta: { retries: 2, tags: ['a', 'b'], ok: true },
      cutoff: null,
    });
  });

  it('omits fields when none are given, empty, or all undefined', () => {
    log.info('none');
    log.info('empty', {});
    log.info('undefined value', { a: undefined });

    expect(record(0)).not.toHaveProperty('fields');
    expect(record(1)).not.toHaveProperty('fields');
    expect(record(2)).not.toHaveProperty('fields');
  });

  it('serializes bigint as a string and other unusual numbers without throwing', () => {
    log.info('numbers', { big: 42n, nested: { big: 7n }, nan: Number.NaN, inf: Infinity });

    const fields = record().fields;
    expect(fields.big).toBe('42');
    expect(fields.nested.big).toBe('7');
    expect(fields.nan).toBe('NaN');
    expect(fields.inf).toBe('Infinity');
  });

  it('turns circular references into a placeholder and keeps shared non-circular values', () => {
    const shared = { id: 'shared' };
    const cyclic: Record<string, unknown> = { name: 'loop' };
    cyclic.self = cyclic;
    const cyclicArray: unknown[] = [];
    cyclicArray.push(cyclicArray);

    log.info('cycles', { cyclic, first: shared, second: shared, cyclicArray });

    const fields = record().fields;
    expect(fields.cyclic).toEqual({ name: 'loop', self: '[Circular]' });
    expect(fields.first).toEqual({ id: 'shared' });
    expect(fields.second).toEqual({ id: 'shared' });
    expect(fields.cyclicArray).toEqual(['[Circular]']);
  });

  it('serializes Date values as ISO strings', () => {
    log.info('date', { at: new Date('2026-11-04T19:58:13.123Z') });
    expect(record().fields.at).toBe('2026-11-04T19:58:13.123Z');
  });

  it('never throws on throwing getters, toJSON, or function values', () => {
    const hostile = {
      get boom(): string {
        throw new Error('getter exploded');
      },
      toJSON(): string {
        throw new Error('toJSON exploded');
      },
    };

    expect(() => log.info('hostile', hostile)).not.toThrow();

    const rec = record();
    expect(rec.fields.boom).toBe('[Unreadable]');
    expect(rec.fields.toJSON).toBe('[Function: toJSON]');
  });
});

describe('Error values', () => {
  it('keeps an errno-style code and omits code when absent', () => {
    const coded = Object.assign(new Error('nope'), { code: 'EACCES' });
    log.error('coded', { err: coded });
    log.error('plain', { err: new Error('plain') });

    expect(record(0).fields.err.code).toBe('EACCES');
    expect(record(1).fields.err).not.toHaveProperty('code');
  });

  it('follows the cause chain recursively', () => {
    const root = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const mid = new Error('write failed', { cause: root });
    const top = new Error('command failed', { cause: mid });

    log.error('chain', { err: top });

    const err = record().fields.err;
    expect(err).toMatchObject({ name: 'Error', message: 'command failed' });
    expect(err.cause).toMatchObject({ name: 'Error', message: 'write failed' });
    expect(err.cause.cause).toMatchObject({ name: 'Error', message: 'disk full', code: 'ENOSPC' });
    expect(err.cause.cause.stack).toContain('disk full');
  });

  it('guards a circular cause chain', () => {
    const err = new Error('loop');
    err.cause = err;

    log.error('cycle', { err });

    expect(lines()).toHaveLength(1);
    expect(record().fields.err.cause).toBe('[Circular]');
  });

  it('serializes Errors nested inside context objects', () => {
    const nestedErr = new Error('nested');
    nestedErr.stack = 'Error: nested\n    at bar';

    log.error('nested', { context: { operation: 'scan', err: nestedErr } });

    expect(record().fields.context).toEqual({
      operation: 'scan',
      err: { name: 'Error', message: 'nested', stack: 'Error: nested\n    at bar' },
    });
  });

  it('keeps a custom error name and omits a deleted stack', () => {
    const custom = new Error('custom');
    custom.name = 'KevbotError';
    custom.stack = 'KevbotError: custom\n    at qux';
    log.error('custom', { err: custom });

    const bare = new Error('bare');
    delete bare.stack;
    log.error('bare', { err: bare });

    expect(record(0).fields.err).toEqual({
      name: 'KevbotError',
      message: 'custom',
      stack: 'KevbotError: custom\n    at qux',
    });
    expect(record(1).fields.err).toEqual({ name: 'Error', message: 'bare' });
  });
});

describe('level filtering', () => {
  it('applies LOG_LEVEL before writing JSON', () => {
    process.env.LOG_LEVEL = 'warn';

    log.info('dropped');
    expect(lines()).toHaveLength(0);

    log.warn('kept');
    log.error('kept too');

    expect(lines()).toHaveLength(2);
    expect(record(0)).toMatchObject({ level: 'warn', msg: 'kept' });
    expect(record(1)).toMatchObject({ level: 'error', msg: 'kept too' });
  });

  it('reads LOG_LEVEL lazily between calls', () => {
    process.env.LOG_LEVEL = 'error';
    log.warn('dropped');

    process.env.LOG_LEVEL = 'debug';
    log.debug('kept');

    expect(lines()).toHaveLength(1);
    expect(record()).toMatchObject({ level: 'debug', msg: 'kept' });
  });
});

describe('logTarget', () => {
  it('reports the effective level and absolute log file', () => {
    process.env.LOG_LEVEL = 'warn';

    expect(logTarget()).toEqual({ level: 'warn', file: logFile });
  });

  it('resolves a relative LOG_FILE to an absolute path', () => {
    process.env.LOG_FILE = 'logs/relative.log';

    const target = logTarget();
    expect(path.isAbsolute(target.file)).toBe(true);
    expect(target.file).toBe(path.resolve('logs/relative.log'));
  });

  it('defaults to <project>/logs/kevbot.log resolved from the module directory', () => {
    delete process.env.LOG_FILE;

    expect(logTarget().file).toBe(path.resolve(__dirname, '../../logs/kevbot.log'));
  });

  it('falls back to info for an unknown level and reads env lazily', () => {
    process.env.LOG_LEVEL = 'loud';
    expect(logTarget().level).toBe('info');

    process.env.LOG_LEVEL = '  ERROR ';
    expect(logTarget().level).toBe('error');
  });
});
