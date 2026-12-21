import {
  MAX_SSE_DONE_LINE_LENGTH,
  SSE_LINE_SPLIT_PATTERN,
} from "./chatTransport.constants.ts";
import type { SseDoneTracker } from "./chatTransportInternal.types.ts";

/** Updates `tracker` for one completed SSE line without retaining payloads. */
function _applySseLine(
  options: Readonly<{
    tracker: SseDoneTracker;
    line: string;
    isOverflow: boolean;
  }>,
): void {
  const { tracker, line, isOverflow } = options;
  if (isOverflow) {
    if (line.startsWith("data:")) {
      tracker.eventState = "other";
    }
    return;
  }
  if (line === "") {
    if (tracker.eventState === "done") {
      tracker.sawDone = true;
    }
    tracker.eventState = "empty";
    return;
  }
  if (line === "data") {
    tracker.eventState = "other";
    return;
  }
  if (!line.startsWith("data:")) {
    return;
  }
  const rawValue = line.slice(5);
  const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
  tracker.eventState =
    tracker.eventState === "empty" && value === "[DONE]" ? "done" : "other";
}

/** Appends an incomplete line fragment to `tracker` within bounded memory. */
function _appendSseTail(
  options: Readonly<{ tracker: SseDoneTracker; fragment: string }>,
): void {
  const { tracker, fragment } = options;
  if (tracker.isLineOverflow) {
    return;
  }
  const combined = `${tracker.lineBuffer}${fragment}`;
  if (combined.length > MAX_SSE_DONE_LINE_LENGTH) {
    tracker.lineBuffer = combined.slice(0, MAX_SSE_DONE_LINE_LENGTH);
    tracker.isLineOverflow = true;
    return;
  }
  tracker.lineBuffer = combined;
}

/** Creates an O(1)-memory incremental SSE `data: [DONE]` event detector. */
export function createSseDoneTracker(): SseDoneTracker {
  return {
    decoder: new TextDecoder("utf-8"),
    lineBuffer: "",
    isLineOverflow: false,
    pendingCr: false,
    eventState: "empty",
    sawDone: false,
  };
}

/** Feeds one `Uint8Array` chunk into `tracker` and returns true on `[DONE]`. */
export function feedSseChunk(
  options: Readonly<{ tracker: SseDoneTracker; chunk: Uint8Array }>,
): boolean {
  const { tracker, chunk } = options;
  let text = tracker.decoder.decode(chunk, { stream: true });
  if (text.length === 0) {
    return tracker.sawDone;
  }
  if (tracker.pendingCr) {
    tracker.pendingCr = false;
    if (text.startsWith("\n")) {
      text = text.slice(1);
      if (text.length === 0) {
        return tracker.sawDone;
      }
    }
  }
  tracker.pendingCr = text.endsWith("\r");
  const parts = text.split(SSE_LINE_SPLIT_PATTERN);
  const tail = parts[parts.length - 1] ?? "";
  if (parts.length === 1) {
    _appendSseTail({ tracker, fragment: tail });
    return tracker.sawDone;
  }
  const firstSegment = parts[0] ?? "";
  const firstOverflow =
    tracker.isLineOverflow ||
    tracker.lineBuffer.length + firstSegment.length > MAX_SSE_DONE_LINE_LENGTH;
  const firstLine = tracker.isLineOverflow
    ? tracker.lineBuffer
    : `${tracker.lineBuffer}${firstSegment}`;
  _applySseLine({ tracker, line: firstLine, isOverflow: firstOverflow });
  parts.slice(1, -1).forEach((segment) => {
    _applySseLine({
      tracker,
      line: segment,
      isOverflow: segment.length > MAX_SSE_DONE_LINE_LENGTH,
    });
  });
  tracker.isLineOverflow = tail.length > MAX_SSE_DONE_LINE_LENGTH;
  tracker.lineBuffer = tracker.isLineOverflow
    ? tail.slice(0, MAX_SSE_DONE_LINE_LENGTH)
    : tail;
  return tracker.sawDone;
}
