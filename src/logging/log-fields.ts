/**
 * Field sanitization and console rendering for the logger.
 *
 * Pure helpers: no I/O, no env. `sanitizeFields` turns arbitrary caller values
 * into JSON-safe data (Errors keep stack/code/cause, bigint -> string, Date ->
 * ISO string, cycles -> "[Circular]"), and `formatFieldEntries` renders that
 * same tree as readable `key=value` text for the console/journald copy.
 */

export type SafeValue = null | string | number | boolean | SafeValue[] | { [key: string]: SafeValue };
export type SafeFields = Record<string, SafeValue>;

const CIRCULAR = '[Circular]';
const TOO_DEEP = '[MaxDepth]';
const UNREADABLE = '[Unreadable]';
const MAX_DEPTH = 10;

/** Returned by tryRead when a getter throws, so callers can tell throw from undefined. */
const UNREADABLE_VALUE = Symbol('unreadable');

/** Normalizes whatever was passed as `fields` into a JSON-safe record. */
export function sanitizeFields(fields: unknown): SafeFields {
  if (fields === undefined || fields === null) return {};
  const seen = new WeakSet<object>();
  try {
    if (
      typeof fields === 'object' &&
      !Array.isArray(fields) &&
      !(fields instanceof Error) &&
      !(fields instanceof Date)
    ) {
      const safe = sanitizeObject(fields, seen, 0);
      if (typeof safe === 'object' && safe !== null && !Array.isArray(safe)) return safe;
      return {};
    }
    const wrapped = sanitizeValue(fields, seen, 0);
    return wrapped === undefined ? {} : { value: wrapped };
  } catch {
    return {};
  }
}

/** Renders sanitized fields as `key=value` segments for the console text line. */
export function formatFieldEntries(fields: SafeFields): string[] {
  return Object.entries(fields).map(([key, value]) => `${key}=${formatTextValue(value)}`);
}

function sanitizeValue(value: unknown, seen: WeakSet<object>, depth: number): SafeValue | undefined {
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'bigint':
      return value.toString();
    case 'symbol':
      return value.toString();
    case 'function': {
      const name = tryRead(value, 'name');
      return typeof name === 'string' && name ? `[Function: ${name}]` : '[Function]';
    }
    case 'object':
      return sanitizeObjectValue(value, seen, depth);
    default:
      return undefined; // undefined is omitted from objects, null in arrays.
  }
}

function sanitizeObjectValue(value: object | null, seen: WeakSet<object>, depth: number): SafeValue {
  if (value === null) return null;
  if (seen.has(value)) return CIRCULAR;
  if (depth >= MAX_DEPTH) return TOO_DEEP;
  try {
    if (value instanceof Error) return sanitizeError(value, seen, depth);
    if (value instanceof Date) return sanitizeDate(value);
    if (Array.isArray(value)) return sanitizeArray(value, seen, depth);
    return sanitizeObject(value, seen, depth);
  } catch {
    return UNREADABLE;
  }
}

function sanitizeObject(value: object, seen: WeakSet<object>, depth: number): SafeValue {
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return UNREADABLE;
  }
  seen.add(value);
  try {
    // Null prototype: a caller field literally named "__proto__" stays a plain
    // data key instead of changing the output object's prototype.
    const out: Record<string, SafeValue> = Object.create(null);
    for (const key of keys) {
      const raw = tryRead(value, key);
      if (raw === UNREADABLE_VALUE) {
        out[key] = UNREADABLE;
        continue;
      }
      const safe = sanitizeValue(raw, seen, depth + 1);
      if (safe !== undefined) out[key] = safe;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeArray(values: unknown[], seen: WeakSet<object>, depth: number): SafeValue[] {
  seen.add(values);
  try {
    let length: number;
    try {
      length = values.length;
    } catch {
      return [UNREADABLE];
    }
    const out: SafeValue[] = [];
    for (let i = 0; i < length; i++) {
      const raw = tryRead(values, i);
      if (raw === UNREADABLE_VALUE) {
        out.push(UNREADABLE);
        continue;
      }
      const safe = sanitizeValue(raw, seen, depth + 1);
      out.push(safe === undefined ? null : safe);
    }
    return out;
  } finally {
    seen.delete(values);
  }
}

/**
 * Error -> `{ name, message, code?, stack?, cause? }`. The cause is sanitized
 * recursively, so cause chains survive; a cycle becomes "[Circular]".
 */
function sanitizeError(error: Error, seen: WeakSet<object>, depth: number): Record<string, SafeValue> {
  seen.add(error);
  try {
    const out: Record<string, SafeValue> = {
      name: readString(error, 'name') ?? 'Error',
      message: readString(error, 'message') ?? '',
    };

    const code = tryRead(error, 'code');
    if (code !== undefined && code !== UNREADABLE_VALUE) {
      const safeCode = sanitizeValue(code, seen, depth + 1);
      if (safeCode !== undefined) out.code = safeCode;
    }

    const stack = readString(error, 'stack');
    if (stack !== undefined) out.stack = stack;

    const cause = tryRead(error, 'cause');
    if (cause !== undefined && cause !== UNREADABLE_VALUE) {
      const safeCause = sanitizeValue(cause, seen, depth + 1);
      if (safeCause !== undefined) out.cause = safeCause;
    }

    return out;
  } finally {
    seen.delete(error);
  }
}

function sanitizeDate(date: Date): string {
  try {
    const time = date.getTime();
    return Number.isNaN(time) ? 'Invalid Date' : date.toISOString();
  } catch {
    return UNREADABLE;
  }
}

function readString(target: object, key: string): string | undefined {
  const value = tryRead(target, key);
  return typeof value === 'string' ? value : undefined;
}

function tryRead(target: object, key: string | number): unknown {
  try {
    return Reflect.get(target, key);
  } catch {
    return UNREADABLE_VALUE;
  }
}

// --- Console text rendering ------------------------------------------------

const NEEDS_QUOTING = /[\s"=\\\u0000-\u001f\u007f]/;

function quoteTextString(value: string): string {
  // JSON-quote only values that would be ambiguous in key=value text.
  return value !== '' && !NEEDS_QUOTING.test(value) ? value : JSON.stringify(value);
}

function formatTextValue(value: SafeValue): string {
  if (typeof value === 'string') return quoteTextString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  if (typeof value === 'object' && !Array.isArray(value) && isErrorShape(value)) {
    return formatErrorText(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return UNREADABLE;
  }
}

/** True for the plain object `sanitizeError` produces when an Error had a stack. */
function isErrorShape(value: SafeValue): value is Record<string, SafeValue> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof value.name === 'string' &&
    typeof value.message === 'string' &&
    typeof value.stack === 'string'
  );
}

/**
 * Renders a sanitized Error for the console copy: stack first (it includes the
 * message on Node), then the errno-style code and any cause chain.
 */
function formatErrorText(error: Record<string, SafeValue>): string {
  const name = typeof error.name === 'string' ? error.name : 'Error';
  const message = typeof error.message === 'string' ? error.message : '';
  const stack = typeof error.stack === 'string' ? error.stack : '';
  let text = stack || `${name}: ${message}`;
  if (message && !text.includes(message)) text = `${name}: ${message}\n${text}`;
  if (error.code !== undefined) text += `\ncode=${formatTextValue(error.code)}`;
  if (error.cause !== undefined) text += `\nCaused by: ${formatTextValue(error.cause)}`;
  return text;
}
