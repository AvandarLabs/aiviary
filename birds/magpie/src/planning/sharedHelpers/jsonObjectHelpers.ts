const _DEFAULT_MAX_JSON_OBJECT_BYTES = 65_536;
const _UNPAIRED_SURROGATE_PATTERN =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const _JSON_TOKEN_PATTERN = /"(?:\\.|[^"\\])*"|[{}[\]:,]|[^\s{}[\]:,"]+/g;

const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

type JsonContainerState =
  | { kind: "object"; expectKey: boolean; keys: Set<string> }
  | { kind: "array" };

/** Returns `true` when `value` is a non-null, non-array plain object. */
export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns `true` when `text` contains no unpaired UTF-16 surrogates. */
export function isWellFormedUtf16(text: string): boolean {
  return !_UNPAIRED_SURROGATE_PATTERN.test(text);
}

/** Decodes one JSON string token and validates it as well-formed Unicode. */
function _decodeJsonKeyToken(rawToken: string): string {
  const decoded: unknown = JSON.parse(rawToken);
  if (typeof decoded !== "string" || !isWellFormedUtf16(decoded)) {
    throw new Error("JSON object key must be well-formed Unicode.");
  }
  return decoded;
}

/** Validates one decoded object key against duplicates and forbidden names. */
function _recordObjectKey(
  options: Readonly<{
    current: Extract<JsonContainerState, { kind: "object" }>;
    rawToken: string;
    rejectForbiddenKeys: boolean;
  }>,
): void {
  const decodedKey = _decodeJsonKeyToken(options.rawToken);
  if (options.rejectForbiddenKeys && decodedKey === "__proto__") {
    throw new Error("JSON object contains a forbidden key.");
  }
  if (options.current.keys.has(decodedKey)) {
    throw new Error("Duplicate JSON object key is not permitted.");
  }
  options.current.keys.add(decodedKey);
  options.current.expectKey = false;
}

/**
 * Walks validated JSON text and rejects duplicate decoded object keys, plus
 * forbidden `__proto__` keys when `rejectForbiddenKeys` is `true`.
 */
export function assertSafeJsonObjectKeys(
  options: Readonly<{ text: string; rejectForbiddenKeys?: boolean }>,
): void {
  const rejectForbiddenKeys = options.rejectForbiddenKeys ?? false;
  const stack: JsonContainerState[] = [];
  Array.from(options.text.matchAll(_JSON_TOKEN_PATTERN)).forEach((match) => {
    const token = match[0];
    if (token === "{") {
      stack.push({ kind: "object", expectKey: true, keys: new Set() });
      return;
    }
    if (token === "[") {
      stack.push({ kind: "array" });
      return;
    }
    if (token === "}" || token === "]") {
      stack.pop();
      return;
    }
    const current = stack[stack.length - 1];
    if (current === undefined || current.kind !== "object") {
      return;
    }
    if (token === ",") {
      current.expectKey = true;
      return;
    }
    if (token === ":") {
      current.expectKey = false;
      return;
    }
    if (current.expectKey && token.startsWith('"')) {
      _recordObjectKey({ current, rawToken: token, rejectForbiddenKeys });
    }
  });
}

/**
 * Parses one bounded, well-formed UTF-8 JSON object without duplicate keys.
 *
 * Defaults to a 64 KiB boundary cap unless `maxBytes` is supplied by the
 * caller.
 */
export function parseStrictJsonObject(
  options: Readonly<{
    text: string;
    label: string;
    maxBytes?: number;
    rejectForbiddenKeys?: boolean;
  }>,
): Record<string, unknown> {
  const { text, label, rejectForbiddenKeys = false } = options;
  const maxBytes = options.maxBytes ?? _DEFAULT_MAX_JSON_OBJECT_BYTES;
  if (
    typeof text !== "string" ||
    Buffer.byteLength(text, "utf8") > maxBytes ||
    !isWellFormedUtf16(text)
  ) {
    const limitLabel =
      maxBytes === _DEFAULT_MAX_JSON_OBJECT_BYTES
        ? "64 KiB"
        : `${maxBytes} bytes`;
    throw new Error(
      `Invalid ${label}: must be well-formed UTF-8 within ${limitLabel}.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(`Invalid ${label}: must be a single JSON object.`, {
      cause: error,
    });
  }
  if (!isPlainRecord(parsed)) {
    throw new Error(`Invalid ${label}: top-level value must be a JSON object.`);
  }
  assertSafeJsonObjectKeys({ text, rejectForbiddenKeys });
  return parsed;
}

/**
 * Decodes strict UTF-8 JSON bytes into a plain object without duplicate or
 * forbidden keys, enforcing an optional `maxBytes` cap.
 */
export function decodeStrictJsonObject(
  options: Readonly<{
    rawBytes: Readonly<Uint8Array>;
    label: string;
    maxBytes?: number;
    rejectForbiddenKeys?: boolean;
  }>,
): Record<string, unknown> {
  const { rawBytes, label, maxBytes, rejectForbiddenKeys = true } = options;
  if (maxBytes !== undefined && rawBytes.byteLength > maxBytes) {
    throw new Error(
      `Invalid ${label}: exceeds ${maxBytes} byte JSON size limit.`,
    );
  }
  let text: string;
  try {
    text = _STRICT_UTF8_DECODER.decode(rawBytes);
  } catch (error: unknown) {
    throw new Error(`Invalid ${label}: malformed UTF-8 bytes.`, {
      cause: error,
    });
  }
  if (!isWellFormedUtf16(text)) {
    throw new Error(`Invalid ${label}: unpaired UTF-16 surrogate.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(`Invalid ${label}: malformed JSON.`, { cause: error });
  }
  if (!isPlainRecord(parsed)) {
    throw new Error(`Invalid ${label}: expected a JSON object.`);
  }
  assertSafeJsonObjectKeys({ text, rejectForbiddenKeys });
  return parsed;
}
