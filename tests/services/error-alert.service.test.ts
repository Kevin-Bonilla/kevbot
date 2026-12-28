import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ADMIN_CHANNELS } from '../../src/config/admin-channels';
import { createLogger } from '../../src/logging/logger';
import {
  formatErrorAlert,
  startErrorAlerts,
  type ErrorAlertClient,
} from '../../src/services/error-alert.service';

const log = createLogger('test');
const savedEnv = { ...process.env };
let tempDir: string;
let logFile: string;
const stops: Array<() => void> = [];

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kevbot-error-alert-'));
  logFile = path.join(tempDir, 'kevbot.log');
  process.env = {
    ...savedEnv,
    LOG_FILE: logFile,
    LOG_LEVEL: 'debug',
  };

  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  while (stops.length > 0) stops.pop()!();
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
  fs.rmSync(tempDir, { recursive: true, force: true });
});

interface SentMessage {
  content: string;
  allowedMentions?: { parse: string[] };
}

function fakeClient(
  options: {
    ready?: boolean;
    fetchError?: Error;
    sendError?: Error;
    sendable?: boolean;
  } = {}
) {
  const sends: SentMessage[] = [];
  const state = { ready: options.ready ?? true };
  const send = vi.fn(async (message: SentMessage) => {
    if (options.sendError) throw options.sendError;
    sends.push(message);
    return {};
  });
  const fetch = vi.fn(async (_channelId: string) => {
    if (options.fetchError) throw options.fetchError;
    return {
      isSendable: () => options.sendable ?? true,
      send,
    };
  });
  const client: ErrorAlertClient = {
    isReady: () => state.ready,
    channels: { fetch },
  };
  return {
    client,
    fetch,
    send,
    sends,
    setReady(value: boolean) {
      state.ready = value;
    },
  };
}

