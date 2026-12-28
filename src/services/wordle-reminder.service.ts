import type { Client } from 'discord.js';
import {
  DEFAULT_WORDLE_REMINDER_TIMES,
  DEFAULT_WORDLE_TIMEZONE,
  WORDLE_BOT_ID,
  WORDLE_CHANNEL_ID,
  WORDLE_GUILD_ID,
} from '../config/wordle';
import { createLogger } from '../logging/logger';
import { getDatabase } from './database.service';

const log = createLogger('wordle-reminder');

/** Discord's hard cap is 2000 characters; keep a little headroom. */
const MAX_MESSAGE_LENGTH = 2000;

/** Scan at most this many 100-message pages of #general per run. */
const MAX_SCAN_PAGES = 10;
const PAGE_SIZE = 100;

const REMINDER_PREFIX = 'Wordle reminder: ';
const REMINDER_SUFFIX = " you haven't played today's Wordle yet!";

/**
 * Opt-in daily Wordle reminders.
 *
 * Users toggle a subscription with `/wordle-reminder enabled:<true|false>`,
 * stored in `data/kevbot.db`. In production a single re-armed timer fires at
 * each WORDLE_REMINDER_TIMES slot in WORDLE_TIMEZONE (defaults 20:00 and 22:00
 * America/Chicago), scans the recent history of `#general` via REST, and pings
 * subscribers who have not played today's Wordle. A subscriber who ignored the
 * 20:00 ping is pinged again at 22:00 if they still have not played.
 *
 * Completion comes from the official Discord Wordle Activity bot's play
 * notices (`2BF Kevin was playing`, `brianni and 2BF Kevin were playing`,
 * `PicklPunishur and 2 others are playing`). The bot does not read gateway
 * message events: scanning uses `channel.messages.fetch()`, which relies on
 * the Message Content privileged intent already enabled in the Developer
 * Portal and keeps the gateway intents at Guilds + GuildMembers.
 *
 * Each local day and slot is recorded in `wordle_reminder_runs` only after the
 * run finishes (or is skipped with nothing to send), so a duplicate trigger
 * for the same slot skips but a later slot that day runs again, and a failed
 * scan/send leaves the slot unrecorded.
 */

export interface WordleReminderTime {
  hour: number;
  minute: number;
  label: string;
}

export interface WordleReminderConfig {
  times: WordleReminderTime[];
  timeZone: string;
}

export interface WordleReminderOccurrence {
  atMs: number;
  day: string;
  slot: string;
}

export interface WordleMemberDisplay {
  id: string;
  displayName: string;
}

export interface WordleReminderRun {
  day: string;
  slot: string;
  sentAt: string;
  remindedCount: number;
}

export type WordleReminderRunStatus = 'already-ran' | 'sent' | 'nothing-to-send' | 'failed';

export interface WordleReminderRunResult {
  day: string;
  status: WordleReminderRunStatus;
  remindedCount: number;
}

export interface WordleReminderSchedulerOptions {
  now?: () => number;
  config?: WordleReminderConfig;
}

export interface WordleReminderRunOptions {
  now?: Date;
  config?: WordleReminderConfig;
  day?: string;
  slot: string;
}

function parseReminderTime(label: string): WordleReminderTime | null {
  const match = /^(\d{2}):(\d{2})$/.exec(label);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute, label };
}

/**
 * Parses WORDLE_REMINDER_TIMES / WORDLE_TIMEZONE. WORDLE_REMINDER_TIMES is a
 * comma-separated list of 24-hour HH:MM entries; whitespace is trimmed, empty
 * entries ignored, and duplicates removed. Blank or missing values use the
 * defaults; any malformed entry or timezone returns null so the scheduler can
 * warn and disable reminders instead of crashing at startup.
 */
