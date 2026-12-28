import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from 'discord.js';
import {
  DEFAULT_WORDLE_REMINDER_TIMES,
  DEFAULT_WORDLE_TIMEZONE,
  WORDLE_BOT_ID,
  WORDLE_CHANNEL_ID,
  WORDLE_GUILD_ID,
} from '../../src/config/wordle';
import {
  formatReminderMessages,
  localDayString,
  nextReminderOccurrence,
  parsePlayNotice,
  parseWordleReminderConfig,
  resolveDisplayNamesToUserIds,
  runWordleReminder,
  startWordleReminder,
  WordleReminderService,
} from '../../src/services/wordle-reminder.service';
import { closeDatabase } from '../../src/services/database.service';

/**
 * Wordle reminder tests.
 *
 * Pure parsing/time/config helpers have no Discord or SQLite dependency; the
 * persistence and run-flow tests use a temp KEVBOT_DATA_DIR and a fake
 * client/channel/guild so no token or network is needed.
 */

const CHICAGO = {
  times: [
    { hour: 20, minute: 0, label: '20:00' },
    { hour: 22, minute: 0, label: '22:00' },
  ],
  timeZone: 'America/Chicago',
};

const savedEnv = {
  KEVBOT_DATA_DIR: process.env.KEVBOT_DATA_DIR,
  LOG_FILE: process.env.LOG_FILE,
  LOG_LEVEL: process.env.LOG_LEVEL,
  NODE_ENV: process.env.NODE_ENV,
  WORDLE_REMINDER_TIMES: process.env.WORDLE_REMINDER_TIMES,
  WORDLE_TIMEZONE: process.env.WORDLE_TIMEZONE,
};

let tempDir: string;
let logFile: string;

