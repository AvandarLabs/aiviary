import { randomUUID } from "node:crypto";
import {
  createBashTool,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { authorize } from "../../safety/authorize.ts";
import { createShell } from "../../shell/createShell.ts";
import { verifyRetainedSpillPaths } from "../checkResultHelpers/checkResultHelpers.ts";
import { checkLiveAndCwd } from "./checkLivenessHelpers.ts";
import { runOneCheck } from "./checkExecutionHelpers.ts";
import type {
  Pass,
  PassIncompleteKind,
  PassLoopState,
  PassOptions,
  PassRunnerContext,
} from "./runChecks.types.ts";

export type {
  AuthorizeFunction,
  CheckBashTool,
  CheckCwdResult,
  CreateBashToolFunction,
  Pass,
  PassIncompleteKind,
  PassOptions,
} from "./runChecks.types.ts";

type IncompletePassBuildOptions = {
  runner: PassRunnerContext;
  state: PassLoopState;
  reason: string;
  failureKind: PassIncompleteKind;
};

/** Safely reads `ctx.signal` without throwing on getter failures. */
function _readContextSignal(ctx: ExtensionContext): AbortSignal | undefined {
  try {
    return ctx.signal;
  } catch {
    return undefined;
  }
}

/** Combines run/session signal and `ctx.signal` into one effective signal. */
function _combineAbortSignals(
  options: Readonly<{
    runSignal: AbortSignal | undefined;
    contextSignal: AbortSignal | undefined;
  }>,
): AbortSignal | undefined {
  const { runSignal, contextSignal } = options;
  if (runSignal !== undefined && contextSignal !== undefined) {
    return runSignal === contextSignal
      ? runSignal
      : AbortSignal.any([runSignal, contextSignal]);
  }
  return runSignal ?? contextSignal;
}

/** Exposes `effectiveSignal` as `ctx.signal` without mutating `ctx`. */
function _createContextWithSignal(
  options: Readonly<{
    ctx: ExtensionContext;
    effectiveSignal: AbortSignal | undefined;
  }>,
): ExtensionContext {
  const { ctx, effectiveSignal } = options;
  if (effectiveSignal === undefined) {
    return ctx;
  }
  return new Proxy(ctx, {
    get(target, property) {
      if (property === "signal") {
        return effectiveSignal;
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Validates phase, attempt, selection, and ledger scope consistency. */
function _validatePassInputs(
  options: Readonly<PassOptions>,
): string | undefined {
  if (options.phase === "baseline" && options.attempt !== 0) {
    return "Baseline check pass requires attempt 0.";
  }
  if (
    options.phase === "completion" &&
    (!Number.isSafeInteger(options.attempt) || options.attempt < 1)
  ) {
    return "Completion check pass requires a positive integer attempt.";
  }
  if (
    options.run.selection.kind !== "declared" ||
    options.run.selection.checks.length === 0
  ) {
    return "Check pass requires a non-empty declared check selection.";
  }
  const ledgerRef = options.ledger.ref;
  if (
    options.run.workspace.cwd !== ledgerRef.workspace.cwd ||
    options.run.selection.declarationDigest !==
      ledgerRef.selection.declarationDigest ||
    options.run.checkpoint.tree.runId !== ledgerRef.checkpoint.tree.runId
  ) {
    return "Check pass run metadata does not match open ledger reference.";
  }
  return undefined;
}

/** Builds the immutable runner context for one `runChecks` pass. */
function _createPassRunnerContext(
  options: Readonly<PassOptions>,
): PassRunnerContext {
  const effectiveSignal = _combineAbortSignals({
    runSignal: options.signal,
    contextSignal: _readContextSignal(options.ctx),
  });
  return {
    options,
    effectiveSignal,
    authContext: _createContextWithSignal({
      ctx: options.ctx,
      effectiveSignal,
    }),
    authorizeFunction: options.authorize ?? authorize,
    createBashToolFunction: options.createBashTool ?? createBashTool,
    checkShell: createShell(options.retainSpill, { trackRetainedSpills: true }),
    declaredCommands: options.run.selection.checks.map((check) => {
      return check.command;
    }),
    now:
      options.now ??
      (() => {
        return performance.now();
      }),
    wallClock:
      options.wallClock ??
      (() => {
        return new Date();
      }),
    generateCallId:
      options.generateCallId ??
      (() => {
        return `magpie-check-${randomUUID()}`;
      }),
  };
}

/** Builds an incomplete `Pass` payload with consistent phase and attempt. */
function _buildIncompletePass(
  options: Readonly<IncompletePassBuildOptions>,
): Pass {
  return {
    complete: false,
    phase: options.runner.options.phase,
    attempt: options.runner.options.attempt,
    reason: options.reason,
    failureKind: options.failureKind,
    results: options.state.results,
  };
}

/** Finalizes pass completion after re-verifying spills and liveness. */
async function _finalizePassOutcome(
  options: Readonly<{ runner: PassRunnerContext; state: PassLoopState }>,
): Promise<Pass> {
  const { runner, state } = options;
  if (state.failure !== undefined) {
    return _buildIncompletePass({ runner, state, ...state.failure });
  }
  const spillsIntact = await verifyRetainedSpillPaths({
    run: runner.options.run,
    results: state.results,
  });
  if (!spillsIntact) {
    return _buildIncompletePass({
      runner,
      state,
      reason: "Retained check output spill is missing or invalid.",
      failureKind: "spill-lost",
    });
  }
  const finalAdmission = await checkLiveAndCwd(runner);
  if (!finalAdmission.ok) {
    return _buildIncompletePass({ runner, state, ...finalAdmission });
  }
  const expectedCount = runner.options.run.selection.checks.length;
  if (
    state.passDigest === undefined ||
    state.results.length !== expectedCount
  ) {
    return _buildIncompletePass({
      runner,
      state,
      reason: "Check pass completed without verifying all declared checks.",
      failureKind: "execution-error",
    });
  }
  return {
    complete: true,
    phase: runner.options.phase,
    attempt: runner.options.attempt,
    digest: state.passDigest,
    results: state.results,
  };
}

/**
 * Executes all caller-declared checks serially in declaration order through
 * safety authorization, target revalidation, budget-clamped timeouts, and
 * pi's `createBashTool(cwd).execute`, recording every result in the ledger.
 *
 * Returns a complete pass only when every check yields an ordinary exit on
 * one identical workspace tree digest with intact spill and ledger evidence.
 */
export async function runChecks(options: Readonly<PassOptions>): Promise<Pass> {
  const inputError = _validatePassInputs(options);
  if (inputError !== undefined) {
    return {
      complete: false,
      phase: options.phase,
      attempt: options.attempt,
      reason: inputError,
      failureKind: "execution-error",
      results: [],
    };
  }
  const runner = _createPassRunnerContext(options);
  const state: PassLoopState = {
    passDigest: undefined,
    results: [],
    failure: undefined,
  };
  await options.run.selection.checks.reduce<Promise<void>>(
    (previous, check) => {
      return previous.then(() => {
        return runOneCheck({ runner, state, check });
      });
    },
    Promise.resolve(),
  );
  return _finalizePassOutcome({ runner, state });
}
