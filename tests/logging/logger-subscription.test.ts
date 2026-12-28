import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createLogger,
  log,
  subscribeToErrorLogs,
  type ErrorLogRecord,
} from '../../src/logging/logger';

const savedEnv = { ...process.env };
let tempDir: string;
let logFile: string;
const unsubs: Array<() => void> = [];

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kevbot-log-sub-'));
  logFile = path.join(tempDir, 'kevbot.log');
  process.env = { ...savedEnv, LOG_FILE: logFile, LOG_LEVEL: 'debug' };

  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  while (unsubs.length > 0) unsubs.pop()!();
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function fileLines(): string[] {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean);
}

describe('subscribeToErrorLogs', () => {
  it('notifies only for error records, after the file write, with sanitized fields', () => {
    const received: ErrorLogRecord[] = [];
    let linesVisibleToListener = 0;
    unsubs.push(
      subscribeToErrorLogs((record) => {
        linesVisibleToListener = fileLines().length;
        received.push(record);
      })
    );

    const scoped = createLogger('  purge  ');
    scoped.debug('d');
    scoped.info('i');
    scoped.warn('w');
    const err = Object.assign(new Error('boom'), { code: 'E_FAIL' });
    const linesBeforeError = fileLines().length;
    scoped.error('failed', {
      err,
      count: 2,
      when: new Date('2026-01-02T03:04:05.000Z'),
      big: 10n,
    });

    expect(received).toHaveLength(1);
    expect(linesVisibleToListener).toBe(linesBeforeError + 1);
    const record = received[0];
    expect(record.time).toBeInstanceOf(Date);
    expect(record.scope).toBe('purge');
    expect(record.message).toBe('failed');
    expect(record.fields).toMatchObject({
      err: { name: 'Error', message: 'boom', code: 'E_FAIL' },
      count: 2,
      when: '2026-01-02T03:04:05.000Z',
      big: '10',
    });
    expect(record.fields.err).not.toBeInstanceOf(Error);
  });

  it('stops notifying after unsubscribe, repeatedly called', () => {
    const received: ErrorLogRecord[] = [];
    const unsubscribe = subscribeToErrorLogs((record) => received.push(record));

    log.error('first');
    unsubscribe();
    unsubscribe();
    log.error('second');

    expect(received.map((record) => record.message)).toEqual(['first']);
  });

  it('swallows listener errors and still notifies the other listeners', () => {
    const seen: string[] = [];
    unsubs.push(
      subscribeToErrorLogs(() => {
        seen.push('bad');
        throw new Error('listener exploded');
      })
    );
    unsubs.push(subscribeToErrorLogs(() => seen.push('good')));

    expect(() => log.error('failure')).not.toThrow();
    expect(seen).toEqual(['bad', 'good']);
  });

  it('snapshots listeners so unsubscribing during dispatch does not skip the current record', () => {
    const seen: string[] = [];
    let unsubscribeSecond = () => {};
    const first = subscribeToErrorLogs(() => {
      seen.push('first');
      unsubscribeSecond();
    });
    unsubs.push(first);
    unsubscribeSecond = subscribeToErrorLogs(() => seen.push('second'));

    log.error('one');
    log.error('two');

    expect(seen).toEqual(['first', 'second', 'first']);
  });
});
