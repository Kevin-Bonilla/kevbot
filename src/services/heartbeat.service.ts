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
 *   - A tick only pings when the gateway is ready; a bot alive but deaf is not
 *     healthy, so the pings stop and the external check alerts.
 *   - The URL is a secret (anyone who has it can fake liveness). It is never
 *     logged, not even its path or UUID; only the HTTP status or the error is.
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

  if (!isHttpUrl(url)) {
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

      if (response.ok) {
        log.debug('Heartbeat ping succeeded', { status: response.status });
      } else {
        log.warn('Heartbeat ping failed', { status: response.status });
      }
    } catch (err) {
      // Network failure, timeout, or a throwing isReady(): still just a failed
      // ping. It must never reject and become an unhandled rejection.
      log.warn('Heartbeat ping failed', { err });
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

/** True only for an absolute http(s) URL; anything else cannot be a ping URL. */
function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}
