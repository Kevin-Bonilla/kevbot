/**
 * Constants for the opt-in daily Wordle reminder.
 *
 * The guild, channel, and bot IDs are stable Discord snowflakes, not secrets,
 * so they live in code for the same reasons as ADMIN_CHANNELS in
 * admin-channels.ts:
 *   - the repo is the deployment artifact and the IDs are not sensitive;
 *   - a blank or misspelled env value would silently break the scan or mention
 *     and nobody would notice until a reminder failed to appear;
 *   - the IDs are stable. Re-creating the channel or pointing at another bot
 *     is a deliberate, reviewable edit.
 *
 * The guild is the community server (`173590290978832384`). Its `#general`
 * channel shares that snowflake (`173590290978832384`), and the official
 * Discord Wordle Activity bot that posts the "was playing" notices is
 * `1211781489931452447`.
 *
 * The schedule defaults live here too so the parser, the scheduler, and the
 * docs read one source.
 */
export const WORDLE_GUILD_ID = '173590290978832384';
export const WORDLE_CHANNEL_ID = '173590290978832384';
export const WORDLE_BOT_ID = '1211781489931452447';
export const DEFAULT_WORDLE_REMINDER_TIMES = ['20:00', '22:00'];
export const DEFAULT_WORDLE_TIMEZONE = 'America/Chicago';
