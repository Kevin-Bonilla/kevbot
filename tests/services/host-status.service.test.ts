import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  formatBattery,
  formatNetwork,
  readBatteryStatus,
  readHostStatus,
  readNetworkStatus,
} from '../../src/services/host-status.service';
import type {
  BatteryState,
  BatteryStatus,
  NetworkStatus,
} from '../../src/services/host-status.service';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kevbot-host-status-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const powerSupplyDir = (): string => path.join(tmpDir, 'power_supply');
const routeFile = (): string => path.join(tmpDir, 'proc', 'route');
const netClassDir = (): string => path.join(tmpDir, 'net');

function writeBatteryEntry(
  name: string,
  options: { capacity?: string; status?: string } = {}
): void {
  const entryDir = path.join(powerSupplyDir(), name);
  fs.mkdirSync(entryDir, { recursive: true });
  if (options.capacity !== undefined) {
    fs.writeFileSync(path.join(entryDir, 'capacity'), options.capacity);
  }
  if (options.status !== undefined) {
    fs.writeFileSync(path.join(entryDir, 'status'), options.status);
  }
}

function writeInterface(
  name: string,
  options: {
    type?: string;
    wireless?: boolean;
    device?: 'symlink' | 'directory';
  } = {}
): void {
  const interfaceDir = path.join(netClassDir(), name);
  fs.mkdirSync(interfaceDir, { recursive: true });
  if (options.type !== undefined) {
    fs.writeFileSync(path.join(interfaceDir, 'type'), options.type);
  }
  if (options.wireless) {
    fs.mkdirSync(path.join(interfaceDir, 'wireless'), { recursive: true });
  }

  if (options.device === 'symlink') {
    const target = path.join(tmpDir, 'devices', name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '');
    fs.symlinkSync(target, path.join(interfaceDir, 'device'));
  } else if (options.device === 'directory') {
    fs.mkdirSync(path.join(interfaceDir, 'device'));
  }
}

function writeWifiInterface(name: string): void {
  writeInterface(name, { wireless: true, type: '1\n', device: 'symlink' });
}

function writeEthernetInterface(name: string): void {
  writeInterface(name, { type: '1\n', device: 'symlink' });
}

const ROUTE_HEADER =
  'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT';

function writeRoutes(lines: string[]): void {
  fs.mkdirSync(path.dirname(routeFile()), { recursive: true });
  fs.writeFileSync(routeFile(), [ROUTE_HEADER, ...lines].join('\n') + '\n');
}

function defaultRoute(
  interfaceName: string,
  metric: number,
  options: { flags?: string; destination?: string; mask?: string } = {}
): string {
  return [
    interfaceName,
    options.destination ?? '00000000',
    '0101A8C0',
    options.flags ?? '0003',
    '0',
    '0',
    String(metric),
    options.mask ?? '00000000',
    '0',
    '0',
    '0',
  ].join('\t');
}

const networkPaths = () => ({ routeFile: routeFile(), netClassDir: netClassDir() });
const hostSources = () => ({
  powerSupplyDir: powerSupplyDir(),
  routeFile: routeFile(),
  netClassDir: netClassDir(),
});

const batteryFormats: Array<[BatteryStatus, string]> = [
  [{ kind: 'battery', percent: 87, state: 'charging' }, '87% (charging)'],
  [{ kind: 'battery', percent: 42, state: 'discharging' }, '42% (discharging)'],
  [{ kind: 'battery', percent: 100, state: 'full' }, '100% (full)'],
  [{ kind: 'battery', percent: 75, state: 'not charging' }, '75% (not charging)'],
  [{ kind: 'battery', percent: 60, state: 'unknown' }, '60% (unknown)'],
  [{ kind: 'no-battery' }, 'N/A (no battery)'],
  [{ kind: 'unavailable' }, 'N/A (unavailable)'],
];

describe('formatBattery', () => {
  it.each(batteryFormats)('formats %j as %s', (status, expected) => {
    expect(formatBattery(status)).toBe(expected);
  });
});

const networkFormats: Array<[NetworkStatus, string]> = [
  [{ kind: 'wifi', interfaceName: 'wlan0' }, 'Wi-Fi (wlan0)'],
  [{ kind: 'ethernet', interfaceName: 'enx00e04c371c48' }, 'Ethernet (enx00e04c371c48)'],
  [{ kind: 'unknown' }, 'unknown'],
];

describe('formatNetwork', () => {
  it.each(networkFormats)('formats %j as %s', (status, expected) => {
    expect(formatNetwork(status)).toBe(expected);
  });
});

