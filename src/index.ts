import { Client, GatewayIntentBits, MessageFlags } from 'discord.js';
import type { ButtonInteraction, ChatInputCommandInteraction } from 'discord.js';
import dotenv from 'dotenv';
import { createLogger, logTarget } from './logging/logger';
import { attachGatewayLogging } from './logging/gateway';
import { closeDatabase } from './services/database.service';
import { announceBackUp, announceGoingDown } from './services/deployment.service';
import { startHeartbeat } from './services/heartbeat.service';
import { startErrorAlerts } from './services/error-alert.service';
import { startBatteryAlerts } from './services/battery-alerts.service';
import { startWordleReminder } from './services/wordle-reminder.service';
import { handlePurgeButton, PURGE_BUTTON_IDS } from './commands/index';
import { slashCommands } from './commands/registry';

dotenv.config();

const log = createLogger('bot');
let shuttingDown = false;

/**
 * Record the effective logging setup before anything else can fail.
 *
 * Logs stay on the host, in the systemd journal and the file named here, so
 * when a line is missing the first question is "is the bot writing where I am
 * reading?" This line answers it from the log itself. Keep the format
 * stable-ish: operators grep these fields and paths.
 */
const logging = logTarget();
log.info('Kevbot starting', {
  node: process.version,
  env: process.env.NODE_ENV ?? 'development',
});
log.info('Logging configured', { level: logging.level, file: logging.file });

/**
 * Intents are deliberately minimal now that the bot is slash-only.
 *
 *  - Guilds: guild/channel caches, needed for the purge scan.
 *  - GuildMembers: the privileged intent the member-fetch REST calls and the
 *    purge's `guild.members.fetch()` rely on.
 *
 * GuildMessages and MessageContent are gone with the `!` commands. Slash
 * commands arrive over the interactions gateway, not as message events, so
 * requesting MessageContent would only widen the bot's privilege for no gain
 * (and it is the intent Discord requires extra approval for). The Wordle
 * reminder scans channel history over REST, which uses the app's Message
 * Content toggle in the Developer Portal rather than a gateway intent.
 */
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
  ],
});

attachGatewayLogging(client, {
  // discord.js will not reconnect a shard after an unrecoverable close, and
  // Client.isReady() stays true. Exit so systemd restarts the bot instead of
  // letting the heartbeat ping for a process that is permanently deaf.
  onUnrecoverableDisconnect: () => {
    if (!shuttingDown) process.exit(1);
  },
});
const heartbeat = startHeartbeat(client);
const errorAlerts = startErrorAlerts(client);
let batteryAlerts: { stop(): void } | null = null;
let wordleReminders: { stop(): void } = { stop() {} };

const TOKEN = process.env.DISCORD_TOKEN;

/**
 * Discord's hard cap on guild-scoped CHAT_INPUT commands (the same number
 * applies globally). Long past this the guild's command list would also be
 * unusable in the client, so refuse the registration instead of half-failing.
 */
const MAX_GUILD_COMMANDS = 100;

/**
 * Publishes the slash commands to every guild the bot is in.
 *
 * Guild-scoped registration is deliberate: global commands can take an hour to
 * propagate, while guild commands appear immediately, and this bot serves one
 * community. `set()` is idempotent, so a restart is the normal way to deploy a
 * command change. Failures are logged, not thrown — a registration problem
 * must not stop the bot from answering anything else.
 */
async function registerSlashCommands(): Promise<void> {
  const body = slashCommands.map((command) => command.data.toJSON());
  if (body.length > MAX_GUILD_COMMANDS) {
    log.error('Refusing to register slash commands: Discord caps guild commands', {
      commandCount: body.length,
      maxGuildCommands: MAX_GUILD_COMMANDS,
    });
    return;
  }

  const guilds = [...client.guilds.cache.values()];
  if (guilds.length === 0) {
    log.warn('No guilds cached at startup; skipped slash command registration');
    return;
  }

  for (const guild of guilds) {
    try {
      await guild.commands.set(body);
      log.info('Registered slash commands', {
        guildId: guild.id,
        guildName: guild.name,
        commandCount: body.length,
      });
    } catch (err) {
      log.error('Failed to register slash commands', {
        guildId: guild.id,
        guildName: guild.name,
        err,
      });
    }
  }
}

/**
 * Event listener for when the bot is ready.
 */
client.once('clientReady', () => {
  log.info('Logged in', { userTag: client.user?.tag, userId: client.user?.id });
  log.info('KEVBOT is ONLINE!', { userId: client.user?.id });
  // Fire-and-forget: the ready handler must not await REST calls, and
  // registerSlashCommands() already logs its own failures.
  void registerSlashCommands();
  
  // Also fire-and-forget, and never throws: this only posts when the previous
  // process left a fresh deploy marker (see deployment.service.ts), so a crash
  // restart stays quiet instead of announcing itself as an update.
  void announceBackUp(client);

  // Start after ready so Discord sends work; never throws, and its timer is
  // stopped in shutdown before the gateway closes.
  if (!batteryAlerts) batteryAlerts = startBatteryAlerts(client);

  // Production-only daily Wordle reminder; the handle is a no-op elsewhere
  // and is stopped in shutdown alongside the other timers.
  wordleReminders = startWordleReminder(client);
});

/**
 * Fatal-error and signal handlers.
 *
 * Login failure and an uncaught exception both leave the process in a state it
 * cannot recover from: a bad token would otherwise become an unhandled
 * rejection with the process alive but deaf, and Node cannot safely continue
 * after an uncaught exception. Both log the error and exit(1), so systemd
 * restarts the bot and its start limit stops a crash loop. unhandledRejection
 * is log-only: an unawaited rejection is a bug to fix, not a reason to drop a
 * healthy gateway, and exiting there would turn every missed catch into an
 * outage. Gateway lifecycle events are wired in logging/gateway.ts.
 */
