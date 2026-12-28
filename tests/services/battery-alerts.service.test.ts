import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from 'discord.js';
import {
  batteryAlertStatePath,
  DEFAULT_BATTERY_ALERT_INTERVAL_MS,
  emptyBatteryAlertState,
  formatLowBatteryMessage,
  planBatteryAlerts,
  startBatteryAlerts,
  UNPLUGGED_MESSAGE,
} from '../../src/services/battery-alerts.service';
import type {
  BatteryAlertPlan,
  BatteryAlertState,
} from '../../src/services/battery-alerts.service';
import type { BatteryStatus } from '../../src/services/host-status.service';

const HOUR_MS = 60 * 60 * 1000;

const discharging = (percent: number): BatteryStatus => ({
  kind: 'battery',
  percent,
  state: 'discharging',
});

const charging = (percent: number): BatteryStatus => ({
  kind: 'battery',
  percent,
  state: 'charging',
});

function armed(): BatteryAlertState {
  return emptyBatteryAlertState();
}

function alertedAt(timestamp: number): BatteryAlertState {
  return {
    unplugged: { lastAlertAt: timestamp },
    lowBattery: { lastAlertAt: timestamp },
  };
}

function kinds(plan: BatteryAlertPlan): string[] {
  return plan.alerts.map((alert) => alert.kind);
}

interface FakeClientOptions {
  sendable?: boolean;
  failSends?: number;
}

function fakeClient(options: FakeClientOptions = {}): { client: Client; sent: string[] } {
  const sent: string[] = [];
  let failures = options.failSends ?? 0;
  const channel = {
    isSendable: () => options.sendable ?? true,
    send: async (content: string) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('send failed');
      }
      sent.push(content);
      return {};
    },
  };
  const client = {
    channels: {
      fetch: async () => channel,
    },
  } as unknown as Client;
  return { client, sent };
}

function writePersistedState(state: BatteryAlertState): void {
  fs.mkdirSync(path.dirname(batteryAlertStatePath()), { recursive: true });
  fs.writeFileSync(batteryAlertStatePath(), JSON.stringify(state));
}

function readPersistedState(): BatteryAlertState {
  return JSON.parse(fs.readFileSync(batteryAlertStatePath(), 'utf8')) as BatteryAlertState;
}

const savedEnv = { ...process.env };
let tempDir: string;
let logFile: string;

function records(): Record<string, any>[] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kevbot-battery-'));
  logFile = path.join(tempDir, 'kevbot.log');
  process.env = {
    ...savedEnv,
    LOG_FILE: logFile,
    LOG_LEVEL: 'debug',
    KEVBOT_DATA_DIR: path.join(tempDir, 'data'),
  };
  delete process.env.BATTERY_ALERT_INTERVAL_MS;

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

describe('battery alert messages', () => {
  it('formats the unplugged and low-battery copies', () => {
    expect(UNPLUGGED_MESSAGE).toBe('bro someone unplugged me');
    expect(formatLowBatteryMessage(18)).toBe("I don't feel so good… I'm fading — **18%**");
    expect(formatLowBatteryMessage(20)).toContain('**20%**');
  });
});

