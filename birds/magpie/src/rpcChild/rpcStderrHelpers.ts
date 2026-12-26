import { escapeForDisplay } from "../guards/safety/safetyConfirmHelpers.ts";
import type {
  RpcChildHooks,
  RpcChildState,
  StartupStderrState,
} from "./rpcChild.types.ts";
import {
  MAX_STARTUP_STDERR_BYTES,
  RPC_CHILD_WORDING,
} from "./rpcChild.constants.ts";

const _LOSSY_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: false,
  ignoreBOM: true,
});
const _ESC = String.fromCharCode(0x1b);
const _ANSI_SGR_SUFFIX_PATTERN = /^\[[0-9;]*m/;
const _CHILD_ERROR_PREFIX = "❌ magpie:";
const _CHILD_REMEDY_PREFIX = "⚠️";
const _MAX_STARTUP_REASON_CHARS = 512;
const _MAX_STARTUP_REMEDY_CHARS = 512;

/** Creates initial bounded pre-readiness stderr capture state. */
export function createInitialStartupStderrState(): StartupStderrState {
  return {
    isActive: true,
    chunks: [],
    capturedBytes: 0,
    isTruncated: false,
  };
}

/** Releases any retained pre-readiness stderr buffer bytes immediately. */
export function clearStartupStderr(state: RpcChildState): void {
  state.startupStderr.isActive = false;
  state.startupStderr.chunks = [];
  state.startupStderr.capturedBytes = 0;
  state.startupStderr.isTruncated = false;
}

/** Buffers child stderr before readiness up to `MAX_STARTUP_STDERR_BYTES`. */
export function recordStartupStderrChunk(
  options: Readonly<{ state: RpcChildState; chunk: Buffer }>,
): void {
  const { state, chunk } = options;
  if (!state.startupStderr.isActive || chunk.byteLength === 0) {
    return;
  }
  const remaining =
    MAX_STARTUP_STDERR_BYTES - state.startupStderr.capturedBytes;
  if (remaining <= 0) {
    state.startupStderr.isTruncated = true;
    return;
  }
  const slice =
    chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
  if (chunk.byteLength > remaining) {
    state.startupStderr.isTruncated = true;
  }
  state.startupStderr.chunks.push(slice);
  state.startupStderr.capturedBytes += slice.byteLength;
}

/** Decodes buffered startup stderr lossily and clears the buffer right away. */
export function drainStartupStderr(state: RpcChildState): string {
  const rawBytes =
    state.startupStderr.capturedBytes === 0
      ? Buffer.alloc(0)
      : Buffer.concat(
          state.startupStderr.chunks,
          state.startupStderr.capturedBytes,
        );
  clearStartupStderr(state);
  return _LOSSY_UTF8_DECODER.decode(rawBytes);
}

/** Bounds an escaped startup diagnostic segment to `maxChars` code units. */
function _boundStartupText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars - 3)}...`;
}

/** Removes pure ANSI SGR color sequences while preserving non-SGR escapes. */
function _stripAnsiSgr(line: string): string {
  const parts = line.split(_ESC);
  if (parts.length === 1) {
    return line;
  }
  return parts
    .map((part, index) => {
      if (index === 0) {
        return part;
      }
      const match = _ANSI_SGR_SUFFIX_PATTERN.exec(part);
      return match === null ? `${_ESC}${part}` : part.slice(match[0].length);
    })
    .join("");
}

/** Extracts an escaped single-line runtime/launcher refusal from stderr. */
export function extractStartupRefusalDiagnostic(
  options: Readonly<{ label: RpcChildHooks["label"]; rawStderr: string }>,
): string | undefined {
  const { label, rawStderr } = options;
  if (rawStderr.trim() === "") {
    return undefined;
  }
  const lines = rawStderr.split(/\r?\n/).map(_stripAnsiSgr);
  let matchIndex = -1;
  lines.forEach((line, index) => {
    if (line.trimStart().startsWith(_CHILD_ERROR_PREFIX)) {
      matchIndex = index;
    }
  });
  if (matchIndex === -1) {
    return undefined;
  }
  const errorLine = lines[matchIndex] ?? "";
  const prefixOffset = errorLine.indexOf(_CHILD_ERROR_PREFIX);
  const rawReason = errorLine
    .slice(prefixOffset + _CHILD_ERROR_PREFIX.length)
    .trim();
  if (rawReason === "") {
    return undefined;
  }
  const escapedReason = _boundStartupText(
    escapeForDisplay(rawReason),
    _MAX_STARTUP_REASON_CHARS,
  );
  const nextLine = (lines[matchIndex + 1] ?? "").trim();
  const rawRemedy = nextLine.startsWith(_CHILD_REMEDY_PREFIX)
    ? nextLine.slice(_CHILD_REMEDY_PREFIX.length).trim()
    : "";
  const { title } = RPC_CHILD_WORDING[label];
  if (rawRemedy === "") {
    return `${title} RPC child refused startup before readiness: ${escapedReason}`;
  }
  const escapedRemedy = _boundStartupText(
    escapeForDisplay(rawRemedy),
    _MAX_STARTUP_REMEDY_CHARS,
  );
  return `${title} RPC child refused startup before readiness: ${escapedReason} Remedy: ${escapedRemedy}`;
}
