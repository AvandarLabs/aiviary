const _PNG_SIGNATURE = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
] as const;
const _JPEG_SIGNATURE = [0xff, 0xd8, 0xff] as const;
const _VALID_BMP_BITS_PER_PIXEL = new Set([1, 4, 8, 16, 24, 32]);

/** Reads an unsigned 16-bit little-endian integer from `buffer`. */
function _readUint16LE(buffer: Readonly<Uint8Array>, offset: number): number {
  return (buffer[offset] ?? 0) + ((buffer[offset + 1] ?? 0) << 8);
}

/** Reads an unsigned 32-bit big-endian integer from `buffer`. */
function _readUint32BE(buffer: Readonly<Uint8Array>, offset: number): number {
  return (
    (buffer[offset] ?? 0) * 0x1000000 +
    ((buffer[offset + 1] ?? 0) << 16) +
    ((buffer[offset + 2] ?? 0) << 8) +
    (buffer[offset + 3] ?? 0)
  );
}

/** Reads an unsigned 32-bit little-endian integer from `buffer`. */
function _readUint32LE(buffer: Readonly<Uint8Array>, offset: number): number {
  return (
    (buffer[offset] ?? 0) +
    ((buffer[offset + 1] ?? 0) << 8) +
    ((buffer[offset + 2] ?? 0) << 16) +
    (buffer[offset + 3] ?? 0) * 0x1000000
  );
}

/** Returns true when `buffer` begins with exact byte sequence `bytes`. */
function _startsWithBytes(
  buffer: Readonly<Uint8Array>,
  bytes: readonly number[],
): boolean {
  if (buffer.length < bytes.length) {
    return false;
  }
  return bytes.every((byte, index) => {
    return buffer[index] === byte;
  });
}

/** Returns true when `buffer` matches ASCII `text` starting at `offset`. */
function _matchesAsciiAt(
  buffer: Readonly<Uint8Array>,
  offset: number,
  text: string,
): boolean {
  if (buffer.length < offset + text.length) {
    return false;
  }
  return Array.from(text).every((character, index) => {
    return buffer[offset + index] === character.charCodeAt(0);
  });
}

/** Walks PNG chunks inside sniff bytes to detect an `acTL` APNG chunk. */
function _hasAnimatedPngChunk(
  buffer: Readonly<Uint8Array>,
  offset: number,
): boolean {
  if (offset + 8 > buffer.length) {
    return false;
  }
  const chunkLength = _readUint32BE(buffer, offset);
  const chunkTypeOffset = offset + 4;
  if (_matchesAsciiAt(buffer, chunkTypeOffset, "acTL")) {
    return true;
  }
  if (_matchesAsciiAt(buffer, chunkTypeOffset, "IDAT")) {
    return false;
  }
  const nextOffset = offset + 8 + chunkLength + 4;
  if (nextOffset <= offset || nextOffset > buffer.length) {
    return false;
  }
  return _hasAnimatedPngChunk(buffer, nextOffset);
}

/** Validates a static (non-animated) PNG header matching pi 1.8.0's sniffer. */
function _isNonAnimatedPng(buffer: Readonly<Uint8Array>): boolean {
  const isValidHeader =
    buffer.length >= 16 &&
    _readUint32BE(buffer, _PNG_SIGNATURE.length) === 13 &&
    _matchesAsciiAt(buffer, 12, "IHDR");
  return isValidHeader && !_hasAnimatedPngChunk(buffer, _PNG_SIGNATURE.length);
}

/** Validates a BMP header matching pi 1.8.0's image MIME sniffer. */
function _isValidBmp(buffer: Readonly<Uint8Array>): boolean {
  if (buffer.length < 26) {
    return false;
  }
  const declaredFileSize = _readUint32LE(buffer, 2);
  const pixelDataOffset = _readUint32LE(buffer, 10);
  const dibHeaderSize = _readUint32LE(buffer, 14);
  if (
    (declaredFileSize !== 0 && declaredFileSize < 26) ||
    pixelDataOffset < 14 + dibHeaderSize ||
    (declaredFileSize !== 0 && pixelDataOffset >= declaredFileSize)
  ) {
    return false;
  }
  if (dibHeaderSize === 12) {
    return (
      _readUint16LE(buffer, 22) === 1 &&
      _VALID_BMP_BITS_PER_PIXEL.has(_readUint16LE(buffer, 24))
    );
  }
  if (dibHeaderSize >= 40 && dibHeaderSize <= 124 && buffer.length >= 30) {
    return (
      _readUint16LE(buffer, 26) === 1 &&
      _VALID_BMP_BITS_PER_PIXEL.has(_readUint16LE(buffer, 28))
    );
  }
  return false;
}

/**
 * Sniffs supported image MIME types from leading file bytes using the exact
 * format rules of pinned pi 1.8.0 without opening any filesystem pathname.
 */
export function detectSupportedImageMimeTypeFromBuffer(
  buffer: Readonly<Uint8Array>,
): string | undefined {
  if (_startsWithBytes(buffer, _JPEG_SIGNATURE)) {
    return buffer[3] === 0xf7 ? undefined : "image/jpeg";
  }
  if (_startsWithBytes(buffer, _PNG_SIGNATURE)) {
    return _isNonAnimatedPng(buffer) ? "image/png" : undefined;
  }
  if (
    _matchesAsciiAt(buffer, 0, "GIF87a") ||
    _matchesAsciiAt(buffer, 0, "GIF89a")
  ) {
    return "image/gif";
  }
  if (
    _matchesAsciiAt(buffer, 0, "RIFF") &&
    _matchesAsciiAt(buffer, 8, "WEBP")
  ) {
    return "image/webp";
  }
  if (_matchesAsciiAt(buffer, 0, "BM") && _isValidBmp(buffer)) {
    return "image/bmp";
  }
  return undefined;
}