describe('planBatteryAlerts', () => {
  it('fires an unplug alert when armed and repeats only after the interval', () => {
    const first = planBatteryAlerts(discharging(80), armed(), 10_000, HOUR_MS);
    expect(kinds(first)).toEqual(['unplugged']);
    expect(first.alerts[0].message).toBe(UNPLUGGED_MESSAGE);
    expect(first.rearmed).toBe(false);

    const persisted: BatteryAlertState = {
      unplugged: { lastAlertAt: 10_000 },
      lowBattery: { lastAlertAt: null },
    };
    const tooSoon = planBatteryAlerts(discharging(80), persisted, 10_000 + HOUR_MS - 1, HOUR_MS);
    expect(tooSoon.alerts).toEqual([]);
    expect(tooSoon.state).toEqual(persisted);
    expect(tooSoon.rearmed).toBe(false);

    const due = planBatteryAlerts(discharging(80), persisted, 10_000 + HOUR_MS, HOUR_MS);
    expect(kinds(due)).toEqual(['unplugged']);
  });

  it('treats exactly 20% as low battery and sets both alerts when unplugged', () => {
    const atTwenty = planBatteryAlerts(discharging(20), armed(), 1_000, HOUR_MS);
    expect(kinds(atTwenty)).toEqual(['unplugged', 'lowBattery']);
    expect(atTwenty.alerts[1].message).toContain('20%');

    const belowTwenty = planBatteryAlerts(discharging(15), armed(), 1_000, HOUR_MS);
    expect(kinds(belowTwenty)).toEqual(['unplugged', 'lowBattery']);
    expect(belowTwenty.alerts[1].message).toBe(
      "I don't feel so good… I'm fading — **15%**"
    );

    const aboveTwenty = planBatteryAlerts(discharging(21), armed(), 1_000, HOUR_MS);
    expect(kinds(aboveTwenty)).toEqual(['unplugged']);
  });

  it('keeps both alert kinds independent', () => {
    const state: BatteryAlertState = {
      unplugged: { lastAlertAt: 1_000 },
      lowBattery: { lastAlertAt: null },
    };
    const plan = planBatteryAlerts(discharging(18), state, 2_000, HOUR_MS);
    expect(kinds(plan)).toEqual(['lowBattery']);
    expect(plan.state).toEqual(state);
  });

  it('stays quiet when plugged in and healthy', () => {
    for (const status of [
      charging(80),
      { kind: 'battery', percent: 100, state: 'full' },
      { kind: 'battery', percent: 75, state: 'not charging' },
    ] satisfies BatteryStatus[]) {
      const plan = planBatteryAlerts(status, armed(), 1_000, HOUR_MS);
      expect(plan.alerts).toEqual([]);
      expect(plan.state).toEqual(armed());
      expect(plan.rearmed).toBe(false);
    }
  });

  it('re-arms both alerts after charging and low battery after recovering above 20%', () => {
    const persisted = alertedAt(1_000);

    const pluggedIn = planBatteryAlerts(charging(50), persisted, 2_000, HOUR_MS);
    expect(pluggedIn.alerts).toEqual([]);
    expect(pluggedIn.state).toEqual(armed());
    expect(pluggedIn.rearmed).toBe(true);

    const recovered = planBatteryAlerts(discharging(55), persisted, 2_000, HOUR_MS);
    expect(recovered.alerts).toEqual([]);
    expect(recovered.rearmed).toBe(true);
    expect(recovered.state).toEqual({
      unplugged: { lastAlertAt: 1_000 },
      lowBattery: { lastAlertAt: null },
    });

    const dropsAgain = planBatteryAlerts(discharging(15), recovered.state, 3_000, HOUR_MS);
    expect(kinds(dropsAgain)).toEqual(['lowBattery']);
  });

  it('does not refire for unchanged state within the repeat interval', () => {
    const persisted = alertedAt(5_000);
    const plan = planBatteryAlerts(discharging(15), persisted, 6_000, HOUR_MS);
    expect(plan.alerts).toEqual([]);
    expect(plan.state).toEqual(persisted);
    expect(plan.rearmed).toBe(false);
  });

  it('treats missing battery data as a no-op that preserves persisted state', () => {
    const persisted = alertedAt(5_000);
    for (const status of [
      { kind: 'no-battery' },
      { kind: 'unavailable' },
    ] satisfies BatteryStatus[]) {
      const plan = planBatteryAlerts(status, persisted, 6_000, HOUR_MS);
      expect(plan.alerts).toEqual([]);
      expect(plan.state).toEqual(persisted);
      expect(plan.rearmed).toBe(false);
    }
  });
});

