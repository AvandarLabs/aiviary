type CitedLineState = {
  expectedLines: ReadonlyMap<number, string>;
  lineMatches: Map<number, boolean>;
  lineNumber: number;
  pendingText: string;
  isOverlong: boolean;
  hasFinalLine: boolean;
};

/** Bounded streaming collector for exact comparisons of requested lines. */
export type CitedLineCollector = {
  write: (text: string) => void;
  finish: () => Map<number, boolean>;
};

/** Buffers only a requested line, bounded by its visible text plus one CR. */
function _appendCitedFragment(state: CitedLineState, fragment: string): void {
  if (fragment.length > 0) {
    state.hasFinalLine = true;
  }
  const expected = state.expectedLines.get(state.lineNumber);
  if (expected === undefined || state.isOverlong) {
    return;
  }
  if (state.pendingText.length + fragment.length > expected.length + 1) {
    state.isOverlong = true;
    state.pendingText = "";
    return;
  }
  state.pendingText = `${state.pendingText}${fragment}`;
}

/** Completes a line with stock read's single trailing-CR normalization. */
function _completeCitedLine(state: CitedLineState): void {
  const expected = state.expectedLines.get(state.lineNumber);
  if (expected !== undefined) {
    const normalized = state.pendingText.endsWith("\r")
      ? state.pendingText.slice(0, -1)
      : state.pendingText;
    state.lineMatches.set(
      state.lineNumber,
      !state.isOverlong && normalized === expected,
    );
  }
  state.lineNumber += 1;
  state.pendingText = "";
  state.isOverlong = false;
  state.hasFinalLine = false;
}

/** Compares needed lines incrementally without retaining whole-file text. */
export function createCitedLineCollector(
  expectedLines: ReadonlyMap<number, string>,
): CitedLineCollector {
  const state: CitedLineState = {
    expectedLines,
    lineMatches: new Map(),
    lineNumber: 1,
    pendingText: "",
    isOverlong: false,
    hasFinalLine: true,
  };
  return {
    /** Consumes one decoded chunk; temporary line splits stay chunk-bounded. */
    write: (text) => {
      if (text.length === 0) {
        return;
      }
      const fragments = text.split("\n");
      fragments.forEach((fragment, index) => {
        _appendCitedFragment(state, fragment);
        if (index < fragments.length - 1) {
          _completeCitedLine(state);
        }
      });
    },
    /** Includes a final non-LF line, or the empty file's single empty line. */
    finish: () => {
      if (state.hasFinalLine) {
        _completeCitedLine(state);
      }
      return state.lineMatches;
    },
  };
}
