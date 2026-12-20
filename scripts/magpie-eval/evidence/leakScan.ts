import { homedir } from "node:os";
import type { z } from "zod";
import { isRecord } from "../shared/fsNoFollow.ts";

const ISOLATED_CONFIG_TOKEN_RE = /\.?pi-isolated-[0-9a-f]{32}/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\b(?:bearer|basic)\s+[a-z0-9._~+/=-]{4,}/i,
  /authorization\s*:/i,
  /set-cookie\s*:/i,
  /x-api-key\s*:/i,
  /-----begin\s/i,
  /\bsk-[a-z0-9_-]{4,}/i,
  /(?:^|[^a-z0-9])gh[pousr]_[a-z0-9_]{4,}/i,
  /github_pat_[a-z0-9_]{4,}/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /eyJ[A-Za-z0-9_-]{10,}\./,
  ISOLATED_CONFIG_TOKEN_RE,
  /secret|password|passwd|private_key|api_key|apikey|access_token|refresh_token|client_secret|sentinel/i,
];

const HOST_PATH_VALUE_PATTERNS: readonly RegExp[] = [
  /\/Users\//i,
  /(?<!\/run\/m2)\/home\//i,
  /\/private\/(?:tmp|var|etc)\//i,
  /\/var\/folders\//i,
  /\/root\//i,
  /(?:^|[^a-z0-9_-])\/tmp\//i,
  /(?:^|[^a-z0-9_-])\/etc\//i,
  /file:\/\//i,
  /(?:^|[^A-Za-z0-9])[A-Za-z]:\\/,
  /\\\\[A-Za-z0-9_.-]+\\/,
  ISOLATED_CONFIG_TOKEN_RE,
];

/** Options for scanning a value and serialized bytes for disallowed leaks. */
export type LeakScanOptions = {
  label: string;
  forbiddenPaths?: readonly string[];
  sentinels?: readonly string[];
};

/**
 * Formats a safe Zod validation error without echoing received values or
 * unknown key names.
 *
 * @param label Fixed label naming the validated document.
 * @param error Zod validation error to sanitize.
 * @returns Sanitized error string containing only safe path and code.
 */
export function formatSafeZodError(label: string, error: z.ZodError): string {
  const first = error.issues[0];
  if (first === undefined) {
    return `Evidence validation failed for ${label} (invalid_schema).`;
  }
  const safePath =
    first.path.length === 0
      ? "root"
      : first.path
          .map((segment) => {
            return typeof segment === "number"
              ? `[${segment}]`
              : /^[A-Za-z0-9_.-]{1,40}$/.test(String(segment))
                ? String(segment)
                : "<field>";
          })
          .join(".");
  const safeCode =
    first.code === "unrecognized_keys" ? "unknown_key" : String(first.code);
  return `Evidence validation failed for ${label} at ${safePath} (${safeCode}).`;
}

/**
 * Validates `value` against `schema`, throwing only sanitized diagnostics.
 *
 * @param schema Strict Zod schema.
 * @param value Unknown value to validate.
 * @param label Fixed safe label for diagnostics.
 * @returns Validated value of type `T`.
 */
export function parseStrictSafe<T>(
  schema: z.ZodType<T>,
  value: unknown,
  label: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(formatSafeZodError(label, parsed.error));
  }
  return parsed.data;
}

/**
 * Parses UTF-8 JSON and validates it against `schema` without leaking raw
 * syntax excerpts, received values, or unknown key names.
 *
 * @param rawText Raw UTF-8 JSON text.
 * @param schema Strict Zod schema.
 * @param label Fixed safe label for diagnostics.
 * @returns Validated value of type `T`.
 */
export function parseJsonStrictSafe<T>(
  rawText: string,
  schema: z.ZodType<T>,
  label: string,
): T {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new Error(`Invalid JSON in ${label}.`);
  }
  return parseStrictSafe(schema, parsedJson, label);
}