const batteryStates: Array<[string, BatteryState]> = [
  ['Charging\n', 'charging'],
  ['Discharging\n', 'discharging'],
  ['Full\n', 'full'],
  ['Not charging\n', 'not charging'],
  ['Unknown\n', 'unknown'],
  ['something else\n', 'unknown'],
];

describe('readBatteryStatus', () => {
  it('reads the capacity and charging state from BAT0', () => {
    writeBatteryEntry('BAT0', { capacity: '87\n', status: 'Charging\n' });

    expect(readBatteryStatus(powerSupplyDir())).toEqual({
      kind: 'battery',
      percent: 87,
      state: 'charging',
    });
  });

  it.each(batteryStates)('maps status %j to %s', (raw, expected) => {
    writeBatteryEntry('BAT0', { capacity: '87\n', status: raw });

    expect(readBatteryStatus(powerSupplyDir())).toEqual({
      kind: 'battery',
      percent: 87,
      state: expected,
    });
  });

  it('keeps the percentage with an unknown state when the status file is missing', () => {
    writeBatteryEntry('BAT0', { capacity: '87\n' });

    expect(readBatteryStatus(powerSupplyDir())).toEqual({
      kind: 'battery',
      percent: 87,
      state: 'unknown',
    });
  });

  it('ignores non-BAT entries', () => {
    writeBatteryEntry('AC0', { capacity: '100\n', status: 'Full\n' });
    writeBatteryEntry('BAT0', { capacity: '87\n', status: 'Discharging\n' });

    expect(readBatteryStatus(powerSupplyDir())).toEqual({
      kind: 'battery',
      percent: 87,
      state: 'discharging',
    });
  });

  it('uses the first BAT entry in name order when more than one is readable', () => {
    writeBatteryEntry('BAT1', { capacity: '40\n', status: 'Discharging\n' });
    writeBatteryEntry('BAT0', { capacity: '87\n', status: 'Charging\n' });

    expect(readBatteryStatus(powerSupplyDir())).toEqual({
      kind: 'battery',
      percent: 87,
      state: 'charging',
    });
  });

  it('skips a BAT entry with malformed capacity and uses the next valid one', () => {
    writeBatteryEntry('BAT0', { capacity: 'not-a-number\n', status: 'Charging\n' });
    writeBatteryEntry('BAT1', { capacity: '64\n', status: 'Discharging\n' });

    expect(readBatteryStatus(powerSupplyDir())).toEqual({
      kind: 'battery',
      percent: 64,
      state: 'discharging',
    });
  });

  it.each(['', 'abc', '87.5', '101', '-1'])(
    'reports unavailable when the only BAT capacity is %j',
    (capacity) => {
      writeBatteryEntry('BAT0', { capacity, status: 'Charging\n' });

      expect(readBatteryStatus(powerSupplyDir())).toEqual({ kind: 'unavailable' });
    }
  );

  it('reports no-battery when the directory is readable but has no BAT entries', () => {
    fs.mkdirSync(powerSupplyDir(), { recursive: true });

    expect(readBatteryStatus(powerSupplyDir())).toEqual({ kind: 'no-battery' });
  });

  it('reports unavailable when the power supply directory is missing', () => {
    expect(readBatteryStatus(path.join(tmpDir, 'missing-power-supply'))).toEqual({
      kind: 'unavailable',
    });
  });

  it('reports unavailable when the power supply path is not a directory', () => {
    fs.writeFileSync(powerSupplyDir(), 'not a directory');

    expect(readBatteryStatus(powerSupplyDir())).toEqual({ kind: 'unavailable' });
  });
});

