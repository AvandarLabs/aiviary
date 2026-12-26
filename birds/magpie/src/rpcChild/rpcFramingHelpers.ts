import { isPlainRecord } from "../guards/shell/footerHelpers.ts";
import type { RpcChildState } from "./rpcChild.types.ts";
import {
  MAX_RPC_FRAME_BYTES,
  RPC_CHILD_WORDING,
} from "./rpcChild.constants.ts";
import { failRpcChild, failStartupWithStderr } from "./rpcProcessHelpers.ts";

const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/** Fails the child with `detail` after its workflow name and `RPC`. */
function _failFraming(
  options: Readonly<{ state: RpcChildState; detail: string; cause?: unknown }>,
): void {
  const { state, detail, cause } = options;
  const { title } = RPC_CHILD_WORDING[state.hooks.label];
  failRpcChild({
    state,
    error: new Error(
      `${title} RPC ${detail}`,
      cause === undefined ? undefined : { cause },
    ),
  });
}

/** Parses one frame, or fails the child and returns `undefined`. */
function _parseFrame(
  options: Readonly<{ state: RpcChildState; trimmedFrame: Buffer }>,
): { value: unknown } | undefined {
  const { state, trimmedFrame } = options;
  try {
    return { value: JSON.parse(_STRICT_UTF8_DECODER.decode(trimmedFrame)) };
  } catch (error: unknown) {
    _failFraming({
      state,
      detail: "stream emitted invalid UTF-8 or malformed JSON.",
      cause: error,
    });
    return undefined;
  }
}

/** Decodes one byte-bounded frame buffer as strict UTF-8 JSON object. */
function _processFrameBuffer(
  options: Readonly<{ state: RpcChildState; rawFrame: Buffer }>,
): boolean {
  const { state, rawFrame } = options;
  const trimmedFrame =
    rawFrame.byteLength > 0 && rawFrame[rawFrame.byteLength - 1] === 0x0d
      ? rawFrame.subarray(0, rawFrame.byteLength - 1)
      : rawFrame;
  if (trimmedFrame.byteLength > MAX_RPC_FRAME_BYTES) {
    _failFraming({ state, detail: "JSONL frame exceeded 4 MiB byte limit." });
    return false;
  }
  if (trimmedFrame.byteLength === 0) {
    return true;
  }
  const frame = _parseFrame({ state, trimmedFrame });
  if (frame === undefined) {
    return false;
  }
  if (!isPlainRecord(frame.value)) {
    _failFraming({ state, detail: "stream emitted a non-object JSONL frame." });
    return false;
  }
  state.hooks.onEvent(frame.value);
  return state.phase !== "closed";
}

/** Appends or flushes one bounded piece against the 4 MiB pre-parse cap. */
function _takeBoundedFrameOrFail(
  options: Readonly<{
    state: RpcChildState;
    piece: Buffer;
    isCompleteLine: boolean;
  }>,
): Buffer | undefined {
  const { state, piece, isCompleteLine } = options;
  const nextBytes = state.frameBuffer.pendingBytes + piece.byteLength;
  if (nextBytes > MAX_RPC_FRAME_BYTES + 1) {
    state.frameBuffer.chunks = [];
    state.frameBuffer.pendingBytes = 0;
    _failFraming({ state, detail: "JSONL frame exceeded 4 MiB byte limit." });
    return undefined;
  }
  if (!isCompleteLine) {
    state.frameBuffer.chunks.push(piece);
    state.frameBuffer.pendingBytes = nextBytes;
    return undefined;
  }
  const combined =
    state.frameBuffer.chunks.length === 0
      ? piece
      : Buffer.concat([...state.frameBuffer.chunks, piece], nextBytes);
  state.frameBuffer.chunks = [];
  state.frameBuffer.pendingBytes = 0;
  return combined;
}

/** Consumes one incoming stdout `Buffer` chunk with pre-parse 4 MiB cap. */
export function consumeStdoutChunk(
  options: Readonly<{ state: RpcChildState; chunk: Buffer }>,
): void {
  const { state, chunk } = options;
  let offset = 0;
  while (state.phase !== "closed" && offset < chunk.byteLength) {
    const newlineIndex = chunk.indexOf(0x0a, offset);
    if (newlineIndex === -1) {
      _takeBoundedFrameOrFail({
        state,
        piece: chunk.subarray(offset),
        isCompleteLine: false,
      });
      return;
    }
    const frame = _takeBoundedFrameOrFail({
      state,
      piece: chunk.subarray(offset, newlineIndex),
      isCompleteLine: true,
    });
    if (
      frame === undefined ||
      !_processFrameBuffer({ state, rawFrame: frame })
    ) {
      return;
    }
    offset = newlineIndex + 1;
  }
}

/** Flushes trailing buffered bytes on stdout EOF and detects unexpected EOF. */
export function onStdoutEnd(state: RpcChildState): void {
  if (state.phase === "closed") {
    return;
  }
  if (state.frameBuffer.pendingBytes > 0) {
    const trailing = Buffer.concat(
      state.frameBuffer.chunks,
      state.frameBuffer.pendingBytes,
    );
    state.frameBuffer.chunks = [];
    state.frameBuffer.pendingBytes = 0;
    if (!_processFrameBuffer({ state, rawFrame: trailing })) {
      return;
    }
  }
  if (state.closingInitiated) {
    return;
  }
  const { title } = RPC_CHILD_WORDING[state.hooks.label];
  if (state.phase === "starting") {
    failStartupWithStderr({
      state,
      fallbackMessage: `${title} RPC child closed stdout before emitting ${state.hooks.label} readiness.`,
      sendAbort: false,
    });
    return;
  }
  failRpcChild({
    state,
    error: new Error(
      `${title} RPC child closed stdout unexpectedly before settlement.`,
    ),
    sendAbort: false,
  });
}