export function parseWordleReminderConfig(
  env: Record<string, string | undefined> = process.env
): WordleReminderConfig | null {
  const rawTimes = (env.WORDLE_REMINDER_TIMES ?? '').trim();
  const rawTimeZone = (env.WORDLE_TIMEZONE ?? '').trim();
  const timeZone = rawTimeZone || DEFAULT_WORDLE_TIMEZONE;

  const entries = rawTimes
    ? rawTimes
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
    : [];
  const labels = entries.length > 0 ? entries : [...DEFAULT_WORDLE_REMINDER_TIMES];

  const byLabel = new Map<string, WordleReminderTime>();
  for (const label of labels) {
    const time = parseReminderTime(label);
    if (!time) return null;
    byLabel.set(time.label, time);
  }
  if (!isValidTimeZone(timeZone)) return null;

  const times = [...byLabel.values()].sort(
    (left, right) => left.hour * 60 + left.minute - (right.hour * 60 + right.minute)
  );
  return { times, timeZone };
}

export function isValidTimeZone(value: string): boolean {
  if (!value) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

function partNumber(parts: Intl.DateTimeFormatPart[], type: string): number {
  const value = parts.find((part) => part.type === type)?.value;
  if (value === undefined) throw new Error(`Missing ${type} in timezone parts`);
  return Number(value);
}

function zonedParts(epochMs: number, timeZone: string): ZonedParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(epochMs));
  return {
    year: partNumber(parts, 'year'),
    month: partNumber(parts, 'month'),
    day: partNumber(parts, 'day'),
    hour: partNumber(parts, 'hour'),
    minute: partNumber(parts, 'minute'),
    second: partNumber(parts, 'second'),
  };
}

/** Offset of `timeZone` from UTC at `epochMs`, in milliseconds. */
function zoneOffsetMs(epochMs: number, timeZone: string): number {
  const parts = zonedParts(epochMs, timeZone);
  const localAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  const truncated = Math.floor(epochMs / 1000) * 1000;
  return localAsUtc - truncated;
}

/**
 * Converts a local wall-clock time in an IANA zone to an epoch timestamp using
 * Intl only. Spring-forward gaps have no matching instant, so they shift
 * forward by the gap (like Temporal's "compatible" mode); fall-back overlaps
 * pick the first occurrence.
 */
function wallTimeToInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): number {
  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offsets = new Set<number>();
  for (const probe of [
    localAsUtc - 24 * 60 * 60 * 1000,
    localAsUtc,
    localAsUtc + 24 * 60 * 60 * 1000,
  ]) {
    offsets.add(zoneOffsetMs(probe, timeZone));
  }

  const matches: number[] = [];
  for (const offset of offsets) {
    const candidate = localAsUtc - offset;
    const parts = zonedParts(candidate, timeZone);
    if (
      parts.year === year &&
      parts.month === month &&
      parts.day === day &&
      parts.hour === hour &&
      parts.minute === minute &&
      parts.second === 0
    ) {
      matches.push(candidate);
    }
  }
  if (matches.length > 0) return Math.min(...matches);

  const before = zoneOffsetMs(localAsUtc - 24 * 60 * 60 * 1000, timeZone);
  return localAsUtc - before;
}

function formatLocalDay(year: number, month: number, day: number): string {
  return (
    `${String(year).padStart(4, '0')}-` +
    `${String(month).padStart(2, '0')}-` +
    `${String(day).padStart(2, '0')}`
  );
}

/**
 * The next schedule occurrence strictly after `nowMs`, choosing the earliest
 * configured wall time across today and tomorrow in the configured timezone.
 * `day` and `slot` are the intended local schedule keys even when a DST gap
 * shifts `atMs` forward. If today's last time has already passed (or is
 * exactly now), the next run is tomorrow's first slot; there is no late
 * catch-up send.
 */
export function nextReminderOccurrence(
  nowMs: number,
  config: WordleReminderConfig
): WordleReminderOccurrence {
  const nowParts = zonedParts(nowMs, config.timeZone);
  const nextDate = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + 1));
  const days = [
    { year: nowParts.year, month: nowParts.month, day: nowParts.day },
    {
      year: nextDate.getUTCFullYear(),
      month: nextDate.getUTCMonth() + 1,
      day: nextDate.getUTCDate(),
    },
  ];

  const candidates: WordleReminderOccurrence[] = [];
  for (const localDay of days) {
    const day = formatLocalDay(localDay.year, localDay.month, localDay.day);
    for (const time of config.times) {
      const atMs = wallTimeToInstant(
        localDay.year,
        localDay.month,
        localDay.day,
        time.hour,
        time.minute,
        config.timeZone
      );
      if (atMs > nowMs) {
        candidates.push({ atMs, day, slot: time.label });
      }
    }
  }
  candidates.sort((left, right) => left.atMs - right.atMs);
  return candidates[0];
}