/** Returns true when `text` contains any forbidden ASCII control character. */
function _hasControlChar(text: string): boolean {
  return [...text].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f;
  });
}

/** Collects host path strings that must never appear in serialized evidence. */
function _collectForbiddenLiterals(
  forbiddenPaths: readonly string[],
  sentinels: readonly string[],
): string[] {
  const home = homedir();
  const base: string[] = [];
  if (home.length > 1 && home !== "/nonexistent" && home !== "/root") {
    base.push(home);
  }
  forbiddenPaths.forEach((item) => {
    if (item.length > 1) {
      base.push(item);
    }
  });
  sentinels.forEach((item) => {
    if (item.length > 0) {
      base.push(item);
    }
  });
  return base;
}

/** Checks a single key or string value for patterns without leaking text. */
function _assertSafeString(
  text: string,
  role: "key" | "value",
  literals: readonly string[],
  label: string,
): void {
  if (_hasControlChar(text)) {
    throw new Error(
      `Evidence ${label} rejected: control character in ${role}.`,
    );
  }
  const hasSecret = SECRET_VALUE_PATTERNS.some((pattern) => {
    return pattern.test(text);
  });
  if (hasSecret) {
    throw new Error(`Evidence ${label} rejected: disallowed ${role} pattern.`);
  }
  if (
    HOST_PATH_VALUE_PATTERNS.some((pattern) => {
      return pattern.test(text);
    })
  ) {
    throw new Error(
      `Evidence ${label} rejected: host path pattern in ${role}.`,
    );
  }
  if (
    literals.some((literal) => {
      return text.includes(literal);
    })
  ) {
    throw new Error(
      `Evidence ${label} rejected: forbidden literal in ${role}.`,
    );
  }
}

/** Recursively scans a parsed JSON value for unsafe keys or string values. */
function _scanValueRecursive(
  value: unknown,
  literals: readonly string[],
  label: string,
  depth: number,
): void {
  if (depth > 32) {
    throw new Error(`Evidence ${label} rejected: nesting depth exceeded.`);
  }
  if (typeof value === "string") {
    _assertSafeString(value, "value", literals, label);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item) => {
      _scanValueRecursive(item, literals, label, depth + 1);
    });
    return;
  }
  if (isRecord(value)) {
    Object.entries(value).forEach(([key, entry]) => {
      _assertSafeString(key, "key", literals, label);
      _scanValueRecursive(entry, literals, label, depth + 1);
    });
  }
}

/**
 * Recursively scans a parsed record and its UTF-8 serialized JSON bytes for
 * leaked host paths, headers, credentials, control characters, and sentinels.
 * Never echoes offending bytes in thrown errors.
 *
 * @param value Parsed record to inspect.
 * @param serialized Serialized UTF-8 JSON bytes or string.
 * @param options Label, forbidden host paths, and extra sentinel strings.
 */
export function assertNoLeakedBytes(
  value: unknown,
  serialized: Uint8Array | string,
  options: Readonly<LeakScanOptions>,
): void {
  const literals = _collectForbiddenLiterals(
    options.forbiddenPaths ?? [],
    options.sentinels ?? [],
  );
  _scanValueRecursive(value, literals, options.label, 0);
  const bytes =
    typeof serialized === "string"
      ? Buffer.from(serialized, "utf8")
      : serialized;
  if (bytes.includes(0)) {
    throw new Error(`Evidence ${options.label} rejected: NUL byte detected.`);
  }
  const text = Buffer.from(bytes).toString("utf8");
  if (ISOLATED_CONFIG_TOKEN_RE.test(text)) {
    throw new Error(
      `Evidence ${options.label} rejected: isolated config token detected.`,
    );
  }
  const hasLiteral = literals.some((literal) => {
    return text.includes(literal);
  });
  if (hasLiteral) {
    throw new Error(
      `Evidence ${options.label} rejected: forbidden byte sequence.`,
    );
  }
}