function restoreEnv(name: keyof typeof savedEnv): void {
  const value = savedEnv[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function logRecords(): Record<string, unknown>[] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kevbot-wordle-'));
  logFile = path.join(tempDir, 'kevbot.log');
  process.env.KEVBOT_DATA_DIR = tempDir;
  process.env.LOG_FILE = logFile;
  process.env.LOG_LEVEL = 'debug';
  process.env.NODE_ENV = 'test';
  delete process.env.WORDLE_REMINDER_TIMES;
  delete process.env.WORDLE_TIMEZONE;

  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeDatabase();
  for (const name of Object.keys(savedEnv) as Array<keyof typeof savedEnv>) {
    restoreEnv(name);
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

interface FakeMessage {
  id: string;
  authorId: string;
  content: string;
  createdAt: Date;
}

interface FakeClientOptions {
  messages?: FakeMessage[];
  members?: Array<{ id: string; displayName: string }>;
  sendable?: boolean;
  scanThrows?: boolean;
  sendThrows?: boolean;
  channelFetchThrows?: boolean;
  guildFetchThrows?: boolean;
  membersFetchThrows?: boolean;
}

function fakeClient(options: FakeClientOptions = {}): {
  client: Client;
  sent: string[];
  scanCalls: Array<{ limit: number; before?: string }>;
} {
  const sent: string[] = [];
  const scanCalls: Array<{ limit: number; before?: string }> = [];
  const messages = options.messages ?? [];
  const channel = {
    isSendable: () => options.sendable ?? true,
    messages: {
      fetch: async (query: { limit: number; before?: string }) => {
        scanCalls.push(query);
        if (options.scanThrows) throw new Error('scan failed');
        let start = 0;
        if (query.before) {
          const index = messages.findIndex((message) => message.id === query.before);
          if (index < 0) return new Map();
          start = index + 1;
        }
        const page = messages.slice(start, start + query.limit);
        return new Map(
          page.map((message) => [
            message.id,
            {
              id: message.id,
              author: { id: message.authorId },
              content: message.content,
              createdAt: message.createdAt,
            },
          ])
        );
      },
    },
    send: async (content: string) => {
      if (options.sendThrows) throw new Error('send failed');
      sent.push(content);
      return {};
    },
  };

  const guild = {
    id: WORDLE_GUILD_ID,
    members: {
      fetch: async () => {
        if (options.membersFetchThrows) throw new Error('members fetch failed');
        return new Map((options.members ?? []).map((member) => [member.id, member]));
      },
    },
  };

  const client = {
    channels: {
      fetch: async (id: string) => {
        if (id !== WORDLE_CHANNEL_ID) return null;
        if (options.channelFetchThrows) throw new Error('channel fetch failed');
        return channel;
      },
    },
    guilds: {
      fetch: async (id: string) => {
        if (id !== WORDLE_GUILD_ID) return null;
        if (options.guildFetchThrows) throw new Error('guild fetch failed');
        return guild;
      },
    },
  } as unknown as Client;

  return { client, sent, scanCalls };
}

describe('parsePlayNotice', () => {
  it.each([
    ['baby gay was playing', ['baby gay']],
    ['2BF Kevin was playing', ['2BF Kevin']],
    ['2BF Dak Prescock 🥷 is playing', ['2BF Dak Prescock 🥷']],
    ['brianni and 2BF Kevin were playing', ['brianni', '2BF Kevin']],
    ['baby gay and brianni are playing', ['baby gay', 'brianni']],
    ['PicklPunishur and 2 others are playing', ['PicklPunishur']],
    ['2BF Kevin and 2 others were playing', ['2BF Kevin']],
    ['Solo and 1 other is playing', ['Solo']],
  ])('parses %s', (content, expected) => {
    expect(parsePlayNotice(content)).toEqual(expected);
  });

  it('does not treat "2 others" as a display name', () => {
    const names = parsePlayNotice('PicklPunishur and 2 others are playing');
    expect(names).toHaveLength(1);
    expect(names).not.toContain('2 others');
  });

  it('ignores daily summary messages and other content', () => {
    expect(
      parsePlayNotice(
        "**Your group is on a 54 day streak!** ... Here are yesterday's results:"
      )
    ).toEqual([]);
    expect(
      parsePlayNotice("Nobody got yesterday's Wordle... but today is a new day <@123456789>")
    ).toEqual([]);
    expect(parsePlayNotice("Yesterday's Wordle results are in!")).toEqual([]);
    expect(parsePlayNotice('')).toEqual([]);
    expect(parsePlayNotice('   ')).toEqual([]);
  });
});

describe('resolveDisplayNamesToUserIds', () => {
  const members = [
    { id: '1', displayName: 'Alice' },
    { id: '2', displayName: 'Bob' },
    { id: '3', displayName: 'Bob' },
    { id: '4', displayName: 'Dana 🥷' },
  ];

  it('resolves unique display names to user IDs', () => {
    const played = resolveDisplayNamesToUserIds(['Alice', 'Dana 🥷'], members);
    expect([...played].sort()).toEqual(['1', '4']);
  });

  it('ignores unknown and ambiguous display names', () => {
    const played = resolveDisplayNamesToUserIds(['Bob', 'Unknown', 'Alice'], members);
    expect([...played]).toEqual(['1']);
  });

  it('trims names before matching', () => {
    expect([...resolveDisplayNamesToUserIds(['  Alice  '], members)]).toEqual(['1']);
  });
});

describe('parseWordleReminderConfig', () => {
  const DEFAULT_TIMES = [
    { hour: 20, minute: 0, label: '20:00' },
    { hour: 22, minute: 0, label: '22:00' },
  ];

  it('uses the 20:00 and 22:00 defaults when env values are missing or blank', () => {
    expect(DEFAULT_WORDLE_REMINDER_TIMES).toEqual(['20:00', '22:00']);
    expect(parseWordleReminderConfig({})).toEqual({
      times: DEFAULT_TIMES,
      timeZone: DEFAULT_WORDLE_TIMEZONE,
    });
    expect(
      parseWordleReminderConfig({ WORDLE_REMINDER_TIMES: '  ', WORDLE_TIMEZONE: '' })
    ).toEqual({
      times: DEFAULT_TIMES,
      timeZone: DEFAULT_WORDLE_TIMEZONE,
    });
    expect(parseWordleReminderConfig({ WORDLE_REMINDER_TIMES: ' , , ' })).toEqual({
      times: DEFAULT_TIMES,
      timeZone: DEFAULT_WORDLE_TIMEZONE,
    });
  });

  it('parses, trims, dedupes, and sorts multiple custom times with an IANA timezone', () => {
    expect(
      parseWordleReminderConfig({
        WORDLE_REMINDER_TIMES: ' 22:00 , 09:05, 22:00,, 20:00 ',
        WORDLE_TIMEZONE: ' America/New_York ',
      })
    ).toEqual({
      times: [
        { hour: 9, minute: 5, label: '09:05' },
        { hour: 20, minute: 0, label: '20:00' },
        { hour: 22, minute: 0, label: '22:00' },
      ],
      timeZone: 'America/New_York',
    });
    expect(parseWordleReminderConfig({ WORDLE_REMINDER_TIMES: '23:59' })).toEqual({
      times: [{ hour: 23, minute: 59, label: '23:59' }],
      timeZone: DEFAULT_WORDLE_TIMEZONE,
    });
  });

  it.each(['24:00', '9:00', '20:60', '20:00:00', '8pm', 'abc'])(
    'returns null for invalid time %s',
    (time) => {
      expect(parseWordleReminderConfig({ WORDLE_REMINDER_TIMES: time })).toBeNull();
      expect(parseWordleReminderConfig({ WORDLE_REMINDER_TIMES: `20:00,${time}` })).toBeNull();
    }
  );

  it('returns null for an invalid timezone', () => {
    expect(parseWordleReminderConfig({ WORDLE_TIMEZONE: 'Mars/Olympus' })).toBeNull();
  });
});

describe('nextReminderOccurrence', () => {
  it('returns the first slot today when both configured times are still ahead', () => {
    const now = Date.parse('2026-06-15T20:00:00Z'); // 15:00 CDT
    expect(nextReminderOccurrence(now, CHICAGO)).toEqual({
      atMs: Date.parse('2026-06-16T01:00:00.000Z'), // 20:00 CDT
      day: '2026-06-15',
      slot: '20:00',
    });
  });

  it('returns the second slot today once the first has passed', () => {
    const now = Date.parse('2026-06-16T02:00:00Z'); // 21:00 CDT on Jun 15
    expect(nextReminderOccurrence(now, CHICAGO)).toEqual({
      atMs: Date.parse('2026-06-16T03:00:00.000Z'), // 22:00 CDT
      day: '2026-06-15',
      slot: '22:00',
    });
  });

  it('never returns the current instant and advances to the next slot at an exact time', () => {
    const now = Date.parse('2026-06-16T01:00:00Z'); // exactly 20:00 CDT
    expect(nextReminderOccurrence(now, CHICAGO)).toEqual({
      atMs: Date.parse('2026-06-16T03:00:00.000Z'),
      day: '2026-06-15',
      slot: '22:00',
    });
  });

  it('advances to tomorrow\'s first slot after today\'s last slot', () => {
    const now = Date.parse('2026-06-16T03:00:00Z'); // exactly 22:00 CDT
    expect(nextReminderOccurrence(now, CHICAGO)).toEqual({
      atMs: Date.parse('2026-06-17T01:00:00.000Z'),
      day: '2026-06-16',
      slot: '20:00',
    });

    const later = Date.parse('2026-06-16T04:00:00Z'); // 23:00 CDT
    expect(nextReminderOccurrence(later, CHICAGO)).toEqual({
      atMs: Date.parse('2026-06-17T01:00:00.000Z'),
      day: '2026-06-16',
      slot: '20:00',
    });
  });

  it('handles the America/Chicago spring-forward transition', () => {
    // 2026-03-08: clocks jump 02:00 CST -> 03:00 CDT.
    const now = Date.parse('2026-03-08T05:00:00Z'); // Mar 7 23:00 CST
    const next = nextReminderOccurrence(now, CHICAGO);
    expect(next).toEqual({
      atMs: Date.parse('2026-03-09T01:00:00.000Z'), // Mar 8 20:00 CDT
      day: '2026-03-08',
      slot: '20:00',
    });
    expect(next.atMs - now).toBe(20 * 60 * 60 * 1000);
  });

  it('keeps the intended day and slot when a configured time falls in the DST gap', () => {
    const gapConfig = {
      times: [{ hour: 2, minute: 30, label: '02:30' }],
      timeZone: 'America/Chicago',
    };
    const now = Date.parse('2026-03-08T07:00:00Z'); // Mar 8 01:00 CST
    const next = nextReminderOccurrence(now, gapConfig);
    expect(next).toEqual({
      atMs: Date.parse('2026-03-08T08:30:00.000Z'), // shifted to 03:30 CDT
      day: '2026-03-08',
      slot: '02:30',
    });
  });

  it('handles the America/Chicago fall-back transition', () => {
    // 2026-11-01: clocks fall back 02:00 CDT -> 01:00 CST.
    const now = Date.parse('2026-11-01T04:00:00Z'); // Oct 31 23:00 CDT
    const next = nextReminderOccurrence(now, CHICAGO);
    expect(next).toEqual({
      atMs: Date.parse('2026-11-02T02:00:00.000Z'), // Nov 1 20:00 CST
      day: '2026-11-01',
      slot: '20:00',
    });
    expect(next.atMs - now).toBe(22 * 60 * 60 * 1000);
  });

  it('computes the local calendar day in the configured timezone', () => {
    expect(localDayString(Date.parse('2026-06-16T02:00:00Z'), 'America/Chicago')).toBe(
      '2026-06-15'
    );
  });
});

describe('formatReminderMessages', () => {
  it('formats the exact reminder line and chunks mentions over 2000 characters', () => {
    expect(formatReminderMessages(['1', '2'])).toEqual([
      "Wordle reminder: <@1> <@2> you haven't played today's Wordle yet!",
    ]);
    expect(formatReminderMessages([])).toEqual([]);

    const ids = Array.from({ length: 200 }, (_, index) => `user${index}`);
    const messages = formatReminderMessages(ids);
    expect(messages.length).toBeGreaterThan(1);
    for (const message of messages) {
      expect(message.length).toBeLessThanOrEqual(2000);
      expect(message.startsWith('Wordle reminder: ')).toBe(true);
      expect(message.endsWith("you haven't played today's Wordle yet!")).toBe(true);
    }
    const combined = messages.join(' ');
    for (const id of ids) expect(combined).toContain(`<@${id}>`);
  });
});

describe('WordleReminderService persistence', () => {
  it('opts users in idempotently and out, persisting across calls', () => {
    expect(WordleReminderService.isSubscribed('u1')).toBe(false);
    expect(WordleReminderService.listSubscribers()).toEqual([]);

    WordleReminderService.setSubscribed('u1', true);
    WordleReminderService.setSubscribed('u1', true);
    WordleReminderService.setSubscribed('u2', true);

    expect(WordleReminderService.isSubscribed('u1')).toBe(true);
    expect(WordleReminderService.listSubscribers().sort()).toEqual(['u1', 'u2']);

    WordleReminderService.setSubscribed('u1', false);
    WordleReminderService.setSubscribed('u1', false);
    expect(WordleReminderService.isSubscribed('u1')).toBe(false);
    expect(WordleReminderService.listSubscribers()).toEqual(['u2']);
  });

  it('records a run once per day and slot', () => {
    expect(WordleReminderService.hasRun('2026-06-15', '20:00')).toBe(false);
    WordleReminderService.recordRun(
      '2026-06-15',
      '20:00',
      2,
      '2026-06-16T01:00:00.000Z'
    );
    expect(WordleReminderService.hasRun('2026-06-15', '20:00')).toBe(true);
    expect(WordleReminderService.getRun('2026-06-15', '20:00')).toEqual({
      day: '2026-06-15',
      slot: '20:00',
      sentAt: '2026-06-16T01:00:00.000Z',
      remindedCount: 2,
    });

    WordleReminderService.recordRun('2026-06-15', '20:00', 9, 'later');
    expect(WordleReminderService.getRun('2026-06-15', '20:00')?.remindedCount).toBe(2);

    expect(WordleReminderService.hasRun('2026-06-15', '22:00')).toBe(false);
    WordleReminderService.recordRun(
      '2026-06-15',
      '22:00',
      5,
      '2026-06-16T03:00:00.000Z'
    );
    expect(WordleReminderService.hasRun('2026-06-15', '22:00')).toBe(true);
    expect(WordleReminderService.getRun('2026-06-15', '22:00')).toEqual({
      day: '2026-06-15',
      slot: '22:00',
      sentAt: '2026-06-16T03:00:00.000Z',
      remindedCount: 5,
    });
    expect(WordleReminderService.getRun('2026-06-15', '20:00')?.remindedCount).toBe(2);
  });
});

describe('runWordleReminder', () => {
  const NOW = new Date('2026-06-15T22:00:00Z'); // 17:00 CDT on 2026-06-15
  const DAY = '2026-06-15';
  const TODAY = new Date('2026-06-15T18:00:00Z');
  const YESTERDAY = new Date('2026-06-14T18:00:00Z');

  it('mentions only subscribers who have not played today and records the run', async () => {
    WordleReminderService.setSubscribed('u1', true);
    WordleReminderService.setSubscribed('u2', true);
    WordleReminderService.setSubscribed('u3', true);

    const { client, sent, scanCalls } = fakeClient({
      members: [
        { id: 'u1', displayName: 'Alice' },
        { id: 'u2', displayName: 'Bob' },
        { id: 'u3', displayName: 'Cara' },
      ],
      messages: [
        {
          id: 'm4',
          authorId: WORDLE_BOT_ID,
          content: "**Your group is on a 54 day streak!** ... Here are yesterday's results:",
          createdAt: new Date('2026-06-15T20:00:00Z'),
        },
        {
          id: 'm3',
          authorId: WORDLE_BOT_ID,
          content: 'Alice was playing',
          createdAt: TODAY,
        },
        {
          id: 'm2',
          authorId: 'not-the-wordle-bot',
          content: 'Bob was playing',
          createdAt: new Date('2026-06-15T19:00:00Z'),
        },
        {
          id: 'm1',
          authorId: WORDLE_BOT_ID,
          content: 'Cara was playing',
          createdAt: YESTERDAY,
        },
      ],
    });

    const result = await runWordleReminder(client, { now: NOW, config: CHICAGO, slot: '20:00' });

    expect(result).toEqual({ day: DAY, status: 'sent', remindedCount: 2 });
    expect(sent).toEqual([
      "Wordle reminder: <@u2> <@u3> you haven't played today's Wordle yet!",
    ]);
    expect(scanCalls).toHaveLength(1);
    expect(WordleReminderService.hasRun(DAY, '20:00')).toBe(true);
    expect(WordleReminderService.getRun(DAY, '20:00')?.remindedCount).toBe(2);
  });

  it('marks both players from a pair notice as played', async () => {
    WordleReminderService.setSubscribed('u1', true);
    WordleReminderService.setSubscribed('u2', true);
    WordleReminderService.setSubscribed('u3', true);

    const { client, sent } = fakeClient({
      members: [
        { id: 'u1', displayName: 'Alice' },
        { id: 'u2', displayName: 'Bob' },
        { id: 'u3', displayName: 'Cara' },
      ],
      messages: [
        {
          id: 'm1',
          authorId: WORDLE_BOT_ID,
          content: 'Alice and Bob were playing',
          createdAt: TODAY,
        },
      ],
    });

    const result = await runWordleReminder(client, { now: NOW, config: CHICAGO, slot: '20:00' });

    expect(result?.remindedCount).toBe(1);
    expect(sent).toEqual([
      "Wordle reminder: <@u3> you haven't played today's Wordle yet!",
    ]);
  });

  it('paginates recent history to find today\'s bot notices', async () => {
    WordleReminderService.setSubscribed('u1', true);
    const messages: FakeMessage[] = [];
    for (let index = 0; index < 150; index += 1) {
      messages.push({
        id: `m${150 - index}`,
        authorId: WORDLE_BOT_ID,
        content: index === 120 ? 'Alice was playing' : 'not a play notice',
        createdAt: new Date(TODAY.getTime() - index * 1000),
      });
    }

    const { client, sent, scanCalls } = fakeClient({
      members: [{ id: 'u1', displayName: 'Alice' }],
      messages,
    });

    const result = await runWordleReminder(client, { now: NOW, config: CHICAGO, slot: '20:00' });

    expect(result?.status).toBe('nothing-to-send');
    expect(sent).toEqual([]);
    expect(scanCalls).toHaveLength(2);
    expect(scanCalls[0]).toEqual({ limit: 100 });
    expect(scanCalls[1].limit).toBe(100);
    expect(scanCalls[1].before).toBeDefined();
  });

  it('caps the scan at 10 pages', async () => {
    WordleReminderService.setSubscribed('u1', true);
    const messages: FakeMessage[] = [];
    for (let index = 0; index < 1001; index += 1) {
      messages.push({
        id: `m${1001 - index}`,
        authorId: 'someone-else',
        content: 'chatter',
        createdAt: new Date(TODAY.getTime() - index * 1000),
      });
    }
    const { client, sent, scanCalls } = fakeClient({
      messages,
      members: [{ id: 'u1', displayName: 'Alice' }],
    });

    const result = await runWordleReminder(client, { now: NOW, config: CHICAGO, slot: '20:00' });

    expect(result).toEqual({ day: DAY, status: 'sent', remindedCount: 1 });
    expect(sent).toEqual([
      "Wordle reminder: <@u1> you haven't played today's Wordle yet!",
    ]);
    expect(scanCalls).toHaveLength(10);
  });

  it('skips a duplicate same-day and same-slot run without touching Discord', async () => {
    WordleReminderService.setSubscribed('u1', true);
    WordleReminderService.recordRun(DAY, '20:00', 1);
    const { client, sent, scanCalls } = fakeClient({ scanThrows: true });

    const result = await runWordleReminder(client, {
      now: NOW,
      config: CHICAGO,
      slot: '20:00',
    });

    expect(result).toEqual({ day: DAY, status: 'already-ran', remindedCount: 0 });
    expect(scanCalls).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('runs again at a later slot the same day and re-pings the same pending user', async () => {
    WordleReminderService.setSubscribed('u1', true);
    const { client, sent } = fakeClient({
      members: [{ id: 'u1', displayName: 'Alice' }],
    });

    const first = await runWordleReminder(client, {
      now: new Date('2026-06-16T01:00:00Z'), // 20:00 CDT on 2026-06-15
      config: CHICAGO,
      slot: '20:00',
    });
    const second = await runWordleReminder(client, {
      now: new Date('2026-06-16T03:00:00Z'), // 22:00 CDT on 2026-06-15
      config: CHICAGO,
      slot: '22:00',
    });

    expect(first).toEqual({ day: DAY, status: 'sent', remindedCount: 1 });
    expect(second).toEqual({ day: DAY, status: 'sent', remindedCount: 1 });
    expect(sent).toEqual([
      "Wordle reminder: <@u1> you haven't played today's Wordle yet!",
      "Wordle reminder: <@u1> you haven't played today's Wordle yet!",
    ]);
    expect(WordleReminderService.hasRun(DAY, '20:00')).toBe(true);
    expect(WordleReminderService.hasRun(DAY, '22:00')).toBe(true);
  });

  it('sends nothing and still records the day when there are no subscribers', async () => {
    const { client, sent, scanCalls } = fakeClient({ scanThrows: true });

    const result = await runWordleReminder(client, { now: NOW, config: CHICAGO, slot: '20:00' });

    expect(result).toEqual({ day: DAY, status: 'nothing-to-send', remindedCount: 0 });
    expect(sent).toEqual([]);
    expect(scanCalls).toEqual([]);
    expect(WordleReminderService.hasRun(DAY, '20:00')).toBe(true);
    expect(WordleReminderService.getRun(DAY, '20:00')?.remindedCount).toBe(0);
  });

  it('does not ping subscribers who are no longer in the guild', async () => {
    WordleReminderService.setSubscribed('u1', true);
    WordleReminderService.setSubscribed('u2', true);
    const { client, sent } = fakeClient({
      members: [{ id: 'u1', displayName: 'Alice' }],
    });

    const result = await runWordleReminder(client, { now: NOW, config: CHICAGO, slot: '20:00' });

    expect(result).toEqual({ day: DAY, status: 'sent', remindedCount: 1 });
    expect(sent).toEqual([
      "Wordle reminder: <@u1> you haven't played today's Wordle yet!",
    ]);
  });

  it('returns null without touching Discord when the schedule config is invalid', async () => {
    process.env.WORDLE_REMINDER_TIMES = '25:00';
    const { client, sent, scanCalls } = fakeClient({ scanThrows: true });

    const result = await runWordleReminder(client, { now: NOW, slot: '20:00' });

    expect(result).toBeNull();
    expect(sent).toEqual([]);
    expect(scanCalls).toEqual([]);
  });

  it('sends nothing when every subscriber already played', async () => {
    WordleReminderService.setSubscribed('u1', true);
    const { client, sent } = fakeClient({
      members: [{ id: 'u1', displayName: 'Alice' }],
      messages: [
        {
          id: 'm1',
          authorId: WORDLE_BOT_ID,
          content: 'Alice is playing',
          createdAt: TODAY,
        },
      ],
    });

    const result = await runWordleReminder(client, { now: NOW, config: CHICAGO, slot: '20:00' });

    expect(result).toEqual({ day: DAY, status: 'nothing-to-send', remindedCount: 0 });
    expect(sent).toEqual([]);
    expect(WordleReminderService.hasRun(DAY, '20:00')).toBe(true);
  });

  it('does not record the day when the scan fails', async () => {
    WordleReminderService.setSubscribed('u1', true);
    const { client, sent } = fakeClient({ scanThrows: true });

    const result = await runWordleReminder(client, { now: NOW, config: CHICAGO, slot: '20:00' });

    expect(result).toEqual({ day: DAY, status: 'failed', remindedCount: 0 });
    expect(sent).toEqual([]);
    expect(WordleReminderService.hasRun(DAY, '20:00')).toBe(false);
  });

  it('does not record the day when the send fails', async () => {
    WordleReminderService.setSubscribed('u1', true);
    const { client, sent } = fakeClient({
      sendThrows: true,
      members: [{ id: 'u1', displayName: 'Alice' }],
    });

    const result = await runWordleReminder(client, { now: NOW, config: CHICAGO, slot: '20:00' });

    expect(result).toEqual({ day: DAY, status: 'failed', remindedCount: 0 });
    expect(sent).toEqual([]);
    expect(WordleReminderService.hasRun(DAY, '20:00')).toBe(false);
  });

  it('does not record the day when the channel is not sendable', async () => {
    WordleReminderService.setSubscribed('u1', true);
    const { client, sent } = fakeClient({ sendable: false });

    const result = await runWordleReminder(client, { now: NOW, config: CHICAGO, slot: '20:00' });

    expect(result).toEqual({ day: DAY, status: 'failed', remindedCount: 0 });
    expect(sent).toEqual([]);
    expect(WordleReminderService.hasRun(DAY, '20:00')).toBe(false);
  });

  it('does not record the day when guild members cannot be fetched', async () => {
    WordleReminderService.setSubscribed('u1', true);
    const { client, sent } = fakeClient({ membersFetchThrows: true });

    const result = await runWordleReminder(client, { now: NOW, config: CHICAGO, slot: '20:00' });

    expect(result).toEqual({ day: DAY, status: 'failed', remindedCount: 0 });
    expect(sent).toEqual([]);
    expect(WordleReminderService.hasRun(DAY, '20:00')).toBe(false);
  });
});

describe('startWordleReminder', () => {
  it('is disabled outside production and schedules no timer', () => {
    process.env.NODE_ENV = 'test';
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const { client } = fakeClient();

    const handle = startWordleReminder(client);
    handle.stop();

    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(logRecords()).toMatchObject([
      {
        scope: 'wordle-reminder',
        level: 'debug',
        msg: 'Wordle reminders are off (NODE_ENV is not production)',
      },
    ]);
  });

  it('logs a warning and disables reminders for invalid config in production', () => {
    process.env.NODE_ENV = 'production';
    process.env.WORDLE_REMINDER_TIMES = '25:00';
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const { client } = fakeClient();

    const handle = startWordleReminder(client);
    handle.stop();

    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(logRecords()).toMatchObject([
      {
        scope: 'wordle-reminder',
        level: 'warn',
        msg: 'Wordle reminders disabled; invalid schedule configuration',
      },
    ]);
  });

  it('fires at 20:00 and 22:00, re-arms for the next day, and stops cleanly', async () => {
    process.env.NODE_ENV = 'production';
    WordleReminderService.setSubscribed('u1', true);

    const { client, sent } = fakeClient({
      members: [{ id: 'u1', displayName: 'Alice' }],
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-15T12:00:00Z')); // 07:00 CDT
    const handle = startWordleReminder(client);
    expect(sent).toEqual([]);

    // 2026-06-16T01:00:00Z is 20:00 CDT on 2026-06-15.
    await vi.advanceTimersByTimeAsync(13 * 60 * 60 * 1000);
    expect(sent).toHaveLength(1);
    expect(WordleReminderService.hasRun('2026-06-15', '20:00')).toBe(true);
    expect(WordleReminderService.hasRun('2026-06-15', '22:00')).toBe(false);

    // 2026-06-16T03:00:00Z is 22:00 CDT on 2026-06-15; the same pending user is pinged again.
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toBe(sent[0]);
    expect(WordleReminderService.hasRun('2026-06-15', '22:00')).toBe(true);

    // 2026-06-17T01:00:00Z is 20:00 CDT on 2026-06-16.
    await vi.advanceTimersByTimeAsync(22 * 60 * 60 * 1000);
    expect(sent).toHaveLength(3);
    expect(WordleReminderService.hasRun('2026-06-16', '20:00')).toBe(true);

    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    expect(sent).toHaveLength(4);
    expect(WordleReminderService.hasRun('2026-06-16', '22:00')).toBe(true);

    handle.stop();
    await vi.advanceTimersByTimeAsync(48 * 60 * 60 * 1000);
    expect(sent).toHaveLength(4);
  });
});
