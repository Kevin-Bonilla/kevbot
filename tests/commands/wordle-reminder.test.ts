import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MessageFlags } from 'discord.js';
import type { ChatInputCommandInteraction } from 'discord.js';
import { wordleReminderCommand } from '../../src/commands/wordle-reminder';
import { WordleReminderService } from '../../src/services/wordle-reminder.service';
import { closeDatabase } from '../../src/services/database.service';

/**
 * `/wordle-reminder` command tests against a fake interaction and the real
 * service/SQLite persistence, isolated in a temp KEVBOT_DATA_DIR per test.
 */

let tempDir: string;
const originalDataDir = process.env.KEVBOT_DATA_DIR;
const originalLogFile = process.env.LOG_FILE;

type ReplyPayload = string | { content?: string; flags?: number };

function fakeInteraction(
  enabled: boolean,
  userId = 'user-1'
): {
  interaction: ChatInputCommandInteraction;
  replies: string[];
  flags: Array<number | undefined>;
} {
  const replies: string[] = [];
  const flags: Array<number | undefined> = [];
  const interaction = {
    user: { id: userId },
    options: {
      getBoolean: (name: string, required: boolean) => {
        expect(name).toBe('enabled');
        expect(required).toBe(true);
        return enabled;
      },
    },
    reply: async (payload: ReplyPayload) => {
      if (typeof payload === 'string') {
        replies.push(payload);
        flags.push(undefined);
      } else {
        replies.push(payload.content ?? '');
        flags.push(payload.flags);
      }
    },
  };
  return { interaction: interaction as unknown as ChatInputCommandInteraction, replies, flags };
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kevbot-wordle-cmd-'));
  process.env.KEVBOT_DATA_DIR = tempDir;
  process.env.LOG_FILE = path.join(tempDir, 'kevbot.log');
});

afterEach(() => {
  closeDatabase();
  if (originalDataDir === undefined) delete process.env.KEVBOT_DATA_DIR;
  else process.env.KEVBOT_DATA_DIR = originalDataDir;
  if (originalLogFile === undefined) delete process.env.LOG_FILE;
  else process.env.LOG_FILE = originalLogFile;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('/wordle-reminder', () => {
  it('opts a user in with an ephemeral confirmation and persists it', async () => {
    const { interaction, replies, flags } = fakeInteraction(true, 'user-42');

    await wordleReminderCommand.execute(interaction);

    expect(replies).toEqual(["You're opted in to daily Wordle reminders."]);
    expect(flags).toEqual([MessageFlags.Ephemeral]);
    expect(WordleReminderService.isSubscribed('user-42')).toBe(true);
    expect(WordleReminderService.listSubscribers()).toEqual(['user-42']);
  });

  it('opts a subscribed user out and removes the persisted row', async () => {
    WordleReminderService.setSubscribed('user-42', true);
    const { interaction, replies, flags } = fakeInteraction(false, 'user-42');

    await wordleReminderCommand.execute(interaction);

    expect(replies).toEqual(["You're opted out of daily Wordle reminders."]);
    expect(flags).toEqual([MessageFlags.Ephemeral]);
    expect(WordleReminderService.isSubscribed('user-42')).toBe(false);
    expect(WordleReminderService.listSubscribers()).toEqual([]);
  });

  it('opting out when not subscribed is an idempotent ephemeral confirmation', async () => {
    const { interaction, replies, flags } = fakeInteraction(false, 'user-99');

    await wordleReminderCommand.execute(interaction);

    expect(replies).toEqual(["You're opted out of daily Wordle reminders."]);
    expect(flags).toEqual([MessageFlags.Ephemeral]);
    expect(WordleReminderService.listSubscribers()).toEqual([]);
  });
});