/** Local calendar day in `timeZone` as YYYY-MM-DD. */
export function localDayString(nowMs: number, timeZone: string): string {
  const parts = zonedParts(nowMs, timeZone);
  return formatLocalDay(parts.year, parts.month, parts.day);
}

function startOfLocalDayMs(nowMs: number, timeZone: string): number {
  const parts = zonedParts(nowMs, timeZone);
  return wallTimeToInstant(parts.year, parts.month, parts.day, 0, 0, timeZone);
}

/**
 * Extracts the display names from a Wordle Activity play notice:
 *
 *   `baby gay was playing`                    -> ['baby gay']
 *   `2BF Dak Prescock 🥷 is playing`          -> ['2BF Dak Prescock 🥷']
 *   `brianni and 2BF Kevin were playing`      -> ['brianni', '2BF Kevin']
 *   `PicklPunishur and 2 others are playing`  -> ['PicklPunishur']
 *
 * The truncated form is matched before the pair form so `2 others` is not
 * treated as a display name. Daily summaries and any other content return [].
 */
export function parsePlayNotice(content: string): string[] {
  const text = content.trim();
  if (!text) return [];

  const truncated = /^(.+?) and \d+ others? (?:is|are|was|were) playing$/.exec(text);
  if (truncated) return cleanNames([truncated[1]]);

  const pair = /^(.+) and (.+) (?:are|were) playing$/.exec(text);
  if (pair) return cleanNames([pair[1], pair[2]]);

  const single = /^(.+) (?:was|is) playing$/.exec(text);
  if (single) return cleanNames([single[1]]);

  return [];
}

function cleanNames(names: string[]): string[] {
  return names.map((name) => name.trim()).filter((name) => name.length > 0);
}

/**
 * Resolves notice display names to user IDs. A name counts only when exactly
 * one member currently has that display name; unknown and duplicate display
 * names are ignored.
 */
export function resolveDisplayNamesToUserIds(
  displayNames: readonly string[],
  members: readonly WordleMemberDisplay[]
): Set<string> {
  const idsByName = new Map<string, Set<string>>();
  for (const member of members) {
    let ids = idsByName.get(member.displayName);
    if (!ids) {
      ids = new Set();
      idsByName.set(member.displayName, ids);
    }
    ids.add(member.id);
  }

  const played = new Set<string>();
  for (const rawName of displayNames) {
    const name = rawName.trim();
    if (!name) continue;
    const ids = idsByName.get(name);
    if (ids && ids.size === 1) {
      played.add([...ids][0]);
    }
  }
  return played;
}

/** Builds the reminder message(s), splitting only if mentions exceed 2000 chars. */
export function formatReminderMessages(userIds: readonly string[]): string[] {
  if (userIds.length === 0) return [];
  const messages: string[] = [];
  let current: string[] = [];

  for (const userId of userIds) {
    const mention = `<@${userId}>`;
    const candidate = `${REMINDER_PREFIX}${[...current, mention].join(' ')}${REMINDER_SUFFIX}`;
    if (current.length > 0 && candidate.length > MAX_MESSAGE_LENGTH) {
      messages.push(`${REMINDER_PREFIX}${current.join(' ')}${REMINDER_SUFFIX}`);
      current = [mention];
    } else {
      current.push(mention);
    }
  }

  if (current.length > 0) {
    messages.push(`${REMINDER_PREFIX}${current.join(' ')}${REMINDER_SUFFIX}`);
  }
  return messages;
}

interface ReminderMessageLike {
  id: string;
  author: { id: string };
  content: string;
  createdAt: Date;
}

interface ReminderChannel {
  isSendable?(): boolean;
  send(content: string): Promise<unknown>;
  messages: {
    fetch(options: { limit: number; before?: string }): Promise<{
      values(): IterableIterator<ReminderMessageLike>;
    }>;
  };
}

function asReminderChannel(value: unknown): ReminderChannel | null {
  if (typeof value !== 'object' || value === null) return null;
  const candidate = value as Partial<ReminderChannel>;
  if (typeof candidate.send !== 'function') return null;
  if (typeof candidate.isSendable === 'function' && !candidate.isSendable.call(value)) {
    return null;
  }
  if (!candidate.messages || typeof candidate.messages.fetch !== 'function') return null;
  return value as ReminderChannel;
}

