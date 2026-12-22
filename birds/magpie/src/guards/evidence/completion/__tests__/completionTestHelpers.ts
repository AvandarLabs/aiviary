import type { AgentBeforeSettleEvent } from "@earendil-works/pi-coding-agent";
import type { Run } from "../../../bindGuards/bindGuards.types.ts";
import type { CheckResult } from "../../recordsHelpers/recordsHelpers.ts";
import type { Pass } from "../../runChecks/runChecks.ts";

/** First deterministic 64-hex workspace tree digest for completion tests. */
export const DIGEST_A = "a".repeat(64);

/** Second deterministic 64-hex workspace tree digest for completion tests. */
export const DIGEST_B = "b".repeat(64);

/** Fixed ISO-8601 timestamp used on synthetic completion check results. */
export const RECORDED_AT = "2026-12-21T12:00:00.000Z";

/** Creates a controllable deferred promise for mid-pass async tests. */
export function createDeferred<TValue>(): {
  promise: Promise<TValue>;
  resolve: (value: TValue) => void;
  reject: (error: unknown) => void;
} {
  let resolvePromise: ((value: TValue) => void) | undefined;
  let rejectPromise: ((error: unknown) => void) | undefined;
  const promise = new Promise<TValue>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  if (resolvePromise === undefined || rejectPromise === undefined) {
    throw new Error("Deferred initialization failed.");
  }
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

/** Builds a stable complete `Pass` for a list of check results. */
export function makeCompletePass(
  options: Readonly<{
    attempt: number;
    results: readonly CheckResult[];
    digest?: string;
  }>,
): Pass {
  const digest = options.digest ?? DIGEST_A;
  return {
    complete: true,
    phase: "completion",
    attempt: options.attempt,
    digest,
    results: options.results.map((result) => {
      return { ...result, attempt: options.attempt };
    }),
  };
}

/** Builds a valid ordinary `CheckResult` for completion and feedback tests. */
export function makeCheckResult(
  options: Readonly<{
    id: string;
    exitCode: number;
    tail?: string;
    truncated?: boolean;
    attempt?: number;
    digest?: string;
    spill?: CheckResult["spill"];
  }>,
): CheckResult {
  const digest = options.digest ?? DIGEST_A;
  return {
    phase: "completion",
    attempt: options.attempt ?? 1,
    id: options.id,
    recordedAt: RECORDED_AT,
    durationMs: 25,
    beforeDigest: digest,
    afterDigest: digest,
    exitCode: options.exitCode,
    tail: options.tail ?? "",
    truncated: options.truncated ?? false,
    spill: options.spill ?? { status: "none" },
  };
}

/** Builds a minimal `AgentBeforeSettleEvent` for boundary unit tests. */
export function makeBeforeSettleEvent(
  options: Readonly<{
    outcome?: AgentBeforeSettleEvent["outcome"];
    entries?: AgentBeforeSettleEvent["entries"];
    shouldContinue?: boolean;
    pendingMessages?: AgentBeforeSettleEvent["context"]["pendingMessages"];
    canContinue?: boolean;
  }> = {},
): AgentBeforeSettleEvent {
  return {
    type: "agent_before_settle",
    outcome: options.outcome ?? "completed",
    entries: options.entries ?? [],
    continue: options.shouldContinue ?? false,
    context: {
      contextEntries: [],
      contextMessages: [],
      llmMessages: [],
      pendingMessages: options.pendingMessages ?? [],
      canContinue: options.canContinue ?? false,
    },
  };
}

/** Checks that text has no raw controls (except `\n`), bidi, or surrogates. */
export function hasUnsafeFeedbackCharacters(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      return true;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return [...text].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    if (code === 0x0a) {
      return false;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isLineSep = code === 0x2028 || code === 0x2029;
    const isZeroWidth =
      code === 0x200b || code === 0x200c || code === 0x200d || code === 0xfeff;
    const isBidi =
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x200e ||
      code === 0x200f ||
      code === 0x061c;
    return isControl || isLineSep || isZeroWidth || isBidi;
  });
}

/** Checks that no backslash escape sequence is truncated at line boundaries. */
export function hasBrokenEscapeSequence(line: string): boolean {
  let index = 0;
  while (index < line.length) {
    if (line[index] !== "\\") {
      index += 1;
      continue;
    }
    const slice = line.slice(index);
    if (/^\\(?:\\|[nrt]|x[0-9a-f]{2}|u[0-9a-f]{4})/.test(slice)) {
      const match = /^\\(?:\\|[nrt]|x[0-9a-f]{2}|u[0-9a-f]{4})/.exec(slice);
      index += match?.[0].length ?? 1;
      continue;
    }
    return true;
  }
  return false;
}

/** Records `count` started turns on `run` without imperative loops. */
export function recordTurnStarts(
  options: Readonly<{ run: Run; count: number }>,
): void {
  Array.from({ length: options.count }).forEach(() => {
    options.run.recordTurnStart();
  });
}

/** Records `count` unchanged tool turns on `run` without imperative loops. */
export function recordUnchangedToolTurns(
  options: Readonly<{ run: Run; count: number }>,
): void {
  Array.from({ length: options.count }).forEach(() => {
    options.run.recordToolTurnProgress("unchanged");
  });
}
