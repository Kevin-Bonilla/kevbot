import type { Client } from 'discord.js';
import type { Logger } from '../logging/logger';

const DEFAULT_SEND_TIMEOUT_MS = 5_000;

export interface SendChannelMessageOptions {
  log: Logger;
  timeoutMs?: number;
  /** Warning when the channel is missing or not sendable. */
  unsendableMessage: string;
  /** Error when fetching or sending fails. */
  failureMessage: string;
}

/**
 * Posts one message to a channel by ID.
 *
 * `channels.fetch` rather than `channels.cache.get` so the send still works on
 * a cold cache. Every failure (missing channel, missing Send Messages
 * permission, hung request, Discord error) is logged and reported as false; the
 * caller decides what a failed send means for its own state.
 */
export async function sendChannelMessage(
  client: Client,
  channelId: string,
  content: string,
  options: SendChannelMessageOptions
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
  try {
    const channel = await withTimeout(client.channels.fetch(channelId), timeoutMs);
    if (!channel || !channel.isSendable()) {
      options.log.warn(options.unsendableMessage, { channelId });
      return false;
    }
    // Explicit <unknown>: channel.send() returns a union of Message<false> and
    // Message<true> promises, and inference would pin T to one arm of it.
    await withTimeout<unknown>(channel.send(content), timeoutMs);
    return true;
  } catch (err) {
    options.log.error(options.failureMessage, { channelId, err });
    return false;
  }
}

/** Rejects rather than hanging the caller on a wedged REST call. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
