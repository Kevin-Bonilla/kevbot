import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatFieldEntries, sanitizeFields, type SafeFields } from './log-fields';

/**
 * Central app logger. The console/journald copy is always human-readable text;
 * the log file is always JSON Lines (one object per line), so local tools such
 * as `jq` can filter records and an Error stack stays inside one record.
 *
 * Configuration (.env), read lazily on every call:
 *   LOG_LEVEL   debug | info | warn | error (default: info; unknown -> info)
 *   LOG_FILE    path override (default: <project>/logs/kevbot.log; relative
 *               paths resolve from the working directory)
 *
 * Usage:
 *   import { log } from '../logging/logger';
 *   log.info('Purge started', { guildId, targetCount });
 *   log.error('Purge aborted', { guildId, err });   // Error values keep their stack
 *
 * Scoped loggers (the scope is trimmed and shown in every record):
 *   const log = createLogger('purge');
 *   log.warn('Kick skipped', { userId, reason });
 *
 * Values in `fields` are sanitized before serialization (see log-fields.ts):
 * Error -> { name, message, code?, stack?, cause? }, bigint -> string,
 * Date -> ISO string, circular references -> "[Circular]". A broken log file
 * or console never throws out of the logger.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Record<string, unknown>;

export interface ErrorLogRecord {
  time: Date;
  scope: string;
  message: string;
  fields: SafeFields;
}

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

export interface LogTarget {
  level: LogLevel;
  /** Absolute path of the appended JSON Lines file. */
  file: string;
}

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const CONSOLE_METHODS: Record<LogLevel, (line: string) => void> = {
  debug: (line) => console.debug(line),
  info: (line) => console.log(line),
  warn: (line) => console.warn(line),
  error: (line) => console.error(line),
};

/** Constant field on every JSON record; lets local queries filter by service. */
const SERVICE_NAME = 'kevbot';

/**
 * Module-level state shared by every scoped logger:
 * - ensuredDirs: mkdir a directory once; appendFileSync reopens the file on
 *   every write (which is also what lets logrotate rotate it).
 * - warnedAboutFile: one-shot warning if the file is unwritable, so an
 *   unmounted volume cannot flood the console.
 * - cachedHost: os.hostname() is a syscall; resolve it once.
 */
const ensuredDirs = new Set<string>();
let warnedAboutFile = false;
let cachedHost: string | null = null;

const errorListeners = new Set<(record: ErrorLogRecord) => void>();

/**
 * Subscribes to error-level log records. The listener receives sanitized
 * fields and is called after the console and file writes; listener errors are
 * swallowed so logging never throws. Returns an idempotent unsubscribe.
 */
export function subscribeToErrorLogs(
  listener: (record: ErrorLogRecord) => void
): () => void {
  errorListeners.add(listener);
  return () => {
    errorListeners.delete(listener);
  };
}

function isLogLevel(value: string): value is LogLevel {
  return value === 'debug' || value === 'info' || value === 'warn' || value === 'error';
}

function currentLevel(): LogLevel {
  const raw = (process.env.LOG_LEVEL ?? 'info').trim().toLowerCase();
  return isLogLevel(raw) ? raw : 'info';
}

function logFilePath(): string {
  const override = (process.env.LOG_FILE ?? '').trim();
  // Resolve overrides: the startup line must name the real file on disk, and
  // the container's cwd is /app, so a relative `logs/kevbot.log` is
  // /app/logs/kevbot.log, not the literal string.
  if (override) return path.resolve(override);
  // Compiled, __dirname is dist/logging -> <project>/logs/kevbot.log;
  // in the container that is /app/logs/kevbot.log (the host bind mount).
  return path.resolve(__dirname, '../../logs/kevbot.log');
}

function hostname(): string {
  if (cachedHost === null) {
    try {
      cachedHost = os.hostname() || 'unknown';
    } catch {
      cachedHost = 'unknown';
    }
  }
  return cachedHost;
}

/**
 * The effective logging configuration, for startup diagnostics: log it once so
 * the journal records the level and file the bot is using. That is the first
 * thing to check when a log line cannot be found on the host.
 */
export function logTarget(): LogTarget {
  return { level: currentLevel(), file: logFilePath() };
}

/**
 * Creates a logger whose records carry `scope` (trimmed; an empty scope is
 * omitted). Modules should create one scoped logger at module scope.
 */
export function createLogger(scope?: string): Logger {
  const normalizedScope = typeof scope === 'string' ? scope.trim() : '';
  return {
    debug: (message, fields) => write('debug', normalizedScope, message, fields),
    info: (message, fields) => write('info', normalizedScope, message, fields),
    warn: (message, fields) => write('warn', normalizedScope, message, fields),
    error: (message, fields) => write('error', normalizedScope, message, fields),
  };
}

