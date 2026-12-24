import { isPlainRecord } from "../sharedHelpers/jsonObjectHelpers.ts";
import type { ConversationState } from "./conversation.types.ts";
import { MAX_RPC_FRAME_BYTES } from "./conversation.constants.ts";
import {
  failConversation,
  failStartupWithStderr,
} from "./conversationProcessHelpers.ts";
import { dispatchRpcEvent } from "./dispatchRpcEvent.ts";

const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/** Decodes one byte-bounded frame buffer as strict UTF-8 JSON object. */
function _processFrameBuffer(
  state: ConversationState,
  rawFrame: Buffer,
): boolean {
  const trimmedFrame =
    rawFrame.byteLength > 0 && rawFrame[rawFrame.byteLength - 1] === 0x0d
      ? rawFrame.subarray(0, rawFrame.byteLength - 1)
      : rawFrame;
  if (trimmedFrame.byteLength > MAX_RPC_FRAME_BYTES) {
    failConversation({
      state,
      error: new Error("Planning RPC JSONL frame exceeded 4 MiB byte limit."),
    });
    return false;
  }
  if (trimmedFrame.byteLength === 0) {
    return true;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(_STRICT_UTF8_DECODER.decode(trimmedFrame));
  } catch (error: unknown) {
    failConversation({
      state,
      error: new Error(
        "Planning RPC stream emitted invalid UTF-8 or malformed JSON.",
        { cause: error },
      ),
    });
    return false;
  }
  if (!isPlainRecord(parsed)) {
    failConversation({
      state,
      error: new Error("Planning RPC stream emitted a non-object JSONL frame."),
    });
    return false;
  }
  dispatchRpcEvent({ state, event: parsed });
  return state.phase !== "closed";
}

/** Appends or flushes one bounded piece against the 4 MiB pre-parse cap. */
function _takeBoundedFrameOrFail(
  state: ConversationState,
  piece: Buffer,
  isCompleteLine: boolean,
): Buffer | undefined {
  const nextBytes = state.frameBuffer.pendingBytes + piece.byteLength;
  if (nextBytes > MAX_RPC_FRAME_BYTES + 1) {
    state.frameBuffer.chunks = [];
    state.frameBuffer.pendingBytes = 0;
    failConversation({
      state,
      error: new Error("Planning RPC JSONL frame exceeded 4 MiB byte limit."),
    });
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
  options: Readonly<{ state: ConversationState; chunk: Buffer }>,
): void {
  const { state, chunk } = options;
  let offset = 0;
  while (state.phase !== "closed" && offset < chunk.byteLength) {
    const newlineIndex = chunk.indexOf(0x0a, offset);
    if (newlineIndex === -1) {
      _takeBoundedFrameOrFail(state, chunk.subarray(offset), false);
      return;
    }
    const frame = _takeBoundedFrameOrFail(
      state,
      chunk.subarray(offset, newlineIndex),
      true,
    );
    if (frame === undefined || !_processFrameBuffer(state, frame)) {
      return;
    }
    offset = newlineIndex + 1;
  }
}

/** Flushes trailing buffered bytes on stdout EOF and detects unexpected EOF. */
export function onStdoutEnd(state: ConversationState): void {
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
    if (!_processFrameBuffer(state, trailing)) {
      return;
    }
  }
  if (!state.closingInitiated) {
    if (state.phase === "starting") {
      failStartupWithStderr({
        state,
        fallbackMessage:
          "Planning RPC child closed stdout before emitting planning readiness.",
        sendAbort: false,
      });
      return;
    }
    failConversation({
      state,
      error: new Error(
        "Planning RPC child closed stdout unexpectedly before settlement.",
      ),
      sendAbort: false,
    });
  }
}
