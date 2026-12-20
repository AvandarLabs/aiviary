import { MAX_GRADING_STREAM_BYTES } from "../innerGradeTypes.ts";
import type { BoundedStreamBuffer } from "../innerGradeTypes.ts";

/** Returns the expected UTF-8 byte length for a valid leading byte, or 1. */
function _expectedUtf8SequenceLength(leadByte: number): number {
  if (leadByte >= 0xc2 && leadByte <= 0xdf) {
    return 2;
  }
  if (leadByte >= 0xe0 && leadByte <= 0xef) {
    return 3;
  }
  if (leadByte >= 0xf0 && leadByte <= 0xf4) {
    return 4;
  }
  return 1;
}

/** Checks whether `slice` (1-3 bytes) is a valid incomplete UTF-8 prefix. */
function _isValidIncompleteUtf8Prefix(slice: Uint8Array): boolean {
  const sliceByteLength = slice.byteLength;
  if (sliceByteLength === 0 || sliceByteLength > 3) {
    return false;
  }
  const firstByte = slice[0]!;
  if (_expectedUtf8SequenceLength(firstByte) <= sliceByteLength) {
    return false;
  }
  if (sliceByteLength === 1) {
    return true;
  }
  const secondByte = slice[1]!;
  const validSecond =
    firstByte === 0xe0
      ? secondByte >= 0xa0 && secondByte <= 0xbf
      : firstByte === 0xed
        ? secondByte >= 0x80 && secondByte <= 0x9f
        : firstByte === 0xf0
          ? secondByte >= 0x90 && secondByte <= 0xbf
          : firstByte === 0xf4
            ? secondByte >= 0x80 && secondByte <= 0x8f
            : secondByte >= 0x80 && secondByte <= 0xbf;
  if (!validSecond) {
    return false;
  }
  if (sliceByteLength === 2) {
    return true;
  }
  const thirdByte = slice[2]!;
  return thirdByte >= 0x80 && thirdByte <= 0xbf;
}

/** Splits any trailing incomplete UTF-8 sequence (0-3 bytes) off `bytes`. */
function _splitTrailingIncompleteUtf8(bytes: Uint8Array): {
  complete: Uint8Array;
  trailing: Uint8Array;
} {
  const maxSuffix = Math.min(3, bytes.byteLength);
  for (
    let suffixByteLength = 1;
    suffixByteLength <= maxSuffix;
    suffixByteLength += 1
  ) {
    const start = bytes.byteLength - suffixByteLength;
    const suffix = bytes.subarray(start);
    if (_isValidIncompleteUtf8Prefix(suffix)) {
      return { complete: bytes.subarray(0, start), trailing: suffix };
    }
  }
  return { complete: bytes, trailing: new Uint8Array(0) };
}

/** Trims `text` on Unicode code-point boundaries so UTF-8 bytes <= `limit`. */
function _trimTextToUtf8ByteLimit(text: string, limit: number): string {
  if (Buffer.byteLength(text, "utf8") <= limit) {
    return text;
  }
  let result = "";
  let usedBytes = 0;
  for (const codePoint of text) {
    const charBytes = Buffer.byteLength(codePoint, "utf8");
    if (usedBytes + charBytes > limit) {
      break;
    }
    result += codePoint;
    usedBytes += charBytes;
  }
  return result;
}

/**
 * Appends `chunk` into `target` on clean UTF-8 character boundaries so the
 * decoded UTF-8 byte length never exceeds `maxBytes`, recording truncation.
 *
 * @param target Mutable bounded capture buffer.
 * @param chunk Incoming UTF-8 byte chunk from child stdout or stderr.
 * @param maxBytes Hard upper byte limit for retained UTF-8 text.
 */
export function appendBoundedStreamChunk(
  target: BoundedStreamBuffer,
  chunk: Buffer,
  maxBytes: number = MAX_GRADING_STREAM_BYTES,
): void {
  if (target.truncated) {
    return;
  }
  const remaining = maxBytes - target.bytes;
  const pending = target.pendingBytes;
  const pendingLength = pending?.byteLength ?? 0;
  if (remaining <= 0) {
    if (chunk.byteLength > 0 || pendingLength > 0) {
      target.truncated = true;
      target.pendingBytes = undefined;
    }
    return;
  }
  const totalBytes = pendingLength + chunk.byteLength;
  const cappedChunk =
    totalBytes > remaining
      ? chunk.subarray(0, Math.max(0, remaining - pendingLength))
      : chunk;
  const combined =
    pending !== undefined && pendingLength > 0
      ? Buffer.concat([pending, cappedChunk])
      : cappedChunk;
  const { complete, trailing } = _splitTrailingIncompleteUtf8(combined);
  const decoded = Buffer.from(
    complete.buffer,
    complete.byteOffset,
    complete.byteLength,
  ).toString("utf8");
  const fitted = _trimTextToUtf8ByteLimit(decoded, remaining);
  target.text += fitted;
  target.bytes += Buffer.byteLength(fitted, "utf8");
  if (totalBytes > remaining || fitted.length < decoded.length) {
    target.truncated = true;
    target.pendingBytes = undefined;
    return;
  }
  target.pendingBytes =
    trailing.byteLength > 0 ? Uint8Array.from(trailing) : undefined;
}

/**
 * Flushes any incomplete trailing UTF-8 sequence buffered in `target` at
 * stream EOF so trailing bytes are never dropped silently. Call from
 * `dockerGrader` or sandbox runners once child stdout/stderr closes.
 *
 * @param options Mutable capture buffer and optional upper UTF-8 byte limit.
 */
export function finalizeBoundedStream(
  options: Readonly<{
    target: BoundedStreamBuffer;
    maxBytes?: number;
  }>,
): void {
  const { target, maxBytes = MAX_GRADING_STREAM_BYTES } = options;
  const pending = target.pendingBytes;
  if (pending === undefined || pending.byteLength === 0) {
    target.pendingBytes = undefined;
    return;
  }
  target.pendingBytes = undefined;
  if (target.truncated) {
    return;
  }
  // Decode any trailing incomplete sequence as U+FFFD if it fits; otherwise
  // flag truncation so incomplete output is never silently lost.
  const remaining = Math.max(0, maxBytes - target.bytes);
  const decoded = Buffer.from(
    pending.buffer,
    pending.byteOffset,
    pending.byteLength,
  ).toString("utf8");
  const fitted = _trimTextToUtf8ByteLimit(decoded, remaining);
  target.text += fitted;
  target.bytes += Buffer.byteLength(fitted, "utf8");
  if (fitted.length < decoded.length) {
    target.truncated = true;
  }
}