/** Root logger for modules that do not need a scope. */
export const log: Logger = createLogger();

/**
 * Logs one entry at `level`. Never throws: a broken or unwritable log file
 * must not take the bot down, and the console copy goes out either way.
 */
function write(level: LogLevel, scope: string, message: string, fields?: LogFields): void {
  try {
    // Filter before touching the message or fields: a dropped level costs
    // nothing and must not trigger getters or serialization work.
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[currentLevel()]) return;

    // One timestamp for both copies, so the journal line and the file record
    // always agree and can be correlated.
    const at = new Date();
    const msg = messageText(message);
    const safeFields = sanitizeFields(fields);

    let text: string;
    try {
      text = textLine(at, level, scope, msg, safeFields);
    } catch {
      text = rawTextLine(at, level, scope, msg);
    }

    // Console/journald first: the file is best-effort and must never stop the
    // human-readable copy.
    emitConsole(level, text);

    let filePath = '<unresolved>';
    try {
      filePath = logFilePath();
      const dir = path.dirname(filePath);
      if (!ensuredDirs.has(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        ensuredDirs.add(dir);
      }
      fs.appendFileSync(filePath, jsonLine(at, level, scope, msg, safeFields) + '\n');
    } catch (err) {
      warnAboutFile(filePath, err);
    }

    if (level === 'error') {
      notifyErrorListeners({ time: at, scope, message: msg, fields: safeFields });
    }
  } catch {
    // Logging must never take the bot down: swallow anything unexpected.
  }
}

function notifyErrorListeners(record: ErrorLogRecord): void {
  for (const listener of [...errorListeners]) {
    try {
      listener(record);
    } catch {}
  }
}

function emitConsole(level: LogLevel, line: string): void {
  try {
    CONSOLE_METHODS[level](line);
  } catch {
    // A broken console must not stop the file copy either.
  }
}

/** Warns once per process that the file log is down; the console copy continues. */
function warnAboutFile(filePath: string, err: unknown): void {
  if (warnedAboutFile) return;
  warnedAboutFile = true;
  try {
    let reason: string;
    try {
      reason = err instanceof Error ? err.message : String(err);
    } catch {
      reason = 'unknown error';
    }
    console.error(
      `[logger] cannot write log file (${filePath}): ${reason}. ` +
      'Continuing without the file log; see stdout/journald.'
    );
  } catch {
    // Even the warning must not escape the logger.
  }
}

function messageText(message: unknown): string {
  if (typeof message === 'string') return message;
  try {
    return String(message);
  } catch {
    return '[unprintable message]';
  }
}

/** `[2026-11-04T19:58:13.123Z] [INFO ] [scope] message key=value` */
function textLine(at: Date, level: LogLevel, scope: string, message: string, fields: SafeFields): string {
  const prefix = `[${at.toISOString()}] [${level.toUpperCase().padEnd(5)}]`;
  const parts = [prefix];
  if (scope) parts.push(`[${scope}]`);
  if (message) parts.push(message);
  parts.push(...formatFieldEntries(fields));
  return parts.join(' ');
}

/** Minimal text line used only if field formatting somehow fails. */
function rawTextLine(at: Date, level: LogLevel, scope: string, message: string): string {
  let time: string;
  try {
    time = at.toISOString();
  } catch {
    time = 'invalid-time';
  }
  const prefix = `[${time}] [${level.toUpperCase().padEnd(5)}]`;
  return [prefix, scope ? `[${scope}]` : '', message].filter(Boolean).join(' ');
}

/**
 * One JSON object per line, no inner newlines (stack traces are escaped), so
 * each entry stays one record for local tools such as jq or grep:
 *   {"time":"2026-11-04T19:58:13.123Z","level":"error","service":"kevbot",
 *    "host":"...","pid":42,"scope":"purge","msg":"Purge failed",
 *    "fields":{"guildId":"1","err":{"name":"Error","message":"...",
 *    "stack":"..."}}}
 */
function jsonLine(at: Date, level: LogLevel, scope: string, message: string, fields: SafeFields): string {
  const record: Record<string, unknown> = {
    time: at.toISOString(),
    level,
    service: SERVICE_NAME,
    host: hostname(),
    pid: process.pid,
  };
  if (scope) record.scope = scope;
  record.msg = message;
  if (Object.keys(fields).length > 0) record.fields = fields;

  try {
    return JSON.stringify(record);
  } catch {
    // The sanitizer makes the fields JSON-safe; this guard only protects the
    // caller from an unexpected failure by dropping the fields.
    const { fields: _dropped, ...envelope } = record;
    return JSON.stringify(envelope);
  }
}
