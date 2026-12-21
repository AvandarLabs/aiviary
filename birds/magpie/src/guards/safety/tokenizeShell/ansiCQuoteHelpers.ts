import type { NestedScanStep, WordAccum } from "./tokenizeShell.types.ts";

const _UTF8_DECODER = new TextDecoder("utf-8");

const _ANSI_C_SIMPLE_ESCAPES = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
} as const satisfies Record<string, string>;

type AnsiCEscapeResult =
  | { ok: true; nextIndex: number; text?: string; byte?: number }
  | { ok: false; reason: string };

/** Looks up a single-character ANSI-C escape sequence if present. */
function _findSimpleAnsiCEscape(escapeChar: string): string | undefined {
  return Object.entries(_ANSI_C_SIMPLE_ESCAPES).find(([key]) => {
    return key === escapeChar;
  })?.[1];
}

/**
 * Skips a `$'...'` segment inside an outer parameter expansion.
 *
 * Called by `expansionScanHelpers` when scanning nested shell substitutions.
 */
export function skipAnsiCQuotedEnd(
  options: Readonly<{ input: string; startIndex: number }>,
): number {
  const { input, startIndex } = options;
  let index = startIndex + 2;
  while (index < input.length) {
    const character = input[index];
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "'") {
      return index + 1;
    }
    index += 1;
  }
  return -1;
}

/** Decodes `\cX` control escape inside ANSI-C `$'...'` quotes. */
function _decodeAnsiCControl(
  options: Readonly<{ input: string; index: number }>,
): AnsiCEscapeResult {
  const { input, index } = options;
  const ctrlChar = input[index + 2];
  if (ctrlChar === undefined) {
    return { ok: false, reason: "Unclosed ANSI-C control escape." };
  }
  const isDoubleBackslash = ctrlChar === "\\" && input[index + 3] === "\\";
  const code = isDoubleBackslash
    ? 0x1c
    : (ctrlChar.toUpperCase().charCodeAt(0) & 0x7f) ^ 0x40;
  if (code === 0) {
    return { ok: false, reason: "ANSI-C quote contains a NUL byte." };
  }
  return {
    ok: true,
    text: String.fromCharCode(code),
    nextIndex: index + (isDoubleBackslash ? 4 : 3),
  };
}

/** Decodes `\uHHHH` or `\UHHHHHHHH` Unicode escape inside ANSI-C `$'...'`. */
function _decodeAnsiCUnicode(
  options: Readonly<{ input: string; index: number; maxDigits: number }>,
): AnsiCEscapeResult {
  const { input, index, maxDigits } = options;
  const escapeChar = input[index + 1] ?? "u";
  const hexRegex = maxDigits === 4 ? /^[0-9a-fA-F]{1,4}/ : /^[0-9a-fA-F]{1,8}/;
  const match = hexRegex.exec(input.slice(index + 2));
  if (match === null) {
    return { ok: true, text: `\\${escapeChar}`, nextIndex: index + 2 };
  }
  const codePoint = Number.parseInt(match[0], 16);
  if (codePoint === 0) {
    return { ok: false, reason: "ANSI-C quote contains a NUL byte." };
  }
  if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
    return { ok: false, reason: "Invalid Unicode escape in ANSI-C quote." };
  }
  return {
    ok: true,
    text: String.fromCodePoint(codePoint),
    nextIndex: index + 2 + match[0].length,
  };
}

/** Decodes one backslash escape sequence inside bash ANSI-C `$'...'` quotes. */
function _decodeAnsiCEscape(
  options: Readonly<{ input: string; index: number }>,
): AnsiCEscapeResult {
  const { input, index } = options;
  const escapeChar = input[index + 1];
  if (escapeChar === undefined) {
    return { ok: false, reason: "Unclosed ANSI-C quote in shell command." };
  }
  const simple = _findSimpleAnsiCEscape(escapeChar);
  if (simple !== undefined) {
    return { ok: true, text: simple, nextIndex: index + 2 };
  }
  if (escapeChar === "x") {
    const match = /^[0-9a-fA-F]{1,2}/.exec(input.slice(index + 2));
    if (match === null) {
      return { ok: true, text: "\\x", nextIndex: index + 2 };
    }
    const byte = Number.parseInt(match[0], 16);
    return byte === 0
      ? { ok: false, reason: "ANSI-C quote contains a NUL byte." }
      : { ok: true, byte, nextIndex: index + 2 + match[0].length };
  }
  if (/^[0-7]$/.test(escapeChar)) {
    const match = /^[0-7]{1,3}/.exec(input.slice(index + 1));
    const digits = match?.[0] ?? escapeChar;
    const byte = Number.parseInt(digits, 8) & 0xff;
    return byte === 0
      ? { ok: false, reason: "ANSI-C quote contains a NUL byte." }
      : { ok: true, byte, nextIndex: index + 1 + digits.length };
  }
  if (escapeChar === "u" || escapeChar === "U") {
    return _decodeAnsiCUnicode({
      input,
      index,
      maxDigits: escapeChar === "u" ? 4 : 8,
    });
  }
  if (escapeChar === "c") {
    return _decodeAnsiCControl({ input, index });
  }
  return { ok: true, text: `\\${escapeChar}`, nextIndex: index + 2 };
}

/** Flushes buffered ANSI-C hex/octal bytes as UTF-8 text. */
function _flushAnsiCBytes(pendingBytes: number[]): string {
  if (pendingBytes.length === 0) {
    return "";
  }
  const text = _UTF8_DECODER.decode(Uint8Array.from(pendingBytes));
  pendingBytes.length = 0;
  return text;
}

/**
 * Scans an ANSI-C quoted literal `$'...'` segment into `accum`.
 *
 * Called by `wordScanHelpers` when tokenizing `$'...'` words.
 */
export function scanAnsiCQuoted(
  options: Readonly<{ input: string; startIndex: number; accum: WordAccum }>,
): NestedScanStep {
  const { input, startIndex, accum } = options;
  accum.hasQuote = true;
  if (!accum.seenEquals) {
    accum.hasQuotedBeforeEquals = true;
  }
  let index = startIndex + 2;
  let inner = "";
  const pendingBytes: number[] = [];
  while (index < input.length) {
    const character = input[index];
    if (character === "'") {
      inner = `${inner}${_flushAnsiCBytes(pendingBytes)}`;
      accum.raw = `${accum.raw}${input.slice(startIndex, index + 1)}`;
      accum.value = `${accum.value}${inner}`;
      return { ok: true, nextIndex: index + 1 };
    }
    if (character === "\\") {
      const decoded = _decodeAnsiCEscape({ input, index });
      if (!decoded.ok) {
        return decoded;
      }
      if (decoded.byte !== undefined) {
        pendingBytes.push(decoded.byte);
      } else {
        inner = `${inner}${_flushAnsiCBytes(pendingBytes)}${decoded.text ?? ""}`;
      }
      index = decoded.nextIndex;
      continue;
    }
    inner = `${inner}${_flushAnsiCBytes(pendingBytes)}${character}`;
    index += 1;
  }
  return { ok: false, reason: "Unclosed ANSI-C quote in shell command." };
}
