import fs from 'node:fs';
import path from 'node:path';

const POWER_SUPPLY_DIR = '/sys/class/power_supply';
const ROUTE_FILE = '/proc/net/route';
const NET_CLASS_DIR = '/sys/class/net';
const MAX_BATTERY_PERCENT = 100;
const DEFAULT_ROUTE = '00000000';
const RTF_UP = 0x1;

export type BatteryState = 'charging' | 'discharging' | 'full' | 'not charging' | 'unknown';

export type BatteryStatus =
  | { kind: 'battery'; percent: number; state: BatteryState }
  | { kind: 'no-battery' }
  | { kind: 'unavailable' };

export type NetworkStatus =
  | { kind: 'wifi'; interfaceName: string }
  | { kind: 'ethernet'; interfaceName: string }
  | { kind: 'unknown' };

export interface HostStatus {
  battery: BatteryStatus;
  network: NetworkStatus;
}

export interface NetworkProbePaths {
  routeFile?: string;
  netClassDir?: string;
}

export interface HostStatusSources extends NetworkProbePaths {
  powerSupplyDir?: string;
}

export function formatBattery(status: BatteryStatus): string {
  if (status.kind === 'battery') return `${status.percent}% (${status.state})`;
  if (status.kind === 'no-battery') return 'N/A (no battery)';
  return 'N/A (unavailable)';
}

export function formatNetwork(status: NetworkStatus): string {
  if (status.kind === 'wifi') return `Wi-Fi (${status.interfaceName})`;
  if (status.kind === 'ethernet') return `Ethernet (${status.interfaceName})`;
  return 'unknown';
}

function parseCapacity(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const percent = Number(text);
  return percent <= MAX_BATTERY_PERCENT ? percent : null;
}

function parseBatteryState(raw: string): BatteryState {
  switch (raw.trim().toLowerCase()) {
    case 'charging':
      return 'charging';
    case 'discharging':
      return 'discharging';
    case 'full':
      return 'full';
    case 'not charging':
      return 'not charging';
    default:
      return 'unknown';
  }
}

function readBatteryEntry(powerSupplyDir: string, name: string): BatteryStatus | null {
  const entryDir = path.join(powerSupplyDir, name);

  let capacity: string;
  try {
    capacity = fs.readFileSync(path.join(entryDir, 'capacity'), 'utf8');
  } catch {
    return null;
  }

  const percent = parseCapacity(capacity);
  if (percent === null) return null;

  let state: BatteryState = 'unknown';
  try {
    state = parseBatteryState(fs.readFileSync(path.join(entryDir, 'status'), 'utf8'));
  } catch {}

  return { kind: 'battery', percent, state };
}

/**
 * Reads the first readable `BAT*` entry with a valid capacity.
 *
 * A missing or unreadable power supply directory means the host exposes no
 * battery information at all (`unavailable`). A readable directory with no
 * `BAT*` entries is a host without a battery (`no-battery`).
 */
export function readBatteryStatus(powerSupplyDir = POWER_SUPPLY_DIR): BatteryStatus {
  let entries: string[];
  try {
    entries = fs.readdirSync(powerSupplyDir);
  } catch {
    return { kind: 'unavailable' };
  }

  // Sort so "first" is stable regardless of the filesystem's directory order.
  const batteries = entries.filter((name) => name.startsWith('BAT')).sort();
  if (batteries.length === 0) return { kind: 'no-battery' };

  for (const name of batteries) {
    const reading = readBatteryEntry(powerSupplyDir, name);
    if (reading) return reading;
  }

  return { kind: 'unavailable' };
}

interface DefaultRoute {
  interfaceName: string;
  metric: number;
}

function isDefaultRoute(destination: string, mask: string): boolean {
  return destination.toUpperCase() === DEFAULT_ROUTE && mask.toUpperCase() === DEFAULT_ROUTE;
}

function parseDefaultRoutes(raw: string): DefaultRoute[] {
  const routes: DefaultRoute[] = [];

  for (const line of raw.split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 8) continue;

    const [interfaceName, destination, , flags, , , metric, mask] = fields;
    if (!isDefaultRoute(destination, mask)) continue;
    if (!/^[0-9a-f]+$/i.test(flags) || !/^\d+$/.test(metric)) continue;
    if ((Number.parseInt(flags, 16) & RTF_UP) === 0) continue;

    routes.push({ interfaceName, metric: Number(metric) });
  }

  return routes;
}

function isWirelessInterface(interfaceDir: string): boolean {
  try {
    return fs.statSync(path.join(interfaceDir, 'wireless')).isDirectory();
  } catch {
    return false;
  }
}

function isPhysicalEthernet(interfaceDir: string): boolean {
  try {
    const type = fs.readFileSync(path.join(interfaceDir, 'type'), 'utf8').trim();
    if (type !== '1') return false;
    return fs.lstatSync(path.join(interfaceDir, 'device')).isSymbolicLink();
  } catch {
    return false;
  }
}

function classifyInterface(netClassDir: string, interfaceName: string): NetworkStatus {
  const interfaceDir = path.join(netClassDir, interfaceName);

  if (isWirelessInterface(interfaceDir)) return { kind: 'wifi', interfaceName };
  if (isPhysicalEthernet(interfaceDir)) return { kind: 'ethernet', interfaceName };
  return { kind: 'unknown' };
}

/**
 * Reads the default route's interface from `/proc/net/route`, then classifies
 * that interface. The lowest metric wins because that is the route the kernel
 * prefers when several default routes are up. Any failure to read or classify
 * the route returns `unknown`.
 */
export function readNetworkStatus(paths: NetworkProbePaths = {}): NetworkStatus {
  const routeFile = paths.routeFile ?? ROUTE_FILE;
  const netClassDir = paths.netClassDir ?? NET_CLASS_DIR;

  let raw: string;
  try {
    raw = fs.readFileSync(routeFile, 'utf8');
  } catch {
    return { kind: 'unknown' };
  }

  const routes = parseDefaultRoutes(raw);
  if (routes.length === 0) return { kind: 'unknown' };

  let best = routes[0];
  for (const route of routes) {
    if (route.metric < best.metric) best = route;
  }

  return classifyInterface(netClassDir, best.interfaceName);
}

/**
 * Reads both host probes. Never throws: a battery failure yields `unavailable`,
 * a network failure yields `unknown`, and the other reading still comes back.
 */
export function readHostStatus(sources: HostStatusSources = {}): HostStatus {
  let battery: BatteryStatus;
  try {
    battery = readBatteryStatus(sources.powerSupplyDir);
  } catch {
    battery = { kind: 'unavailable' };
  }

  let network: NetworkStatus;
  try {
    network = readNetworkStatus(sources);
  } catch {
    network = { kind: 'unknown' };
  }

  return { battery, network };
}
