const MAX_JSON_DEPTH = 64;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const WS_RE = /[ \t\r\n]*/y;
const JSON_STRING_RE = /"(?:[^"\\]|\\.)*"/y;
const JSON_PRIMITIVE_RE =
  /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/** Advances past JSON whitespace starting at `index`. */
function _skipWs(text: string, index: number): number {
  WS_RE.lastIndex = index;
  WS_RE.exec(text);
  return WS_RE.lastIndex;
}

/** Parses one JSON string token at `index`, validating escapes. */
function _scanJsonString(
  text: string,
  index: number,
): { value: string; nextIndex: number } {
  JSON_STRING_RE.lastIndex = index;
  const match = JSON_STRING_RE.exec(text);
  if (match === null) {
    throw new Error("Malformed JSON string in request body.");
  }
  const parsed: unknown = JSON.parse(match[0]);
  if (typeof parsed !== "string") {
    throw new Error("Malformed JSON string in request body.");
  }
  return { value: parsed, nextIndex: JSON_STRING_RE.lastIndex };
}

/** Iteratively scans a JSON array and rejects syntax errors or nesting. */
function _scanJsonArray(text: string, index: number, depth: number): number {
  let pos = _skipWs(text, index + 1);
  if (text[pos] === "]") {
    return pos + 1;
  }
  while (true) {
    pos = _skipWs(text, _scanJsonValue(text, pos, depth + 1));
    if (text[pos] === ",") {
      pos = _skipWs(text, pos + 1);
      continue;
    }
    if (text[pos] === "]") {
      return pos + 1;
    }
    throw new Error("Malformed JSON array in request body.");
  }
}

/** Iteratively scans a JSON object and rejects any duplicate key. */
function _scanJsonObject(text: string, index: number, depth: number): number {
  const seenKeys = new Set<string>();
  let pos = _skipWs(text, index + 1);
  if (text[pos] === "}") {
    return pos + 1;
  }
  while (true) {
    if (text[pos] !== '"') {
      throw new Error("Expected JSON object key.");
    }
    const { value: key, nextIndex } = _scanJsonString(text, pos);
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate JSON key rejected: ${key}`);
    }
    seenKeys.add(key);
    const colonPos = _skipWs(text, nextIndex);
    if (text[colonPos] !== ":") {
      throw new Error("Expected ':' after JSON object key.");
    }
    pos = _skipWs(
      text,
      _scanJsonValue(text, _skipWs(text, colonPos + 1), depth + 1),
    );
    if (text[pos] === ",") {
      pos = _skipWs(text, pos + 1);
      continue;
    }
    if (text[pos] === "}") {
      return pos + 1;
    }
    throw new Error("Malformed JSON object in request body.");
  }
}

/** Dispatches a single JSON value scan with depth limit enforcement. */
function _scanJsonValue(text: string, index: number, depth: number): number {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error("JSON nesting depth exceeds limit.");
  }
  const pos = _skipWs(text, index);
  const ch = text[pos];
  if (ch === "{") {
    return _scanJsonObject(text, pos, depth);
  }
  if (ch === "[") {
    return _scanJsonArray(text, pos, depth);
  }
  if (ch === '"') {
    return _scanJsonString(text, pos).nextIndex;
  }
  JSON_PRIMITIVE_RE.lastIndex = pos;
  const primitive = JSON_PRIMITIVE_RE.exec(text);
  if (primitive === null) {
    throw new Error("Malformed JSON value in request body.");
  }
  return JSON_PRIMITIVE_RE.lastIndex;
}

/**
 * Validates UTF-8 JSON bytes and rejects duplicate keys at every nesting level
 * before returning the parsed value.
 *
 * @param raw Raw UTF-8 JSON bytes.
 * @returns Parsed JSON object.
 */
export function parseStrictUniqueJson(raw: Uint8Array): unknown {
  const text = UTF8_DECODER.decode(raw);
  const end = _skipWs(text, _scanJsonValue(text, 0, 0));
  if (end !== text.length) {
    throw new Error("Unexpected trailing bytes after JSON payload.");
  }
  return JSON.parse(text);
}