export class WordleReminderService {
  static setSubscribed(userId: string, enabled: boolean): void {
    const connection = getDatabase();
    if (enabled) {
      connection
        .prepare(
          `INSERT OR IGNORE INTO wordle_reminder_subscribers (user_id, created_at)
           VALUES (?, ?)`
        )
        .run(userId, new Date().toISOString());
    } else {
      connection
        .prepare('DELETE FROM wordle_reminder_subscribers WHERE user_id = ?')
        .run(userId);
    }
  }

  static isSubscribed(userId: string): boolean {
    const connection = getDatabase();
    return (
      connection
        .prepare('SELECT 1 AS present FROM wordle_reminder_subscribers WHERE user_id = ?')
        .get(userId) !== undefined
    );
  }

  static listSubscribers(): string[] {
    const connection = getDatabase();
    const rows = connection
      .prepare(
        `SELECT user_id FROM wordle_reminder_subscribers
         ORDER BY created_at ASC, user_id ASC`
      )
      .all() as Array<{ user_id: string }>;
    return rows.map((row) => row.user_id);
  }

  static hasRun(day: string, slot: string): boolean {
    const connection = getDatabase();
    return (
      connection
        .prepare('SELECT 1 AS present FROM wordle_reminder_runs WHERE day = ? AND slot = ?')
        .get(day, slot) !== undefined
    );
  }

  static getRun(day: string, slot: string): WordleReminderRun | null {
    const connection = getDatabase();
    const row = connection
      .prepare(
        `SELECT day, slot, sent_at, reminded_count
         FROM wordle_reminder_runs WHERE day = ? AND slot = ?`
      )
      .get(day, slot) as
      | { day: string; slot: string; sent_at: string; reminded_count: number }
      | undefined;
    return row
      ? {
          day: row.day,
          slot: row.slot,
          sentAt: row.sent_at,
          remindedCount: row.reminded_count,
        }
      : null;
  }

  static recordRun(
    day: string,
    slot: string,
    remindedCount: number,
    sentAt = new Date().toISOString()
  ): void {
    const connection = getDatabase();
    connection
      .prepare(
        `INSERT OR IGNORE INTO wordle_reminder_runs (day, slot, sent_at, reminded_count)
         VALUES (?, ?, ?, ?)`
      )
      .run(day, slot, sentAt, remindedCount);
  }
}

/**
 * Runs one scheduled slot for `now` in the configured timezone. Never rejects:
 * scan/send/DB failures are logged and the slot is left unrecorded; duplicate
 * triggers for a recorded (day, slot) skip without touching Discord.
 */