describe('readNetworkStatus', () => {
  it('reports Wi-Fi for the lowest-metric default route', () => {
    writeEthernetInterface('enx00e04c371c48');
    writeWifiInterface('wlan0');
    writeRoutes([
      defaultRoute('enx00e04c371c48', 600),
      defaultRoute('wlan0', 100),
    ]);

    expect(readNetworkStatus(networkPaths())).toEqual({ kind: 'wifi', interfaceName: 'wlan0' });
  });

  it('reports Ethernet for a type 1 interface with a device symlink', () => {
    writeEthernetInterface('enx00e04c371c48');
    writeRoutes([defaultRoute('enx00e04c371c48', 100)]);

    expect(readNetworkStatus(networkPaths())).toEqual({
      kind: 'ethernet',
      interfaceName: 'enx00e04c371c48',
    });
  });

  it('ignores default routes that are down and routes that are not actually default', () => {
    for (const name of ['wlan0', 'wlan1', 'wlan2', 'wlan3']) writeWifiInterface(name);
    writeEthernetInterface('enx00e04c371c48');
    writeRoutes([
      defaultRoute('wlan0', 10, { flags: '0000' }),
      defaultRoute('wlan1', 20, { destination: '0001A8C0', mask: '00FFFFFF' }),
      defaultRoute('wlan2', 30, { destination: '0001A8C0' }),
      defaultRoute('wlan3', 40, { mask: '00FFFFFF' }),
      defaultRoute('enx00e04c371c48', 100),
    ]);

    expect(readNetworkStatus(networkPaths())).toEqual({
      kind: 'ethernet',
      interfaceName: 'enx00e04c371c48',
    });
  });

  it('reports unknown for a Docker bridge or veth eth0 with no device symlink', () => {
    writeInterface('eth0', { type: '1\n' });
    writeRoutes([defaultRoute('eth0', 0)]);

    expect(readNetworkStatus(networkPaths())).toEqual({ kind: 'unknown' });
  });

  it('reports unknown when the interface type is not Ethernet', () => {
    writeInterface('lo', { type: '772\n', device: 'symlink' });
    writeRoutes([defaultRoute('lo', 0)]);

    expect(readNetworkStatus(networkPaths())).toEqual({ kind: 'unknown' });
  });

  it('reports unknown when the device entry is not a symlink', () => {
    writeInterface('eth0', { type: '1\n', device: 'directory' });
    writeRoutes([defaultRoute('eth0', 0)]);

    expect(readNetworkStatus(networkPaths())).toEqual({ kind: 'unknown' });
  });

  it('reports unknown when the selected interface has no sysfs data', () => {
    writeRoutes([defaultRoute('wlan0', 100)]);

    expect(readNetworkStatus(networkPaths())).toEqual({ kind: 'unknown' });
  });

  it('reports unknown when the route file has no default route', () => {
    writeRoutes([defaultRoute('enx00e04c371c48', 100, { destination: '0001A8C0' })]);

    expect(readNetworkStatus(networkPaths())).toEqual({ kind: 'unknown' });
  });

  it('reports unknown when the route file is missing', () => {
    expect(
      readNetworkStatus({
        routeFile: path.join(tmpDir, 'missing-route'),
        netClassDir: netClassDir(),
      })
    ).toEqual({ kind: 'unknown' });
  });
});

describe('readHostStatus', () => {
  it('combines a battery reading with the default-route link type', () => {
    writeBatteryEntry('BAT0', { capacity: '87\n', status: 'Charging\n' });
    writeWifiInterface('wlan0');
    writeRoutes([defaultRoute('wlan0', 100)]);

    expect(readHostStatus(hostSources())).toEqual({
      battery: { kind: 'battery', percent: 87, state: 'charging' },
      network: { kind: 'wifi', interfaceName: 'wlan0' },
    });
  });

  it('returns both fallbacks when neither source is available', () => {
    const sources = {
      powerSupplyDir: path.join(tmpDir, 'missing-power-supply'),
      routeFile: path.join(tmpDir, 'missing-route'),
      netClassDir: path.join(tmpDir, 'missing-net'),
    };

    expect(() => readHostStatus(sources)).not.toThrow();
    expect(readHostStatus(sources)).toEqual({
      battery: { kind: 'unavailable' },
      network: { kind: 'unknown' },
    });
  });

  it('keeps the battery reading when the network probe fails', () => {
    writeBatteryEntry('BAT0', { capacity: '42\n', status: 'Discharging\n' });

    expect(readHostStatus(hostSources())).toEqual({
      battery: { kind: 'battery', percent: 42, state: 'discharging' },
      network: { kind: 'unknown' },
    });
  });

  it('keeps the network reading when the battery probe fails', () => {
    writeEthernetInterface('enx00e04c371c48');
    writeRoutes([defaultRoute('enx00e04c371c48', 100)]);

    expect(readHostStatus(hostSources())).toEqual({
      battery: { kind: 'unavailable' },
      network: { kind: 'ethernet', interfaceName: 'enx00e04c371c48' },
    });
  });

  it('reads both probes fresh on each call instead of caching them', () => {
    writeBatteryEntry('BAT0', { capacity: '87\n', status: 'Charging\n' });
    writeWifiInterface('wlan0');
    writeRoutes([defaultRoute('wlan0', 100)]);

    expect(readHostStatus(hostSources())).toEqual({
      battery: { kind: 'battery', percent: 87, state: 'charging' },
      network: { kind: 'wifi', interfaceName: 'wlan0' },
    });

    writeBatteryEntry('BAT0', { capacity: '41\n', status: 'Discharging\n' });
    writeEthernetInterface('enx00e04c371c48');
    writeRoutes([defaultRoute('enx00e04c371c48', 50)]);

    expect(readHostStatus(hostSources())).toEqual({
      battery: { kind: 'battery', percent: 41, state: 'discharging' },
      network: { kind: 'ethernet', interfaceName: 'enx00e04c371c48' },
    });
  });
});
