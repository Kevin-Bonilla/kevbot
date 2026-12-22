import type { Client, CloseEvent } from 'discord.js';
import { createLogger } from './logger';

const log = createLogger('bot');

/**
 * Wires discord.js's real gateway lifecycle events to the bot logger.
 *
 * The old handlers listened for `disconnect` and `reconnecting`, which the
 * Client never emits (they belonged to the message-command era's socket
 * code), so a gateway drop was silent. The events below are the ones
 * discord.js actually emits, with their real payloads:
 *
 *   - shardDisconnect (close code, reason, wasClean, shardId) — the shard will
 *     not reconnect on its own. It is logged at error and the caller exits so
 *     systemd restarts the bot; `Client.isReady()` stays true for this state,
 *     so the heartbeat alone would keep pinging a deaf process.
 *   - shardReconnecting (shardId) — discord.js is reconnecting or
 *     re-identifying after a recoverable drop.
 *   - shardReady (shardId) and shardResume (shardId, replayedEvents) — the
 *     connection is back; replayedEvents says how much was missed.
 *   - shardError (err, shardId) and error (err) — connection and client-level
 *     errors that would otherwise be unhandled.
 *
 * discord.js declares an `invalidated` event but never emits it in 14.27, so
 * there is no listener for it. The heartbeat covers a client that stops
 * reporting ready.
 *
 * Taking a `Client` keeps the listener payloads type-checked against
 * discord.js's ClientEvents map; tests pass an EventEmitter cast through
 * `as unknown as Client` and emit these same event names.
 */
export interface GatewayLoggingOptions {
  /** Called after an unrecoverable shard disconnect has been logged. */
  onUnrecoverableDisconnect?: () => void;
}

export function attachGatewayLogging(client: Client, options: GatewayLoggingOptions = {}): void {
  client.on('shardDisconnect', (closeEvent: CloseEvent, shardId: number) => {
    log.error('Gateway shard disconnected; discord.js will not reconnect it', {
      shardId,
      code: closeEvent.code,
      reason: closeEvent.reason,
      wasClean: closeEvent.wasClean,
    });
    options.onUnrecoverableDisconnect?.();
  });

  client.on('shardReconnecting', (shardId: number) => {
    log.warn('Gateway shard reconnecting', { shardId });
  });

  client.on('shardReady', (shardId: number) => {
    log.info('Gateway shard ready', { shardId });
  });

  client.on('shardResume', (shardId: number, replayedEvents: number) => {
    log.info('Gateway shard resumed', { shardId, replayedEvents });
  });

  client.on('shardError', (err: Error, shardId: number) => {
    log.error('Gateway shard error', { shardId, err });
  });

  client.on('error', (err: Error) => {
    log.error('Discord client error', { err });
  });
}
