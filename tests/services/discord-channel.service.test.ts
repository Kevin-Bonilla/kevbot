import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'discord.js';
import { sendChannelMessage } from '../../src/services/discord-channel.service';
import type { Logger } from '../../src/logging/logger';

const CHANNEL_ID = '1552121753692667977';

function fakeLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function fakeClient(options: {
  sendable?: boolean;
  fetchThrows?: boolean;
  sendThrows?: boolean;
  neverResolves?: boolean;
} = {}): { client: Client; sent: string[] } {
  const sent: string[] = [];
  const channel = {
    isSendable: () => options.sendable ?? true,
    send: async (content: string) => {
      if (options.sendThrows) throw new Error('send failed');
      sent.push(content);
      return {};
    },
  };
  const client = {
    channels: {
      fetch: async () => {
        if (options.neverResolves) return new Promise(() => {});
        if (options.fetchThrows) throw new Error('fetch failed');
        return channel;
      },
    },
  } as unknown as Client;
  return { client, sent };
}

const options = (log: Logger) => ({
  log,
  unsendableMessage: 'channel not sendable',
  failureMessage: 'could not send',
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('sendChannelMessage', () => {
  it('sends content and reports success', async () => {
    const log = fakeLogger();
    const { client, sent } = fakeClient();

    await expect(sendChannelMessage(client, CHANNEL_ID, 'hello', options(log))).resolves.toBe(true);
    expect(sent).toEqual(['hello']);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it('reports a missing or unsendable channel without sending', async () => {
    const log = fakeLogger();
    const { client, sent } = fakeClient({ sendable: false });

    await expect(sendChannelMessage(client, CHANNEL_ID, 'hello', options(log))).resolves.toBe(
      false
    );
    expect(sent).toEqual([]);
    expect(log.warn).toHaveBeenCalledWith('channel not sendable', { channelId: CHANNEL_ID });
  });

  it('logs and returns false when fetch throws', async () => {
    const log = fakeLogger();
    const { client } = fakeClient({ fetchThrows: true });

    await expect(sendChannelMessage(client, CHANNEL_ID, 'hello', options(log))).resolves.toBe(
      false
    );
    expect(log.error).toHaveBeenCalledWith('could not send', {
      channelId: CHANNEL_ID,
      err: expect.any(Error),
    });
  });

  it('logs and returns false when send throws', async () => {
    const log = fakeLogger();
    const { client } = fakeClient({ sendThrows: true });

    await expect(sendChannelMessage(client, CHANNEL_ID, 'hello', options(log))).resolves.toBe(
      false
    );
    expect(log.error).toHaveBeenCalledWith('could not send', {
      channelId: CHANNEL_ID,
      err: expect.any(Error),
    });
  });

  it('bounds a hung request with the timeout and returns false', async () => {
    vi.useFakeTimers();
    const log = fakeLogger();
    const { client } = fakeClient({ neverResolves: true });

    const pending = sendChannelMessage(client, CHANNEL_ID, 'hello', {
      ...options(log),
      timeoutMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toBe(false);
    expect(log.error).toHaveBeenCalledWith('could not send', {
      channelId: CHANNEL_ID,
      err: expect.objectContaining({ message: 'timed out after 1000ms' }),
    });
  });
});