process.on('unhandledRejection', (err) => {
  log.error('Unhandled promise rejection', { err });
});
process.on('uncaughtException', (err) => {
  log.error('Uncaught exception; exiting', { err });
  process.exit(1);
});

/**
 * Tells the user a command failed, without letting one bug take the bot down.
 *
 * An error after a reply (or defer) must be a follow-up; replying twice throws
 * and would hide the original failure.
 */
async function reportInteractionError(
  interaction: ChatInputCommandInteraction | ButtonInteraction,
  label: string,
  err: unknown
): Promise<void> {
  const context = {
    command: label,
    guildId: interaction.guildId,
    channelId: interaction.channelId,
    userId: interaction.user.id,
    interactionId: interaction.id,
  };
  log.error('Interaction failed', { ...context, err });
  const content = `Sorry, \`${label}\` hit an error: ${
    err instanceof Error ? err.message : String(err)
  }`;
  try {
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
    } else {
      await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    }
  } catch (replyErr) {
    log.error('Failed to report interaction error', { ...context, err: replyErr });
  }
}

/**
 * True for the only buttons the bot creates. Compared against the exported
 * map rather than literals so a rename cannot leave a dead button behind.
 */
function isPurgeButton(customId: string): boolean {
  return (
    customId === PURGE_BUTTON_IDS.confirm || customId === PURGE_BUTTON_IDS.cancel
  );
}

/**
 * The interaction dispatcher.
 *
 * Slash commands are looked up by name; the purge confirmation arrives as a
 * button click on the preview message. One failing interaction must not crash
 * the client, and the user gets an ephemeral error instead of silence.
 */
client.on('interactionCreate', async (interaction) => {
  if (interaction.isButton()) {
    if (!isPurgeButton(interaction.customId)) {
      log.warn('Received unknown button interaction', {
        customId: interaction.customId,
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        userId: interaction.user.id,
        interactionId: interaction.id,
      });
      return;
    }
    try {
      await handlePurgeButton(interaction);
    } catch (err) {
      await reportInteractionError(interaction, '/purge', err);
    }
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  const command = slashCommands.find((c) => c.data.name === interaction.commandName);
  if (!command) {
    // Normally impossible — Discord only sends commands we registered — but a
    // stale registration from a previous deploy can leave one behind.
    log.warn('Received unknown slash command', {
      command: `/${interaction.commandName}`,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      userId: interaction.user.id,
      interactionId: interaction.id,
    });
    return;
  }

  // Channel restrictions survived the move to slash commands: Discord lets a
  // bot hide a command by permissions, not by channel, so the guard has to
  // live here. It is a guardrail (keeps the counter jokes and the purge in
  // their channel), not the security boundary — the purge role gate is.
  if (command.requiredChannelId && interaction.channelId !== command.requiredChannelId) {
    const requiredChannelId = command.requiredChannelId;
    await interaction.reply({
      content: `\`/${command.data.name}\` only works in <#${requiredChannelId}>.`,
      flags: MessageFlags.Ephemeral,
    }).catch((err) => log.error('Failed to report wrong-channel use', {
      command: `/${command.data.name}`,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      userId: interaction.user.id,
      interactionId: interaction.id,
      requiredChannelId,
      err,
    }));
    return;
  }

  try {
    await command.execute(interaction);
  } catch (err) {
    await reportInteractionError(interaction, `/${command.data.name}`, err);
  }
});


if (TOKEN && TOKEN !== 'YOUR_TOKEN_HERE') {
  client.login(TOKEN).catch((err) => {
    // Without this catch a bad token is an unhandled rejection and the process
    // stays alive, deaf and silent. Exiting lets systemd restart it (and its
    // start limit stops a permanent token failure from looping forever).
    log.error('Discord login failed; exiting so systemd can restart the bot', { err });
    process.exit(1);
  });
} else {
  log.error('Please provide a valid DISCORD_TOKEN in your .env file; exiting', {
    envVar: 'DISCORD_TOKEN',
  });
  process.exit(1);
}

/**
 * Shut down cleanly on SIGTERM/SIGINT (systemd stop, Ctrl-C, container stop).
 *
 * Without this, `systemctl restart` kills the process mid-request: a running
 * purge would lose its in-flight kicks without writing the results file, and
 * the next run would start from a stale target list. destroy() closes the
 * gateway and lets the process exit, which systemd's TimeoutStopSec allows for.
 *
 * SIGTERM is also the deploy signal (`docker stop` sends it), so that is where
 * the "going to sleep" announcement happens. It must be posted before
 * destroy() — once the gateway is closed there is no way to send anything —
 * and it is bounded by a timeout inside announceGoingDown() so a wedged REST
 * call cannot outlast docker stop's 30 seconds and turn into a SIGKILL. SIGINT
 * is deliberately left quiet: it is a local Ctrl-C, not a deployment.
 */
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('Shutting down', { signal });
  heartbeat.stop();
  errorAlerts.stop();
  batteryAlerts?.stop();
  wordleReminders.stop();
  if (signal === 'SIGTERM') {
    await announceGoingDown(client);
  }
  try {
    await client.destroy();
    log.info('Gateway closed cleanly', { signal });
  } catch (err) {
    log.error('Error during shutdown', { signal, err });
  }
  // Release the SQLite handle so the file is cleanly closed and any journal is
  // checkpointed before the process exits.
  closeDatabase();
  // Give the logger a moment to flush the last line, then exit.
  setTimeout(() => process.exit(0), 250).unref();
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
