import { lstat, open } from "node:fs/promises";
import {
  AgentSession,
  type AgentBeforeSettleEvent,
  type AgentToolResult,
} from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import type { createDeferred } from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import { capture } from "../../checkpoint/capture.ts";
import type { Checkpoint } from "../../checkpoint/checkpoint.types.ts";
import {
  parseChecks,
  type Selection,
} from "../../evidence/declarations/declarationsHelpers.ts";
import {
  openLedger,
  type EvidenceRun,
  type Ledger,
} from "../../evidence/ledger/ledgerHelpers.ts";
import type { CheckResult } from "../../evidence/recordsHelpers/recordsHelpers.ts";
import type { Pass, PassOptions } from "../../evidence/runChecks/runChecks.ts";
import type { Workspace } from "../../safety/safety.types.ts";

/** Named awaited operation that the shared provisional fixture can hold. */
export type HeldEvidenceOperation =
  | "none"
  | "pre-end-scan"
  | "settlement-scan"
  | "ledger-finish"
  | "verify-artifacts";

/** Overrides for building a synthetic `AgentBeforeSettleEvent` in tests. */
export type BeforeSettleEventOverrides = {
  outcome?: AgentBeforeSettleEvent["outcome"];
  entries?: AgentBeforeSettleEvent["entries"];
  shouldContinue?: boolean;
  canContinue?: boolean;
  pendingMessages?: AgentBeforeSettleEvent["context"]["pendingMessages"];
};

/** Mutable spies and hold gates backing one wrapped ledger test fixture. */
export type LedgerWrapperState = {
  failSyncOnCount: number | undefined;
  holdOperation: HeldEvidenceOperation;
  holdEntered: ReturnType<typeof createDeferred<void>>;
  holdFinishRelease: ReturnType<typeof createDeferred<void>>;
  holdArtifactsRelease: ReturnType<typeof createDeferred<void>>;
  closeSpy: ReturnType<typeof vi.fn<() => Promise<void>>>;
  finishSpy: ReturnType<typeof vi.fn<Ledger["finish"]>>;
  invalidatePublicationSpy: ReturnType<typeof vi.fn<() => void>>;
  openedLedgers: Ledger[];
  syncCalls: number;
  inFinish: boolean;
  ledgerReadOpensDuringFinish: number;
};

/** Parses a valid check declaration list for tests or throws immediately. */
export function mustDeclareChecks(
  checks: ReadonlyArray<{ id: string; command: string }>,
): Extract<Selection, { kind: "declared" }> {
  const selection = parseChecks(JSON.stringify(checks));
  if (selection.kind !== "declared") {
    throw new Error("Expected valid declared check selection in test fixture.");
  }
  return selection;
}

/** Builds a minimal `AgentBeforeSettleEvent` for boundary tests. */
export function makeBeforeSettleEvent(
  overrides: Readonly<BeforeSettleEventOverrides> = {},
): AgentBeforeSettleEvent {
  return {
    type: "agent_before_settle",
    outcome: overrides.outcome ?? "completed",
    entries: overrides.entries ?? [],
    continue: overrides.shouldContinue ?? false,
    context: {
      contextEntries: [],
      contextMessages: [],
      llmMessages: [],
      pendingMessages: overrides.pendingMessages ?? [],
      canContinue: overrides.canContinue ?? false,
    },
  };
}

/** Appends synthetic ordinary check results to the pass ledger. */
export async function recordSyntheticPass(
  options: Readonly<{
    passOptions: Readonly<PassOptions>;
    exitCodes: readonly number[];
    tailPrefix?: string;
  }>,
): Promise<Pass> {
  const { passOptions, exitCodes, tailPrefix = "check" } = options;
  const digest = await passOptions.run.checkpoint.tree.scan(
    passOptions.run.selection.declarationDigest,
  );
  const results = await passOptions.run.selection.checks.reduce<
    Promise<CheckResult[]>
  >(async (previousPromise, check, index) => {
    const accumulated = await previousPromise;
    const exitCode = exitCodes[index] ?? 0;
    const row: CheckResult = {
      phase: passOptions.phase,
      attempt: passOptions.attempt,
      id: check.id,
      recordedAt: (passOptions.wallClock?.() ?? new Date()).toISOString(),
      durationMs: 12,
      beforeDigest: digest,
      afterDigest: digest,
      exitCode,
      tail: exitCode === 0 ? "" : `${tailPrefix}-${check.id}-fail`,
      truncated: false,
      spill: { status: "none" },
    };
    await passOptions.ledger.append(row);
    return [...accumulated, row];
  }, Promise.resolve([]));
  return {
    complete: true,
    phase: passOptions.phase,
    attempt: passOptions.attempt,
    digest,
    results,
  };
}