export async function runWordleReminder(
  client: Client,
  options: WordleReminderRunOptions
): Promise<WordleReminderRunResult | null> {
  const config = options.config ?? parseWordleReminderConfig(process.env);
  if (!config) {
    log.warn('Wordle reminder did not run; invalid schedule configuration');
    return null;
  }

  const now = options.now ?? new Date();
  const day = options.day ?? localDayString(now.getTime(), config.timeZone);
  const slot = options.slot;

  try {
    if (WordleReminderService.hasRun(day, slot)) {
      log.debug('Wordle reminder for this day and slot already ran; skipping', { day, slot });
      return { day, status: 'already-ran', remindedCount: 0 };
    }

    const subscribers = WordleReminderService.listSubscribers();
    if (subscribers.length === 0) {
      WordleReminderService.recordRun(day, slot, 0);
      log.info('Wordle reminder had nobody to remind', { day, slot, subscriberCount: 0 });
      return { day, status: 'nothing-to-send', remindedCount: 0 };
    }

    const dayStartMs = startOfLocalDayMs(now.getTime(), config.timeZone);
    const channel = asReminderChannel(await client.channels.fetch(WORDLE_CHANNEL_ID));
    if (!channel) {
      throw new Error('Wordle reminder channel is missing or not sendable');
    }

    const displayNames: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < MAX_SCAN_PAGES; page += 1) {
      const fetched = await channel.messages.fetch({
        limit: PAGE_SIZE,
        ...(before ? { before } : {}),
      });
      const messages = [...fetched.values()];
      if (messages.length === 0) break;

      let oldest = messages[0];
      let reachedOlderThanToday = false;
      for (const message of messages) {
        const sentAt = message.createdAt.getTime();
        if (sentAt < oldest.createdAt.getTime()) oldest = message;
        if (sentAt < dayStartMs) {
          reachedOlderThanToday = true;
          continue;
        }
        if (message.author.id !== WORDLE_BOT_ID) continue;
        displayNames.push(...parsePlayNotice(message.content));
      }

      if (reachedOlderThanToday) break;
      if (messages.length < PAGE_SIZE) break;
      if (!oldest) break;
      before = oldest.id;
    }

    const guild = await client.guilds.fetch(WORDLE_GUILD_ID);
    if (!guild) {
      throw new Error('Wordle guild is missing');
    }
    const fetchedMembers = await guild.members.fetch();
    const members: WordleMemberDisplay[] = [];
    for (const member of fetchedMembers.values()) {
      members.push({ id: member.id, displayName: member.displayName });
    }
    const memberIds = new Set(members.map((member) => member.id));
    const played = resolveDisplayNamesToUserIds(displayNames, members);

    const pending = subscribers.filter(
      (userId) => memberIds.has(userId) && !played.has(userId)
    );
    if (pending.length === 0) {
      WordleReminderService.recordRun(day, slot, 0);
      log.info('Wordle reminder had nobody to remind', {
        day,
        slot,
        subscriberCount: subscribers.length,
      });
      return { day, status: 'nothing-to-send', remindedCount: 0 };
    }

    for (const content of formatReminderMessages(pending)) {
      await channel.send(content);
    }
    WordleReminderService.recordRun(day, slot, pending.length);
    log.info('Posted Wordle reminder', { day, slot, remindedCount: pending.length });
    return { day, status: 'sent', remindedCount: pending.length };
  } catch (err) {
    log.error('Wordle reminder run failed; not recording the slot', { day, slot, err });
    return { day, status: 'failed', remindedCount: 0 };
  }
}

/**
 * Production-only scheduler with one re-armed timeout (unref'd). A
 * non-production run, or an invalid time/timezone, logs why it is disabled and
 * returns a no-op stop handle. On every fire the next occurrence is armed
 * whether the run succeeded or failed; the next run is never late. Re-arming
 * starts from `max(now, scheduled.atMs)` so an early or clock-adjusted fire
 * never arms the same occurrence again.
 */
export function startWordleReminder(
  client: Client,
  options: WordleReminderSchedulerOptions = {}
): { stop(): void } {
  if (process.env.NODE_ENV !== 'production') {
    log.debug('Wordle reminders are off (NODE_ENV is not production)', {
      env: process.env.NODE_ENV,
    });
    return { stop() {} };
  }

  const config = options.config ?? parseWordleReminderConfig(process.env);
  if (!config) {
    log.warn('Wordle reminders disabled; invalid schedule configuration', {
      times: process.env.WORDLE_REMINDER_TIMES,
      timeZone: process.env.WORDLE_TIMEZONE,
    });
    return { stop() {} };
  }

  const now = options.now ?? Date.now;
  let stopped = false;
  let running = false;
  let timer: NodeJS.Timeout | null = null;

  const arm = (baseMs?: number): void => {
    if (stopped) return;
    const current = now();
    const scheduled = nextReminderOccurrence(baseMs ?? current, config);
    timer = setTimeout(() => {
      void fire(scheduled);
    }, Math.max(0, scheduled.atMs - current));
    timer.unref();
  };

  const fire = async (scheduled: WordleReminderOccurrence): Promise<void> => {
    if (stopped || running) return;
    running = true;
    try {
      await runWordleReminder(client, {
        now: new Date(now()),
        config,
        day: scheduled.day,
        slot: scheduled.slot,
      });
    } catch (err) {
      log.error('Wordle reminder run failed', { err });
    } finally {
      running = false;
      if (!stopped) arm(Math.max(now(), scheduled.atMs));
    }
  };

  log.info('Wordle reminders scheduled', {
    times: config.times.map((time) => time.label),
    timeZone: config.timeZone,
  });
  arm();

  return {
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
