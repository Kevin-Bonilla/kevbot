import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import type { SlashCommand } from '../types';
import { WordleReminderService } from '../services/wordle-reminder.service';

/**
 * `/wordle-reminder enabled:<true|false>` — opt in or out of the daily Wordle
 * reminder. Unrestricted: anyone in the server may opt themselves in or out,
 * and the reply is ephemeral so the channel stays quiet.
 *
 * The reminder itself is scheduled in src/services/wordle-reminder.service.ts
 * and only runs in production; this command just toggles the stored
 * subscription in data/kevbot.db.
 */
export const wordleReminderCommand: SlashCommand = {
  data: new SlashCommandBuilder()
    .setName('wordle-reminder')
    .setDescription('Opt in or out of daily Wordle reminders')
    .addBooleanOption((option) =>
      option
        .setName('enabled')
        .setDescription('Turn daily Wordle reminders on or off')
        .setRequired(true)
    ),
  execute: async (interaction) => {
    const enabled = interaction.options.getBoolean('enabled', true);
    WordleReminderService.setSubscribed(interaction.user.id, enabled);
    await interaction.reply({
      content: enabled
        ? "You're opted in to daily Wordle reminders."
        : "You're opted out of daily Wordle reminders.",
      flags: MessageFlags.Ephemeral,
    });
  },
};