/** Builds custom `openLedger` I/O wrapping sync failures and finish opens. */
function _createInstrumentedLedgerIo(state: LedgerWrapperState) {
  return {
    // Node `open` has multiple overloads; forwarding rest params keeps them.
    open: (async (...openArgs: Parameters<typeof open>) => {
      if (state.inFinish && String(openArgs[0]).endsWith("ledger.jsonl")) {
        state.ledgerReadOpensDuringFinish += 1;
      }
      const handle = await open(...openArgs);
      if (state.failSyncOnCount !== undefined) {
        const originalSync = handle.sync.bind(handle);
        handle.sync = async () => {
          state.syncCalls += 1;
          if (state.syncCalls === state.failSyncOnCount) {
            throw new Error("simulated end fsync failure");
          }
          return originalSync();
        };
      }
      return handle;
    }) as typeof open,
    lstat,
  };
}

/** Wraps `openLedger` to observe calls and optionally hold the first finish. */
export function createWrappedOpenLedger(
  state: LedgerWrapperState,
): ReturnType<
  typeof vi.fn<(runOptions: Readonly<EvidenceRun>) => Promise<Ledger>>
> {
  return vi.fn(async (runOptions: Readonly<EvidenceRun>): Promise<Ledger> => {
    const realLedger = await openLedger({
      ...runOptions,
      io: _createInstrumentedLedgerIo(state),
    });
    const ledgerIndex = state.openedLedgers.length;
    const wrapped: Ledger = {
      path: realLedger.path,
      ref: realLedger.ref,
      append: realLedger.append,
      verifyPending: realLedger.verifyPending,
      finish: async (end) => {
        state.finishSpy(end);
        if (ledgerIndex === 0 && state.holdOperation === "ledger-finish") {
          state.inFinish = true;
          state.holdEntered.resolve();
          await state.holdFinishRelease.promise;
          try {
            return await realLedger.finish(end);
          } finally {
            state.inFinish = false;
          }
        }
        return realLedger.finish(end);
      },
      verifyPublishedArtifacts: async () => {
        if (ledgerIndex === 0 && state.holdOperation === "verify-artifacts") {
          state.holdEntered.resolve();
          await state.holdArtifactsRelease.promise;
        }
        return realLedger.verifyPublishedArtifacts();
      },
      acceptPublication: realLedger.acceptPublication,
      invalidatePublication: () => {
        state.invalidatePublicationSpy();
        realLedger.invalidatePublication();
      },
      close: async () => {
        state.closeSpy();
        return realLedger.close();
      },
    };
    state.openedLedgers.push(wrapped);
    return wrapped;
  });
}

/** Wraps `capture` so a selected scan index can be held deterministically. */
export function createWrappedCapture(
  options: Readonly<{
    holdScanIndex: number | undefined;
    holdEntered: ReturnType<typeof createDeferred<void>>;
    holdScanRelease: ReturnType<typeof createDeferred<string>>;
  }>,
): ReturnType<
  typeof vi.fn<(workspace: Readonly<Workspace>) => Promise<Checkpoint>>
> {
  let scanCount = 0;
  return vi.fn(async (workspace): Promise<Checkpoint> => {
    const realCheckpoint = await capture(workspace);
    const wrappedTree: Checkpoint["tree"] = Object.freeze({
      ...realCheckpoint.tree,
      scan: async (declarationDigest: string) => {
        scanCount += 1;
        const realDigest = await realCheckpoint.tree.scan(declarationDigest);
        if (
          options.holdScanIndex !== undefined &&
          scanCount === options.holdScanIndex
        ) {
          options.holdEntered.resolve();
          return options.holdScanRelease.promise;
        }
        return realDigest;
      },
    });
    return { ...realCheckpoint, tree: wrappedTree };
  });
}

/** Invokes `AgentSession.prototype.abort` on a minimal session double. */
export function abortFakeAgentSession(sessionManager: unknown): Promise<void> {
  const receiver: object = Object.assign(
    Object.create(AgentSession.prototype),
    {
      sessionManager,
      _isAgentRunActive: false,
      _isBeforeSettle: false,
      abortRetry: () => {},
      abortCompaction: () => {},
      abortBranchSummary: () => {},
      agent: { abort: () => {} },
      waitForIdle: async () => {},
    },
  );
  return Reflect.apply(AgentSession.prototype.abort, receiver, []);
}

/** Sleeps briefly to verify a promise stays pending before release. */
export function waitBriefTick(): Promise<void> {
  return new Promise<void>((resolveTick) => {
    setTimeout(resolveTick, 25);
  });
}

/** Builds a resolved exit-0 bash stub for real `runChecks` binding tests. */
export function makeOkBashResult(): AgentToolResult<undefined> {
  return {
    content: [{ type: "text" as const, text: "ok" }],
    details: undefined,
    structuredContent: {
      output: "ok",
      truncated: false,
      exit_code: 0,
      wall_time_seconds: 0.1,
    },
  };
}
