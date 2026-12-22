import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHeartbeat } from '../../src/services/heartbeat.service';

/**
 * Tests for the dead-man's-switch heartbeat.
 *
 * The properties that make the external check trustworthy are the ones pinned
 * here: no early ping (a crash loop must not look healthy), no ping while the
 * gateway is not ready, a bounded GET when it is ready, and the URL never
 * reaching the log (it is a secret that can fake liveness).
 */

const INTERVAL_MS = 60_000;
const HEARTBEAT_URL = 'https://hc-ping.com/1b4e28ba-2fa1-11d2-883f-0016d3cca427';
const HEARTBEAT_HOST = 'hc-ping.com';
const HEARTBEAT_PATH = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';

const savedEnv = { ...process.env };
let tempDir: string;
let logFile: string;

beforeEach(() => {
  vi.useFakeTimers();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kevbot-heartbeat-'));
  logFile = path.join(tempDir, 'kevbot.log');
  process.env = {
    ...savedEnv,
    LOG_FILE: logFile,
    LOG_LEVEL: 'debug',
    HEARTBEAT_URL,
  };

  // The assertions read the JSON file; keep the console copy quiet.
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function okResponse(status = 200): Response {
  return { ok: true, status, statusText: 'OK' } as unknown as Response;
}

function failedResponse(status: number): Response {
  return { ok: false, status, statusText: 'Service Unavailable' } as unknown as Response;
}

function records(): Record<string, any>[] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function logOutput(): string {
  return fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
}

describe('startHeartbeat', () => {
  it('waits a full default five-minute interval before the first ping', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => okResponse());

    const heartbeat = startHeartbeat(
      { isReady: () => true },
      { fetchImpl: fetchImpl as unknown as typeof fetch }
    );

    expect(fetchImpl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1);
    expect(fetchImpl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    heartbeat.stop();
  });

  it('GETs the configured URL when ready and logs the status at debug', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => okResponse(200));

    const heartbeat = startHeartbeat(
      { isReady: () => true },
      { intervalMs: INTERVAL_MS, fetchImpl: fetchImpl as unknown as typeof fetch }
    );

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(HEARTBEAT_URL);
    expect(init?.method).toBe('GET');

    expect(records()).toMatchObject([
      {
        scope: 'heartbeat',
        level: 'debug',
        msg: 'Heartbeat ping succeeded',
        fields: { status: 200 },
      },
    ]);
    expect(logOutput()).not.toContain(HEARTBEAT_URL);

    heartbeat.stop();
  });

  it('bounds each ping with a 5 second abort timeout', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => okResponse());

    const heartbeat = startHeartbeat(
      { isReady: () => true },
      { intervalMs: INTERVAL_MS, fetchImpl: fetchImpl as unknown as typeof fetch }
    );
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    expect(timeoutSpy).toHaveBeenCalledWith(5000);
    expect(fetchImpl.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);

    heartbeat.stop();
  });

  it('skips a tick at debug when the client is not ready, then pings once it is', async () => {
    let ready = false;
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => okResponse());

    const heartbeat = startHeartbeat(
      { isReady: () => ready },
      { intervalMs: INTERVAL_MS, fetchImpl: fetchImpl as unknown as typeof fetch }
    );

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(records()[0]).toMatchObject({
      scope: 'heartbeat',
      level: 'debug',
      msg: 'Heartbeat skipped; client is not ready',
    });

    ready = true;
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    heartbeat.stop();
  });

  it('stops pinging after stop() clears the timer', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => okResponse());

    const heartbeat = startHeartbeat(
      { isReady: () => true },
      { intervalMs: INTERVAL_MS, fetchImpl: fetchImpl as unknown as typeof fetch }
    );

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    heartbeat.stop();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('warns on a non-2xx response without throwing or logging the URL', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => failedResponse(503));

    const heartbeat = startHeartbeat(
      { isReady: () => true },
      { intervalMs: INTERVAL_MS, fetchImpl: fetchImpl as unknown as typeof fetch }
    );

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    const record = records()[0];
    expect(record).toMatchObject({
      scope: 'heartbeat',
      level: 'warn',
      msg: 'Heartbeat ping failed',
      fields: { status: 503 },
    });
    expect(record.fields.err).toBeUndefined();
    expect(logOutput()).not.toContain(HEARTBEAT_URL);

    heartbeat.stop();
  });

  it('warns on a network failure without throwing, keeping the error fields', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit): Promise<Response> => {
      throw new Error('connect ECONNREFUSED');
    });

    const heartbeat = startHeartbeat(
      { isReady: () => true },
      { intervalMs: INTERVAL_MS, fetchImpl: fetchImpl as unknown as typeof fetch }
    );

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    const record = records()[0];
    expect(record).toMatchObject({
      scope: 'heartbeat',
      level: 'warn',
      msg: 'Heartbeat ping failed',
    });
    expect(record.fields.err).toMatchObject({ name: 'Error', message: 'connect ECONNREFUSED' });

    heartbeat.stop();
  });

  it('redacts the URL and host from a fetch failure and keeps only the summary', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit): Promise<Response> => {
      const error = new TypeError(`request to ${HEARTBEAT_URL} failed`);
      error.cause = Object.assign(
        new Error(`connect ECONNREFUSED ${HEARTBEAT_HOST}:443`),
        { code: 'ECONNREFUSED' }
      );
      throw error;
    });

    const heartbeat = startHeartbeat(
      { isReady: () => true },
      { intervalMs: INTERVAL_MS, fetchImpl: fetchImpl as unknown as typeof fetch }
    );

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    const record = records()[0];
    expect(record.fields.err).toEqual({
      name: 'TypeError',
      message: 'request to [redacted] failed',
      code: 'ECONNREFUSED',
    });
    expect(record.fields.err).not.toHaveProperty('stack');
    expect(record.fields.err).not.toHaveProperty('cause');
    const output = logOutput();
    expect(output).not.toContain(HEARTBEAT_URL);
    expect(output).not.toContain(HEARTBEAT_HOST);
    expect(output).not.toContain(HEARTBEAT_PATH);

    heartbeat.stop();
  });

  it('warns instead of rejecting when isReady() throws', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => okResponse());

    const heartbeat = startHeartbeat(
      {
        isReady: () => {
          throw new Error('client state unreadable');
        },
      },
      { intervalMs: INTERVAL_MS, fetchImpl: fetchImpl as unknown as typeof fetch }
    );

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(records()[0]).toMatchObject({
      scope: 'heartbeat',
      level: 'warn',
      msg: 'Heartbeat ping failed',
    });
    expect(records()[0].fields.err.message).toBe('client state unreadable');

    heartbeat.stop();
  });

  it('never writes the URL, its host or its path into the log', async () => {
    let call = 0;
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit): Promise<Response> => {
      call += 1;
      if (call === 1) return okResponse();
      if (call === 2) return failedResponse(500);
      throw new Error('fetch failed');
    });

    const heartbeat = startHeartbeat(
      { isReady: () => true },
      { intervalMs: INTERVAL_MS, fetchImpl: fetchImpl as unknown as typeof fetch }
    );

    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    const output = logOutput();
    expect(output).toContain('"scope":"heartbeat"');
    expect(output).not.toContain(HEARTBEAT_URL);
    expect(output).not.toContain(HEARTBEAT_HOST);
    expect(output).not.toContain(HEARTBEAT_PATH);

    heartbeat.stop();
  });

  it('disables itself with a debug line when HEARTBEAT_URL is unset', async () => {
    delete process.env.HEARTBEAT_URL;
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => okResponse());

    const heartbeat = startHeartbeat(
      { isReady: () => true },
      { intervalMs: INTERVAL_MS, fetchImpl: fetchImpl as unknown as typeof fetch }
    );

    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(records()).toMatchObject([
      {
        scope: 'heartbeat',
        level: 'debug',
        msg: 'Heartbeat disabled; HEARTBEAT_URL is not set',
      },
    ]);

    heartbeat.stop();
  });

  it('treats a blank HEARTBEAT_URL as unset', async () => {
    process.env.HEARTBEAT_URL = '   ';
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => okResponse());

    const heartbeat = startHeartbeat(
      { isReady: () => true },
      { intervalMs: INTERVAL_MS, fetchImpl: fetchImpl as unknown as typeof fetch }
    );

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(records()).toMatchObject([
      {
        scope: 'heartbeat',
        level: 'debug',
        msg: 'Heartbeat disabled; HEARTBEAT_URL is not set',
      },
    ]);

    heartbeat.stop();
  });

  it('disables itself with a warning when HEARTBEAT_URL is not http(s), without logging it', async () => {
    process.env.HEARTBEAT_URL = 'ftp://example.invalid/super-secret-path';
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => okResponse());

    const heartbeat = startHeartbeat(
      { isReady: () => true },
      { intervalMs: INTERVAL_MS, fetchImpl: fetchImpl as unknown as typeof fetch }
    );

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(records()).toMatchObject([
      {
        scope: 'heartbeat',
        level: 'warn',
        msg: 'Heartbeat disabled; HEARTBEAT_URL is not an http(s) URL',
      },
    ]);
    expect(logOutput()).not.toContain('super-secret-path');
    expect(logOutput()).not.toContain('example.invalid');

    heartbeat.stop();
  });

  it('unrefs the interval timer so the heartbeat cannot keep the process alive', () => {
    vi.useRealTimers();
    const unref = vi.fn();
    const fakeTimer = { unref } as unknown as NodeJS.Timeout;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(fakeTimer);
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {});

    const heartbeat = startHeartbeat(
      { isReady: () => true },
      { intervalMs: INTERVAL_MS, fetchImpl: vi.fn() as unknown as typeof fetch }
    );

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(unref).toHaveBeenCalledTimes(1);

    heartbeat.stop();
    expect(clearIntervalSpy).toHaveBeenCalledWith(fakeTimer);
  });
});
