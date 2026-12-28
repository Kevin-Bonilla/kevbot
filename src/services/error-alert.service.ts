import { ADMIN_CHANNELS } from '../config/admin-channels';
import { formatFieldEntries } from '../logging/log-fields';
import {
  createLogger,
  subscribeToErrorLogs,
  type ErrorLogRecord,
} from '../logging/logger';

const log = createLogger('error-alert');

const ALERT_CHANNEL_ID = ADMIN_CHANNELS.kevinsAiChamber;

const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;

/** Discord's hard limit is 2000 characters; leave room for two-byte chars. */
const MAX_ALERT_LENGTH = 1900;

const TRUNCATION_MARKER = '\n… [truncated]';

export interface ErrorAlertClient {
  isReady(): boolean;
  channels: {
    fetch(channelId: string): Promise<unknown>;
  };
}

interface SendableChannel {
  isSendable(): boolean;
  send(message: {
    content: string;
    allowedMentions: { parse: [] };
  }): Promise<unknown>;
}

export function formatErrorAlert(record: ErrorLogRecord, suppressedCount: number): string {
  const scope = record.scope || 'root';
  const lines = [
    `**Error alert** [${scope}]`,
    record.message,
    `Time: ${formatTime(record.time)}`,
  ];
  if (suppressedCount > 0) {
    const errors = suppressedCount === 1 ? 'error' : 'errors';
    lines.push(`Suppressed: ${suppressedCount} earlier ${errors} during cooldown`);
  }
  const fieldEntries = formatFieldEntries(record.fields);
  if (fieldEntries.length > 0) lines.push(fieldEntries.join('\n'));
  return truncateAlert(lines.join('\n'));
}

export function startErrorAlerts(
  client: ErrorAlertClient,
  options?: { cooldownMs?: number; now?: () => number }
): { stop(): void } {
  const cooldownMs = options?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const now = options?.now ?? Date.now;

  let cooldownUntil = 0;
  let suppressedCount = 0;
  let stopped = false;

  const unsubscribe = subscribeToErrorLogs((record) => {
    if (stopped) return;
    try {
      if (!client.isReady()) return;
      const current = now();
      if (current < cooldownUntil) {
        suppressedCount += 1;
        return;
      }
      const suppressed = suppressedCount;
      suppressedCount = 0;
      cooldownUntil = current + cooldownMs;
      void sendAlert(client, formatErrorAlert(record, suppressed));
    } catch (err) {
      log.warn('Error alert handler failed', { err });
    }
  });

  return {
    stop() {
      stopped = true;
      unsubscribe();
    },
  };
}

async function sendAlert(client: ErrorAlertClient, content: string): Promise<void> {
  try {
    const channel = await client.channels.fetch(ALERT_CHANNEL_ID);
    const sendable = asSendableChannel(channel);
    if (!sendable) {
      log.warn('Error alert channel is missing or not sendable', {
        channelId: ALERT_CHANNEL_ID,
      });
      return;
    }
    await sendable.send({ content, allowedMentions: { parse: [] } });
  } catch (err) {
    log.warn('Failed to send error alert to Discord', {
      channelId: ALERT_CHANNEL_ID,
      err,
    });
  }
}

function asSendableChannel(channel: unknown): SendableChannel | null {
  if (typeof channel !== 'object' || channel === null) return null;
  const candidate = channel as Partial<SendableChannel>;
  if (typeof candidate.send !== 'function') return null;
  if (typeof candidate.isSendable === 'function' && !candidate.isSendable.call(channel)) {
    return null;
  }
  return channel as SendableChannel;
}

function formatTime(time: Date): string {
  try {
    return time.toISOString();
  } catch {
    return String(time);
  }
}

function truncateAlert(content: string): string {
  if (content.length <= MAX_ALERT_LENGTH) return content;
  let cut = MAX_ALERT_LENGTH - TRUNCATION_MARKER.length;
  if (cut > 0) {
    const last = content.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  }
  return content.slice(0, cut) + TRUNCATION_MARKER;
}
