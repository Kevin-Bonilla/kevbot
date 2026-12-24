import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MessageFlags } from 'discord.js';
import type { ChatInputCommandInteraction } from 'discord.js';
import {
  deathCounterCommand,
  deathLeaderboardCommand,
  diedCommand,
  formatLeaderboard,
  undiedCommand,
} from '../../src/commands/death';
import { DeathCounterService } from '../../src/services/death-counter.service';
import { closeDatabase } from '../../src/services/database.service';

/**
 * Command-level tests: they exercise the real execute() handlers against a
 * fake interaction, so option reading, reply formatting, and the leaderboard's
 * multi-message paging are covered without a Discord connection.
 */

let tempDir: string;
const originalDataDir = process.env.KEVBOT_DATA_DIR;
const originalLogFile = process.env.LOG_FILE;

type ReplyPayload = string | { content?: string; flags?: number };

/** Minimal stand-in for the parts of ChatInputCommandInteraction we use. */
function fakeInteraction(name?: string): {
  interaction: ChatInputCommandInteraction;
  replies: string[];
  flags: Array<number | undefined>;
} {
  const replies: string[] = [];
  const flags: Array<number | undefined> = [];
  const record = (payload: ReplyPayload): void => {
    if (typeof payload === 'string') {
      replies.push(payload);
      flags.push(undefined);
    } else {
      replies.push(payload.content ?? '');
      flags.push(payload.flags);
    }
  };
  const interaction = {
    options: { getString: () => name ?? null },
    reply: async (payload: ReplyPayload) => {
      record(payload);
    },
    followUp: async (payload: ReplyPayload) => {
      record(payload);
    },
    replied: false,
    deferred: false,
  };
  return { interaction: interaction as unknown as ChatInputCommandInteraction, replies, flags };
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kevbot-death-cmd-'));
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

describe('/died', () => {
  it('announces a first death differently from later ones', async () => {
    const first = fakeInteraction('Matthew');
    await diedCommand.execute(first.interaction);
    expect(first.replies[0]).toContain('Matthew');
    expect(first.replies[0]).toMatch(/first death/i);

    const second = fakeInteraction('matthew');
    await diedCommand.execute(second.interaction);
    expect(second.replies[0]).toContain('**2**');
    expect(second.replies[0]).toMatch(/deaths/i);
  });

  it('voices the most recent display casing', async () => {
    DeathCounterService.increment('matthew');
    const { interaction, replies } = fakeInteraction('MATTHEW');
    await diedCommand.execute(interaction);
    expect(replies[0]).toContain('**MATTHEW**');
  });

  it('replies with usage instead of counting a whitespace-only name', async () => {
    const { interaction, replies, flags } = fakeInteraction('   ');
    await diedCommand.execute(interaction);

    expect(replies[0]).toBe('Please include a character name, for example `/died Matthew`.');
    expect(flags[0]).toBe(MessageFlags.Ephemeral);
    // Fail closed: a blank name must not create a character.
    expect(DeathCounterService.list()).toEqual([]);
  });
});

describe('/deathcounter', () => {
  it('says nothing is recorded for an unknown character', async () => {
    const { interaction, replies } = fakeInteraction('Nobody');
    await deathCounterCommand.execute(interaction);
    expect(replies[0]).toBe('No deaths recorded for **Nobody** yet.');
  });

  it('reports one death in the singular, using the stored casing', async () => {
    DeathCounterService.increment('Matthew');
    const { interaction, replies } = fakeInteraction('matthew');
    await deathCounterCommand.execute(interaction);
    expect(replies[0]).toBe('**Matthew** has died once.');
  });

  it('reports multiple deaths with the total', async () => {
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');
    const { interaction, replies } = fakeInteraction('Matthew');
    await deathCounterCommand.execute(interaction);
    expect(replies[0]).toBe('**Matthew** has died **2** times.');
  });

  it('replies with usage for a whitespace-only name', async () => {
    const { interaction, replies, flags } = fakeInteraction('  ');
    await deathCounterCommand.execute(interaction);

    expect(replies[0]).toBe(
      'Please include a character name, for example `/deathcounter Matthew`.'
    );
    expect(flags[0]).toBe(MessageFlags.Ephemeral);
  });
});

describe('/undied', () => {
  it('reports the new total after undoing one of several deaths', async () => {
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');

    const { interaction, replies, flags } = fakeInteraction('matthew');
    await undiedCommand.execute(interaction);

    expect(replies[0]).toBe('**Matthew** is back to **2** deaths.');
    expect(flags[0]).toBeUndefined();
    expect(DeathCounterService.get('Matthew')).toEqual({ name: 'Matthew', deaths: 2 });
  });

  it('uses the singular when one death remains', async () => {
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');

    const { interaction, replies } = fakeInteraction('Matthew');
    await undiedCommand.execute(interaction);

    expect(replies[0]).toBe('**Matthew** is back to **1** death.');
    expect(DeathCounterService.get('Matthew')).toEqual({ name: 'Matthew', deaths: 1 });
  });

  it('announces the removal when the last death is undone', async () => {
    DeathCounterService.increment('Matthew');

    const { interaction, replies } = fakeInteraction('matthew');
    await undiedCommand.execute(interaction);

    expect(replies[0]).toBe('**Matthew** is back to zero deaths and removed from the counter.');
    expect(DeathCounterService.get('Matthew')).toBeNull();
    expect(DeathCounterService.list()).toEqual([]);
  });

  it('makes /deathcounter report none and drops the character from the leaderboard', async () => {
    DeathCounterService.increment('Matthew');
    await undiedCommand.execute(fakeInteraction('Matthew').interaction);

    const counter = fakeInteraction('Matthew');
    await deathCounterCommand.execute(counter.interaction);
    expect(counter.replies[0]).toBe('No deaths recorded for **Matthew** yet.');

    const board = fakeInteraction();
    await deathLeaderboardCommand.execute(board.interaction);
    expect(board.replies[0]).toContain('No deaths recorded yet');
  });

  it('reports an unknown name without creating a row', async () => {
    const { interaction, replies } = fakeInteraction('Nobody');
    await undiedCommand.execute(interaction);

    expect(replies[0]).toBe('No deaths recorded for **Nobody** yet.');
    expect(DeathCounterService.list()).toEqual([]);
  });

  it('answers a repeated /undied on a missing name the same way', async () => {
    DeathCounterService.increment('Matthew');
    await undiedCommand.execute(fakeInteraction('Matthew').interaction);

    const second = fakeInteraction('Matthew');
    await undiedCommand.execute(second.interaction);

    expect(second.replies[0]).toBe('No deaths recorded for **Matthew** yet.');
    expect(DeathCounterService.list()).toEqual([]);
  });

  it('replies with ephemeral usage for a blank name and leaves the counter alone', async () => {
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');

    const { interaction, replies, flags } = fakeInteraction('   ');
    await undiedCommand.execute(interaction);

    expect(replies[0]).toBe('Please include a character name, for example `/undied Matthew`.');
    expect(flags[0]).toBe(MessageFlags.Ephemeral);
    expect(DeathCounterService.get('Matthew')).toEqual({ name: 'Matthew', deaths: 2 });
  });

  it('escapes markdown characters in the stored name on a decrement', async () => {
    DeathCounterService.increment('Mat*hew_');
    DeathCounterService.increment('Mat*hew_');

    const { interaction, replies } = fakeInteraction('mat*hew_');
    await undiedCommand.execute(interaction);

    expect(replies[0]).toBe('**Mat\\*hew\\_** is back to **1** death.');
  });

  it('escapes markdown characters in the stored name on a removal', async () => {
    DeathCounterService.increment('Mat*hew_');

    const { interaction, replies } = fakeInteraction('MAT*HEW_');
    await undiedCommand.execute(interaction);

    expect(replies[0]).toBe(
      '**Mat\\*hew\\_** is back to zero deaths and removed from the counter.'
    );
  });

  it('escapes markdown characters in the unknown-name reply', async () => {
    const { interaction, replies } = fakeInteraction('**Nobody**');
    await undiedCommand.execute(interaction);

    expect(replies[0]).toBe('No deaths recorded for **\\*\\*Nobody\\*\\*** yet.');
    expect(DeathCounterService.list()).toEqual([]);
  });
});

describe('/deathleaderboard', () => {
  it('points at /died when the board is empty', async () => {
    const { interaction, replies } = fakeInteraction();
    await deathLeaderboardCommand.execute(interaction);
    expect(replies[0]).toContain('No deaths recorded yet');
    expect(replies[0]).toContain('/died');
  });

  it('lists characters in descending order with a total', async () => {
    DeathCounterService.increment('Kevin');
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');
    DeathCounterService.increment('Matthew');

    const { interaction, replies } = fakeInteraction();
    await deathLeaderboardCommand.execute(interaction);

    expect(replies).toHaveLength(1);
    expect(replies[0].indexOf('Matthew')).toBeLessThan(replies[0].indexOf('Kevin'));
    expect(replies[0]).toContain('Total: **4** deaths across 2 characters.');
  });

  it('pages a board too long for one Discord message', async () => {
    const counters = Array.from({ length: 150 }, (_, i) => ({
      name: `Player${i}`,
      deaths: 150 - i,
    }));
    const messages = formatLeaderboard(counters);

    expect(messages.length).toBeGreaterThan(1);
    for (const message of messages) {
      expect(message.length).toBeLessThanOrEqual(1900);
      expect(message.startsWith('💀 **Death leaderboard**')).toBe(true);
    }
    // The footer only needs to appear once, on the final message.
    expect(messages[messages.length - 1]).toContain('across 150 characters');
  });
});
