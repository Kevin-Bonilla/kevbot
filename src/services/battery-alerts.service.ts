import fs from 'node:fs';
import path from 'node:path';
import type { Client } from 'discord.js';
import { ADMIN_CHANNELS } from '../config/admin-channels';
import { createLogger } from '../logging/logger';
import { readBatteryStatus, type BatteryStatus } from './host-status.service';
import { sendChannelMessage } from './discord-channel.service';

const log = createLogger('battery');

const ALERT_CHANNEL_ID = ADMIN_CHANNELS.kevinsAiChamber;

export const LOW_BATTERY_THRESHOLD_PERCENT = 20;
export const DEFAULT_BATTERY_ALERT_INTERVAL_MS = 60 * 60 * 1000;
export const UNPLUGGED_MESSAGE = 'bro someone unplugged me';

export function formatLowBatteryMessage(percent: number): string {
  return `I don't feel so good… I'm fading — **${percent}%**`;
}

export type BatteryAlertKind = 'unplugged' | 'lowBattery';

const ALERT_KINDS: readonly BatteryAlertKind[] = ['unplugged', 'lowBattery'];

export interface BatteryAlertKindState {
  /** Epoch ms of the last sent alert, or null when the alert is armed. */
  lastAlertAt: number | null;
}

export interface BatteryAlertState {
  unplugged: BatteryAlertKindState;
  lowBattery: BatteryAlertKindState;
}

export interface BatteryAlert {
  kind: BatteryAlertKind;
  message: string;
}

export interface BatteryAlertPlan {
  /** Alerts due on this check, in send order. */
  alerts: BatteryAlert[];
  /** State with re-arms applied; sent alerts are stamped by the caller after a successful send. */
  state: BatteryAlertState;
  /** True when a cleared condition changed the state and must be persisted. */
  rearmed: boolean;
}

export interface BatteryAlertSchedulerOptions {
  intervalMs?: number;
  readBatteryStatus?: () => BatteryStatus;
  now?: () => number;
}

export function emptyBatteryAlertState(): BatteryAlertState {
  return {
    unplugged: { lastAlertAt: null },
    lowBattery: { lastAlertAt: null },
  };
}

function isDue(lastAlertAt: number | null, now: number, repeatIntervalMs: number): boolean {
  return lastAlertAt === null || now - lastAlertAt >= repeatIntervalMs;
}

/**
 * Decides what to alert on for one battery reading.
 *
 * Missing battery data is a no-op that preserves persisted timestamps. For a
 * real reading, each alert kind is independent: a false condition re-arms the
 * alert, and a true condition is due when the alert is armed or the repeat
 * interval has elapsed since the last sent alert.
 */
export function planBatteryAlerts(
  status: BatteryStatus,
  state: BatteryAlertState,
  now: number,
  repeatIntervalMs: number
): BatteryAlertPlan {
  if (status.kind !== 'battery') {
    return { alerts: [], state, rearmed: false };
  }

  const discharging = status.state === 'discharging';
  const conditions: Record<BatteryAlertKind, boolean> = {
    unplugged: discharging,
    lowBattery: discharging && status.percent <= LOW_BATTERY_THRESHOLD_PERCENT,
  };

  const nextState: BatteryAlertState = {
    unplugged: { ...state.unplugged },
    lowBattery: { ...state.lowBattery },
  };
  const alerts: BatteryAlert[] = [];
  let rearmed = false;

  for (const kind of ALERT_KINDS) {
    if (!conditions[kind]) {
      if (nextState[kind].lastAlertAt !== null) {
        nextState[kind].lastAlertAt = null;
        rearmed = true;
      }
      continue;
    }
    if (isDue(state[kind].lastAlertAt, now, repeatIntervalMs)) {
      alerts.push({
        kind,
        message: kind === 'unplugged' ? UNPLUGGED_MESSAGE : formatLowBatteryMessage(status.percent),
      });
    }
  }

  return { alerts, state: nextState, rearmed };
}

/**
 * Absolute path to the persisted alert timestamps. KEVBOT_DATA_DIR is honoured
 * for the same reason as in deployment.service.ts: tests point at a temp dir
 * instead of the data/ directory shared with the running bot.
 */
