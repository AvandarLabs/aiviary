const MAX_SSE_LINE_SCAN_CHARS = 64;

type SseSentinelScan = {
  sawDone: boolean;
  skipLeadingLf: boolean;
  currentLine: string;
  currentLineTooLong: boolean;
  eventDataMatchesDone: boolean;
  eventHasOtherData: boolean;
};

/** Appends `segment` to the bounded SSE line buffer (`<= 64` chars). */
function _appendSentinelSegment(scan: SseSentinelScan, segment: string): void {
  if (scan.currentLineTooLong || segment.length === 0) {
    return;
  }
  const combined = scan.currentLine + segment;
  if (combined.length > MAX_SSE_LINE_SCAN_CHARS) {
    scan.currentLine = combined.slice(0, 8);
    scan.currentLineTooLong = true;
    return;
  }
  scan.currentLine = combined;
}

/** Processes one completed SSE line matching OpenAI 7.59.0 `SSEDecoder`. */
function _consumeSseSentinelLine(scan: SseSentinelScan): void {
  const line = scan.currentLine.startsWith("\uFEFF")
    ? scan.currentLine.slice(1)
    : scan.currentLine;
  if (!scan.currentLineTooLong && line === "") {
    if (scan.eventDataMatchesDone && !scan.eventHasOtherData) {
      scan.sawDone = true;
    }
    scan.eventDataMatchesDone = false;
    scan.eventHasOtherData = false;
    return;
  }
  if (line.startsWith(":")) {
    return;
  }
  const isBareData = !scan.currentLineTooLong && line === "data";
  if (!isBareData && !line.startsWith("data:")) {
    return;
  }
  const rest = isBareData ? "" : line.slice(5);
  const payload = rest.startsWith(" ") ? rest.slice(1) : rest;
  if (
    !scan.currentLineTooLong &&
    !scan.eventDataMatchesDone &&
    !scan.eventHasOtherData &&
    payload === "[DONE]"
  ) {
    scan.eventDataMatchesDone = true;
    return;
  }
  scan.eventHasOtherData = true;
}

/** Finds the next `\r` or `\n` index at or after `from` in one linear scan. */
function _findNextLineTerminator(text: string, from: number): number {
  for (let index = from; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x0a || code === 0x0d) {
      return index;
    }
  }
  return -1;
}

/** Advances `scan` across `text`, honoring LF, bare CR, and split CRLF. */
function _feedSseSentinelText(scan: SseSentinelScan, text: string): void {
  if (text.length === 0 || scan.sawDone) {
    return;
  }
  let cursor = 0;
  if (scan.skipLeadingLf) {
    scan.skipLeadingLf = false;
    if (text[0] === "\n") {
      cursor = 1;
    }
  }
  while (cursor < text.length && !scan.sawDone) {
    const termIndex = _findNextLineTerminator(text, cursor);
    if (termIndex === -1) {
      _appendSentinelSegment(scan, text.slice(cursor));
      break;
    }
    _appendSentinelSegment(scan, text.slice(cursor, termIndex));
    _consumeSseSentinelLine(scan);
    scan.currentLine = "";
    scan.currentLineTooLong = false;
    if (text[termIndex] === "\r") {
      if (termIndex + 1 < text.length && text[termIndex + 1] === "\n") {
        cursor = termIndex + 2;
      } else {
        scan.skipLeadingLf = termIndex + 1 === text.length;
        cursor = termIndex + 1;
      }
    } else {
      cursor = termIndex + 1;
    }
  }
}

/**
 * Creates an O(1)-memory SSE tracker that detects a terminal `data: [DONE]`
 * event across arbitrary chunk boundaries. Used by `chatStream` to know when a
 * finishing turn may accept a serialized follow-up waiter.
 *
 * @returns Stateful `feed(chunk)` detector returning `true` once `[DONE]` ends.
 */
export function createDoneSentinelTracker(): {
  feed: (chunk: Uint8Array) => boolean;
} {
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  const scan = {
    sawDone: false,
    skipLeadingLf: false,
    currentLine: "",
    currentLineTooLong: false,
    eventDataMatchesDone: false,
    eventHasOtherData: false,
  };
  return {
    feed: (chunk) => {
      if (scan.sawDone) {
        return true;
      }
      _feedSseSentinelText(scan, decoder.decode(chunk, { stream: true }));
      return scan.sawDone;
    },
  };
}
