import { extractDetailsSpill } from "../../shell/bashAnalysisHelpers.ts";
import { isPlainRecord } from "../../shell/footerHelpers.ts";

/** Same-call spill and truncation metadata observed from `onUpdate` events. */
export type CallUpdateState = {
  sawTruncation: boolean;
  sawSpill: boolean;
  sawSpillError: boolean;
  sawConflict: boolean;
  firstSpillPath: string | undefined;
  observedSpillPaths: string[];
};

/** Same-call update observer bound to one check execution call ID. */
export type CallUpdateTracker = {
  observe: (partialResult: unknown) => void;
  snapshot: () => CallUpdateState;
};

/**
 * Checks whether a plain details record indicates preview truncation.
 *
 * Shared by `createCallUpdateTracker` and `validateResolvedBashResult`.
 */
export function hasDetailsTruncationFlag(details: unknown): boolean {
  if (!isPlainRecord(details)) {
    return false;
  }
  const truncation = details["truncation"];
  return isPlainRecord(truncation) && truncation["truncated"] === true;
}

/** Updates `state` with spill metadata extracted from one `onUpdate`. */
function _observePartialUpdate(
  options: Readonly<{ state: CallUpdateState; partialResult: unknown }>,
): void {
  const { state, partialResult } = options;
  if (!isPlainRecord(partialResult)) {
    return;
  }
  const details = partialResult["details"];
  if (hasDetailsTruncationFlag(details)) {
    state.sawTruncation = true;
  }
  const extracted = extractDetailsSpill(details);
  if (extracted.hasErrorKey || extracted.hasInvalidPath) {
    state.sawSpillError = true;
  }
  if (extracted.pathValue === undefined) {
    return;
  }
  state.sawSpill = true;
  state.observedSpillPaths.push(extracted.pathValue);
  if (
    state.firstSpillPath !== undefined &&
    state.firstSpillPath !== extracted.pathValue
  ) {
    state.sawConflict = true;
  } else {
    state.firstSpillPath = extracted.pathValue;
  }
}

/**
 * Creates a same-call `onUpdate` observer for spill and conflict tracking.
 *
 * Called by `runChecks` for each check execution call ID.
 */
export function createCallUpdateTracker(): CallUpdateTracker {
  const state: CallUpdateState = {
    sawTruncation: false,
    sawSpill: false,
    sawSpillError: false,
    sawConflict: false,
    firstSpillPath: undefined,
    observedSpillPaths: [],
  };
  return {
    observe: (partialResult: unknown): void => {
      _observePartialUpdate({ state, partialResult });
    },
    snapshot: (): CallUpdateState => {
      return {
        ...state,
        observedSpillPaths: [...state.observedSpillPaths],
      };
    },
  };
}