describe('startBatteryAlerts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-27T00:00:00Z'));
  });

  it('runs an initial check and then repeats hourly while the condition persists', async () => {
    const { client, sent } = fakeClient();

    const scheduler = startBatteryAlerts(client, {
      readBatteryStatus: () => discharging(80),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([UNPLUGGED_MESSAGE]);
    expect(readPersistedState().unplugged.lastAlertAt).toBe(Date.now());

    await vi.advanceTimersByTimeAsync(DEFAULT_BATTERY_ALERT_INTERVAL_MS - 1);
    expect(sent).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([UNPLUGGED_MESSAGE, UNPLUGGED_MESSAGE]);

    scheduler.stop();
  });

  it('shares one check for unplug and low battery at 15%', async () => {
    const { client, sent } = fakeClient();

    const scheduler = startBatteryAlerts(client, {
      readBatteryStatus: () => discharging(15),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([
      UNPLUGGED_MESSAGE,
      "I don't feel so good… I'm fading — **15%**",
    ]);
    const persisted = readPersistedState();
    expect(persisted.unplugged.lastAlertAt).toBe(Date.now());
    expect(persisted.lowBattery.lastAlertAt).toBe(Date.now());

    scheduler.stop();
  });

  it('stops checking after stop()', async () => {
    const { client, sent } = fakeClient();

    const scheduler = startBatteryAlerts(client, {
      readBatteryStatus: () => discharging(80),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);

    scheduler.stop();
    await vi.advanceTimersByTimeAsync(DEFAULT_BATTERY_ALERT_INTERVAL_MS * 3);
    expect(sent).toHaveLength(1);
  });

  it('keeps checking after a read throws', async () => {
    const { client, sent } = fakeClient();
    let calls = 0;

    const scheduler = startBatteryAlerts(client, {
      readBatteryStatus: () => {
        calls += 1;
        if (calls === 1) throw new Error('sysfs unavailable');
        return discharging(80);
      },
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([]);
    expect(records()).toContainEqual(
      expect.objectContaining({
        scope: 'battery',
        level: 'warn',
        msg: 'Battery status check failed',
      })
    );

    await vi.advanceTimersByTimeAsync(DEFAULT_BATTERY_ALERT_INTERVAL_MS);
    expect(sent).toEqual([UNPLUGGED_MESSAGE]);

    scheduler.stop();
  });

  it('does not mark a failed send as sent and retries on the next check', async () => {
    const { client, sent } = fakeClient({ failSends: 1 });

    const scheduler = startBatteryAlerts(client, {
      readBatteryStatus: () => discharging(80),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([]);
    expect(fs.existsSync(batteryAlertStatePath())).toBe(false);

    await vi.advanceTimersByTimeAsync(DEFAULT_BATTERY_ALERT_INTERVAL_MS);
    expect(sent).toEqual([UNPLUGGED_MESSAGE]);
    expect(readPersistedState().unplugged.lastAlertAt).toBe(Date.now());

    scheduler.stop();
  });

  it('does not refire on startup when persisted state is within the repeat interval', async () => {
    writePersistedState(alertedAt(Date.now() - 1_000));
    const { client, sent } = fakeClient();

    const scheduler = startBatteryAlerts(client, {
      readBatteryStatus: () => discharging(80),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([]);

    scheduler.stop();
  });

  it('alerts on the first check when a condition is true with no persisted timestamp', async () => {
    writePersistedState({
      unplugged: { lastAlertAt: null },
      lowBattery: { lastAlertAt: null },
    });
    const { client, sent } = fakeClient();

    const scheduler = startBatteryAlerts(client, {
      readBatteryStatus: () => discharging(80),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([UNPLUGGED_MESSAGE]);

    scheduler.stop();
  });

  it('re-arms persisted state after charging and persists it', async () => {
    writePersistedState(alertedAt(Date.now() - 1_000));
    const { client, sent } = fakeClient();

    const scheduler = startBatteryAlerts(client, {
      readBatteryStatus: () => charging(80),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([]);
    expect(readPersistedState()).toEqual(armed());

    scheduler.stop();
  });

  it('treats a corrupt state file as default and logs a warning', async () => {
    fs.mkdirSync(path.dirname(batteryAlertStatePath()), { recursive: true });
    fs.writeFileSync(batteryAlertStatePath(), 'not json');
    const { client, sent } = fakeClient();

    const scheduler = startBatteryAlerts(client, {
      readBatteryStatus: () => discharging(80),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([UNPLUGGED_MESSAGE]);
    expect(records()).toContainEqual(
      expect.objectContaining({
        scope: 'battery',
        level: 'warn',
        msg: 'Ignoring an unreadable battery alert state',
      })
    );

    scheduler.stop();
  });

  it('no-ops on missing battery data, preserves state, and warns once', async () => {
    const persisted = alertedAt(Date.now() - 1_000);
    writePersistedState(persisted);
    const { client, sent } = fakeClient();
    let status: BatteryStatus = { kind: 'unavailable' };

    const scheduler = startBatteryAlerts(client, {
      readBatteryStatus: () => status,
    });

    await vi.advanceTimersByTimeAsync(0);
    status = { kind: 'no-battery' };
    await vi.advanceTimersByTimeAsync(DEFAULT_BATTERY_ALERT_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(DEFAULT_BATTERY_ALERT_INTERVAL_MS);

    expect(sent).toEqual([]);
    expect(readPersistedState()).toEqual(persisted);
    const missingWarnings = records().filter(
      (record) => record.msg === 'Battery status is unavailable; skipping battery alert checks'
    );
    expect(missingWarnings).toHaveLength(1);
    expect(missingWarnings[0]).toMatchObject({ scope: 'battery', level: 'warn' });

    scheduler.stop();
  });

  it('accepts a shortened interval option', async () => {
    const { client, sent } = fakeClient();

    const scheduler = startBatteryAlerts(client, {
      intervalMs: 5_000,
      readBatteryStatus: () => discharging(80),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(2);

    scheduler.stop();
  });

  it('reads the interval from BATTERY_ALERT_INTERVAL_MS and falls back when invalid', () => {
    vi.useRealTimers();

    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue({
      unref: vi.fn(),
    } as unknown as NodeJS.Timeout);
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {});

    process.env.BATTERY_ALERT_INTERVAL_MS = '1234';
    const fromEnv = startBatteryAlerts(fakeClient().client, {
      readBatteryStatus: () => ({ kind: 'no-battery' }),
    });
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 1234);
    fromEnv.stop();

    for (const invalid of ['0', '-50', 'nope']) {
      setIntervalSpy.mockClear();
      process.env.BATTERY_ALERT_INTERVAL_MS = invalid;
      const fallback = startBatteryAlerts(fakeClient().client, {
        readBatteryStatus: () => ({ kind: 'no-battery' }),
      });
      expect(setIntervalSpy).toHaveBeenCalledWith(
        expect.any(Function),
        DEFAULT_BATTERY_ALERT_INTERVAL_MS
      );
      fallback.stop();
    }
    expect(clearIntervalSpy).toHaveBeenCalled();
  });

  it('unrefs the interval timer', async () => {
    vi.useRealTimers();
    const unref = vi.fn();
    const fakeTimer = { unref } as unknown as NodeJS.Timeout;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue(fakeTimer);
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => {});

    const scheduler = startBatteryAlerts(fakeClient().client, {
      readBatteryStatus: () => ({ kind: 'no-battery' }),
    });

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(unref).toHaveBeenCalledTimes(1);

    scheduler.stop();
    expect(clearIntervalSpy).toHaveBeenCalledWith(fakeTimer);
  });
});
