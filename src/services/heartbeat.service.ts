import { createLogger } from '../logging/logger';

const log = createLogger('heartbeat');

/** Five minutes: the period documented for the healthchecks.io check. */
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;

/** A ping that takes longer than this is a failure, not something to wait on. */
const PING_TIMEOUT_MS = 5000;

/**
 * Dead-man's-switch heartbeat.
 *
 * The bot GETs HEARTBEAT_URL (healthchecks.io or any ping URL) on a timer, and
 * the external service alerts when the pings stop. Missed pings cover a
 * crashed or wedged process, a bad token that never reaches ready, a crash
 * loop, and a host that lost power or network.
 *
 * Rules that make the signal trustworthy:
 *   - The first ping happens ONLY after one full interval. Pinging at startup
 *     would make a crash loop that never stays ready look healthy.
 *   - A tick only pings when the gateway reports ready. An unrecoverable shard
 *     disconnect exits the process (see logging/gateway.ts), so pings stop when
 *     the bot is deaf.
 *   - The URL is a secret (anyone who has it can fake liveness). It is never
 *     logged, not even its path or UUID; a failed ping logs the HTTP status or
 *     a redacted error summary (name, message, code).
 *   - The timer is unref'd, so it cannot by itself keep the process alive, and
 *     stop() clears it for a clean shutdown.
 *
 * The URL is read once at start; changing HEARTBEAT_URL requires a restart.
 */
export function startHeartbeat(
  client: { isReady(): boolean },
  options?: { intervalMs?: number; fetchImpl?: typeof fetch }
): { stop(): void } {
  const url = (process.env.HEARTBEAT_URL ?? '').trim();

  if (!url) {
    log.debug('Heartbeat disabled; HEARTBEAT_URL is not set');
    return { stop() {} };
  }

  const target = parseHttpUrl(url);
  if (!target) {
    // Deliberately not the URL: a malformed value can still be a real ping URL
    // with a typo, and the log is readable by anyone with journal access.
    log.warn('Heartbeat disabled; HEARTBEAT_URL is not an http(s) URL');
    return { stop() {} };
  }

  const intervalMs = options?.intervalMs ?? DEFAULT_INTERVAL_MS;
  const fetchImpl = options?.fetchImpl ?? fetch;

  const ping = async (): Promise<void> => {
    try {
      if (!client.isReady()) {
        log.debug('Heartbeat skipped; client is not ready');
        return;
      }

      const response = await fetchImpl(url, {
        method: 'GET',
        signal: AbortSignal.timeout(PING_TIMEOUT_MS),
      });

      // Nothing reads the body; cancel it so the HTTP connection is released.
      try {
        await response.body?.cancel();
      } catch {
        // Only the status matters; a failed cancel does not change the result.
      }

      if (response.ok) {
        log.debug('Heartbeat ping succeeded', { status: response.status });
      } else {
        log.warn('Heartbeat ping failed', { status: response.status });
      }
    } catch (err) {
      // Network failure, timeout, or a throwing isReady(): still just a failed
      // ping. It must never reject and become an unhandled rejection. A fetch
      // error's cause names the target host and port, so log a redacted summary
      // instead of the raw Error.
      log.warn('Heartbeat ping failed', { err: describeError(err, target) });
    }
  };

  const timer = setInterval(() => {
    void ping();
  }, intervalMs);
  timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
  };
}

/** The parsed URL when it is an absolute http(s) URL, otherwise null. */
function parseHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * A short error summary that cannot leak the ping URL. Drops the stack and
 * cause (a fetch cause includes the target host) and redacts the URL and host
 * from any message, in case a library error quotes them.
 */
function describeError(err: unknown, target: URL): { name?: string; message?: string; code?: string } {
  try {
    if (!(err instanceof Error)) {
      return { message: redact(String(err), target) };
    }

    const cause = (err as { cause?: unknown }).cause;
    const code = extractStringCode(cause) ?? extractStringCode(err);
    const summary: { name?: string; message?: string; code?: string } = {
      name: err.name,
      message: redact(err.message, target),
    };
    if (code) summary.code = code;
    return summary;
  } catch {
    return { message: '[unprintable error]' };
  }
}

function extractStringCode(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    const code = (value as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

function redact(value: string, target: URL): string {
  let out = value;
  for (const secret of [target.href, target.host, target.pathname]) {
    if (secret.length > 1 && out.includes(secret)) out = out.split(secret).join('[redacted]');
  }
  return out;
}
