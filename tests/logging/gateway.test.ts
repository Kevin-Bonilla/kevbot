import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from 'discord.js';
import { attachGatewayLogging } from '../../src/logging/gateway';

/**
 * Gateway logging tests.
 *
 * The old `disconnect` / `reconnecting` listeners were dead: discord.js emits
 * shard-level lifecycle events with different names and payloads. A fake
 * EventEmitter is enough to prove the wiring because the logger only reads the
 * listener arguments; the JSON Lines file is the observable result.
 */

const savedEnv = { ...process.env };
let tempDir: string;
let logFile: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kevbot-gateway-'));
  logFile = path.join(tempDir, 'kevbot.log');
  process.env = { ...savedEnv, LOG_FILE: logFile, LOG_LEVEL: 'debug' };

  // The assertions read the JSON file; keep the console copy quiet.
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

/** An EventEmitter wearing a Client's type, wired exactly like src/index.ts does. */
function fakeClient(onUnrecoverableDisconnect?: () => void): EventEmitter {
  const emitter = new EventEmitter();
  attachGatewayLogging(emitter as unknown as Client, { onUnrecoverableDisconnect });
  return emitter;
}

function records(): Record<string, any>[] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe('attachGatewayLogging', () => {
  it('logs error on shardDisconnect and reports it as unrecoverable', () => {
    const onUnrecoverableDisconnect = vi.fn();
    const client = fakeClient(onUnrecoverableDisconnect);

    client.emit(
      'shardDisconnect',
      { code: 4004, reason: 'Authentication failed', wasClean: false },
      2
    );

    expect(records()).toHaveLength(1);
    expect(records()[0]).toMatchObject({
      scope: 'bot',
      level: 'error',
      msg: 'Gateway shard disconnected; discord.js will not reconnect it',
      fields: {
        shardId: 2,
        code: 4004,
        reason: 'Authentication failed',
        wasClean: false,
      },
    });
    expect(onUnrecoverableDisconnect).toHaveBeenCalledTimes(1);
  });

  it('warns on shardReconnecting with the shard id and does not exit', () => {
    const onUnrecoverableDisconnect = vi.fn();
    const client = fakeClient(onUnrecoverableDisconnect);

    client.emit('shardReconnecting', 1);

    expect(records()).toMatchObject([
      {
        scope: 'bot',
        level: 'warn',
        msg: 'Gateway shard reconnecting',
        fields: { shardId: 1 },
      },
    ]);
    expect(onUnrecoverableDisconnect).not.toHaveBeenCalled();
  });

  it('logs info on shardReady', () => {
    const client = fakeClient();

    client.emit('shardReady', 0, new Set(['111111111111111111']));

    expect(records()).toMatchObject([
      { scope: 'bot', level: 'info', msg: 'Gateway shard ready', fields: { shardId: 0 } },
    ]);
  });

  it('logs info on shardResume with the replayed event count', () => {
    const client = fakeClient();

    client.emit('shardResume', 3, 17);

    expect(records()).toMatchObject([
      {
        scope: 'bot',
        level: 'info',
        msg: 'Gateway shard resumed',
        fields: { shardId: 3, replayedEvents: 17 },
      },
    ]);
  });

  it('logs error on shardError with the shard id and the Error fields', () => {
    const client = fakeClient();

    client.emit('shardError', new Error('socket hang up'), 4);

    const record = records()[0];
    expect(record).toMatchObject({
      scope: 'bot',
      level: 'error',
      msg: 'Gateway shard error',
      fields: { shardId: 4 },
    });
    expect(record.fields.err).toMatchObject({ name: 'Error', message: 'socket hang up' });
    expect(record.fields.err.stack).toContain('socket hang up');
  });

  it('logs error on error with the Error fields', () => {
    const client = fakeClient();

    client.emit('error', new Error('client boom'));

    const record = records()[0];
    expect(record).toMatchObject({ scope: 'bot', level: 'error', msg: 'Discord client error' });
    expect(record.fields.err).toMatchObject({ name: 'Error', message: 'client boom' });
    expect(record.fields.err.stack).toContain('client boom');
  });

  it('does not listen for the dead disconnect / reconnecting event names', () => {
    const client = fakeClient();

    client.emit('disconnect');
    client.emit('reconnecting');
    client.emit('disconnect', { code: 4004, reason: 'Authentication failed', wasClean: false }, 0);

    expect(records()).toEqual([]);
  });
});