export function batteryAlertStatePath(): string {
  const dir = process.env.KEVBOT_DATA_DIR
    ? path.resolve(process.env.KEVBOT_DATA_DIR)
    : path.resolve(__dirname, '../../data');
  return path.join(dir, 'battery-alerts.json');
}

function parseTimestamp(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new Error('lastAlertAt must be a finite number or null');
}

function parseState(raw: string): BatteryAlertState {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const readKind = (kind: BatteryAlertKind): BatteryAlertKindState => {
    const value = parsed[kind];
    if (typeof value !== 'object' || value === null) {
      throw new Error(`missing "${kind}" state`);
    }
    return { lastAlertAt: parseTimestamp((value as { lastAlertAt?: unknown }).lastAlertAt) };
  };
  return {
    unplugged: readKind('unplugged'),
    lowBattery: readKind('lowBattery'),
  };
}

/**
 * Reads persisted timestamps. A missing file means a fresh start with armed
 * alerts; a corrupt one is treated the same and logged so the next write
 * replaces it instead of failing every check.
 */
function loadState(): BatteryAlertState {
  const file = batteryAlertStatePath();
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn('Could not read the battery alert state; assuming defaults', { file, err });
    }
    return emptyBatteryAlertState();
  }

  try {
    return parseState(raw);
  } catch (err) {
    log.warn('Ignoring an unreadable battery alert state', { file, err });
    return emptyBatteryAlertState();
  }
}

/** Atomic write: a SIGKILL mid-write must not leave half a JSON document. */
function saveState(state: BatteryAlertState): void {
  const file = batteryAlertStatePath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, file);
  } catch (err) {
    log.warn('Could not write the battery alert state', { file, err });
  }
}

function resolveIntervalMs(override: number | undefined): number {
  if (override !== undefined) {
    return Number.isFinite(override) && override > 0 ? override : DEFAULT_BATTERY_ALERT_INTERVAL_MS;
  }

  const raw = (process.env.BATTERY_ALERT_INTERVAL_MS ?? '').trim();
  if (!raw) return DEFAULT_BATTERY_ALERT_INTERVAL_MS;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  log.warn('Ignoring invalid BATTERY_ALERT_INTERVAL_MS; using the default hourly interval', {
    value: raw,
  });
  return DEFAULT_BATTERY_ALERT_INTERVAL_MS;
}

let warnedMissingData = false;

function warnMissingDataOnce(kind: 'no-battery' | 'unavailable'): void {
  if (warnedMissingData) return;
  warnedMissingData = true;
  log.warn('Battery status is unavailable; skipping battery alert checks', { kind });
}

export function startBatteryAlerts(
  client: Client,
  options: BatteryAlertSchedulerOptions = {}
): { stop(): void } {
  const intervalMs = resolveIntervalMs(options.intervalMs);
  const readStatus = options.readBatteryStatus ?? readBatteryStatus;
  const now = options.now ?? Date.now;

  let state = loadState();
  let stopped = false;
  let checking = false;

  const runCheck = async (): Promise<void> => {
    if (stopped || checking) return;
    checking = true;
    try {
      let status: BatteryStatus;
      try {
        status = readStatus();
      } catch (err) {
        log.warn('Battery status check failed', { err });
        return;
      }

      if (status.kind !== 'battery') {
        warnMissingDataOnce(status.kind);
        return;
      }

      const current = now();
      const plan = planBatteryAlerts(status, state, current, intervalMs);
      state = plan.state;
      if (plan.rearmed) saveState(state);

      for (const alert of plan.alerts) {
        const sent = await sendChannelMessage(client, ALERT_CHANNEL_ID, alert.message, {
          log,
          unsendableMessage:
            'Battery alert channel is missing or not sendable; ' +
            'check the bot is still in the guild and can post there',
          failureMessage: 'Could not post the battery alert',
        });
        if (!sent) continue;
        state = { ...state, [alert.kind]: { lastAlertAt: current } };
        saveState(state);
        log.info('Posted battery alert', { kind: alert.kind, channelId: ALERT_CHANNEL_ID });
      }
    } catch (err) {
      log.warn('Battery alert check failed', { err });
    } finally {
      checking = false;
    }
  };

  const timer = setInterval(() => {
    void runCheck();
  }, intervalMs);
  timer.unref();
  void runCheck();

  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