function start(
  client: ErrorAlertClient,
  options?: { cooldownMs?: number; now?: () => number }
): { stop(): void } {
  const handle = startErrorAlerts(client, options);
  stops.push(() => handle.stop());
  return handle;
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function records(): Record<string, any>[] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe('formatErrorAlert', () => {
  it('formats scope, message, ISO time, suppressed count, and fields', () => {
    const content = formatErrorAlert(
      {
        time: new Date('2026-11-04T19:58:13.123Z'),
        scope: 'purge',
        message: 'Purge failed',
        fields: { guildId: '1', attempts: 2 },
      },
      4
    );

    expect(content).toBe(
      [
        '**Error alert** [purge]',
        'Purge failed',
        'Time: 2026-11-04T19:58:13.123Z',
        'Suppressed: 4 earlier errors during cooldown',
        'guildId=1',
        'attempts=2',
      ].join('\n')
    );
  });

  it('omits the suppressed line when nothing was suppressed', () => {
    const content = formatErrorAlert(
      {
        time: new Date('2026-11-04T19:58:13.123Z'),
        scope: '',
        message: 'Root failure',
        fields: {},
      },
      0
    );

    expect(content).toContain('[root]');
    expect(content).not.toContain('Suppressed:');
  });
});

describe('startErrorAlerts', () => {
  it('posts an error to kevins-ai-chamber with sanitized fields and no mentions', async () => {
    const current = { t: 1_000_000 };
    const { client, fetch, sends } = fakeClient();
    start(client, { now: () => current.t });

    const err = new Error('boom');
    err.stack = 'Error: boom\n    at purge (/app/src/commands/purge.ts:10:5)';
    log.error('Purge failed', { guildId: '1', err });

    await flush();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(ADMIN_CHANNELS.kevinsAiChamber);
    expect(sends).toHaveLength(1);
    const message = sends[0];
    expect(message.allowedMentions).toEqual({ parse: [] });
    expect(message.content).toContain('**Error alert** [test]');
    expect(message.content).toContain('Purge failed');
    expect(message.content).toMatch(/Time: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
    expect(message.content).toContain('guildId=1');
    expect(message.content).toContain('err=Error: boom');
    expect(message.content).not.toContain('[object Object]');
    expect(message.content).not.toContain('Suppressed:');
  });

  it('posts one alert per 10-minute cooldown and reports suppressed errors next time', async () => {
    const current = { t: 10_000_000 };
    const { client, sends } = fakeClient();
    start(client, { now: () => current.t });

    log.error('first failure');
    await flush();
    expect(sends).toHaveLength(1);

    current.t += 60_000;
    log.error('second failure');
    log.error('third failure');
    current.t += 10 * 60 * 1000 - 60_001;
    log.error('fourth failure');
    await flush();
    expect(sends).toHaveLength(1);
    expect(sends[0].content).not.toContain('Suppressed:');

    current.t += 1;
    log.error('fifth failure');
    await flush();
    expect(sends).toHaveLength(2);
    expect(sends[1].content).toContain('fifth failure');
    expect(sends[1].content).toContain('Suppressed: 3 earlier errors during cooldown');
    expect(sends[1].content).not.toContain('first failure');

    current.t += 10 * 60 * 1000 - 1;
    log.error('sixth failure');
    await flush();
    expect(sends).toHaveLength(2);

    current.t += 1;
    log.error('seventh failure');
    await flush();
    expect(sends).toHaveLength(3);
    expect(sends[2].content).toContain('Suppressed: 1 earlier error during cooldown');
  });

  it('marks the cooldown before the send resolves so concurrent errors cannot burst', async () => {
    let resolveFetch!: (channel: unknown) => void;
    const sends: SentMessage[] = [];
    const fetch = vi.fn(
      () =>
        new Promise<unknown>((resolve) => {
          resolveFetch = resolve;
        })
    );
    const client: ErrorAlertClient = {
      isReady: () => true,
      channels: { fetch },
    };
    let now = 1000;
    start(client, { now: () => now });

    log.error('first');
    log.error('second');
    log.error('third');
    expect(fetch).toHaveBeenCalledTimes(1);

    const send = vi.fn(async (message: SentMessage) => {
      sends.push(message);
      return {};
    });
    resolveFetch({ isSendable: () => true, send });
    await flush();
    expect(sends).toHaveLength(1);

    now += 10 * 60 * 1000;
    log.error('fourth');
    resolveFetch({ isSendable: () => true, send });
    await flush();
    expect(sends).toHaveLength(2);
    expect(sends[1].content).toContain('Suppressed: 2 earlier errors during cooldown');
  });

  it('ignores debug, info, and warn records', async () => {
    const { client, fetch, sends } = fakeClient();
    start(client);

    log.debug('debug line');
    log.info('info line');
    log.warn('warn line');
    await flush();

    expect(fetch).not.toHaveBeenCalled();
    expect(sends).toHaveLength(0);
  });

  it('skips alerts while the client is not ready and sends once it is', async () => {
    const { client, fetch, sends, setReady } = fakeClient({ ready: false });
    start(client, { now: () => 5_000 });

    log.error('startup failure');
    await flush();
    expect(fetch).not.toHaveBeenCalled();

    setReady(true);
    log.error('runtime failure');
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sends).toHaveLength(1);
    expect(sends[0].content).toContain('runtime failure');
    expect(sends[0].content).not.toContain('Suppressed:');
  });

  it('warns without throwing or retrying when the channel fetch fails', async () => {
    const { client, fetch, sends } = fakeClient({
      fetchError: new Error('channel fetch failed'),
    });
    start(client, { now: () => 1000 });

    expect(() => log.error('failure to report')).not.toThrow();
    await flush();
    await flush();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sends).toHaveLength(0);
    const serviceRecords = records().filter((record) => record.scope === 'error-alert');
    expect(serviceRecords).toHaveLength(1);
    expect(serviceRecords[0]).toMatchObject({
      level: 'warn',
      msg: 'Failed to send error alert to Discord',
    });
    expect(serviceRecords[0].fields.channelId).toBe(ADMIN_CHANNELS.kevinsAiChamber);
    expect(serviceRecords[0].fields.err.message).toBe('channel fetch failed');
  });

  it('warns without throwing or retrying when the channel send fails', async () => {
    const { client, fetch, sends } = fakeClient({
      sendError: new Error('missing permissions'),
    });
    start(client, { now: () => 1000 });

    expect(() => log.error('failure to report')).not.toThrow();
    await flush();
    await flush();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sends).toHaveLength(0);
    const serviceRecords = records().filter((record) => record.scope === 'error-alert');
    expect(serviceRecords).toHaveLength(1);
    expect(serviceRecords[0]).toMatchObject({
      level: 'warn',
      msg: 'Failed to send error alert to Discord',
    });
    expect(serviceRecords[0].fields.err.message).toBe('missing permissions');
  });

  it('warns without throwing when the channel is not sendable', async () => {
    const { client, fetch, sends } = fakeClient({ sendable: false });
    start(client, { now: () => 1000 });

    expect(() => log.error('failure to report')).not.toThrow();
    await flush();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sends).toHaveLength(0);
    const serviceRecords = records().filter((record) => record.scope === 'error-alert');
    expect(serviceRecords).toHaveLength(1);
    expect(serviceRecords[0]).toMatchObject({
      level: 'warn',
      msg: 'Error alert channel is missing or not sendable',
    });
  });

  it('stops alerting after stop()', async () => {
    const { client, fetch } = fakeClient();
    const alerts = startErrorAlerts(client, { now: () => 1000 });
    stops.push(() => alerts.stop());

    log.error('while subscribed');
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);

    alerts.stop();
    log.error('after stop');
    await flush();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('truncates long alerts to at most 1900 characters', async () => {
    const { client, sends } = fakeClient();
    start(client);

    log.error('x'.repeat(5000), { big: 'y'.repeat(5000) });
    await flush();

    expect(sends).toHaveLength(1);
    expect(sends[0].content.length).toBeLessThanOrEqual(1900);
    expect(sends[0].content).toContain('**Error alert** [test]');
    expect(sends[0].content).toContain('… [truncated]');
  });
});
