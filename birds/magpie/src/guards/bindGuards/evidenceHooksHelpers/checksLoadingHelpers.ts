import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BuildGuardRuntime } from "../../../delivery/buildChild/buildChild.types.ts";
import {
  MAGPIE_CHECKS_FIX_EXAMPLE,
  MAX_LEDGER_CHECKS,
  createSelectionFromChecks,
  parseChecks,
  type Selection,
} from "../../evidence/declarations/declarationsHelpers.ts";
import type {
  EvidenceRun,
  Ledger,
} from "../../evidence/ledger/ledgerHelpers.ts";
import type {
  CheckPhase,
  CheckResult,
} from "../../evidence/recordsHelpers/recordsHelpers.ts";
import type { PassOptions } from "../../evidence/runChecks/runChecks.ts";
import { isPlainRecord } from "../../shell/footerHelpers.ts";
import type { LoadedChecksBinding, Run } from "../bindGuards.types.ts";
import { buildResumeFix } from "../buildHooksHelpers.ts";
import { abortContextSafely } from "../createRun/runTimerHelpers.ts";
import {
  isRunAborted,
  isRunOwnedActive,
  stopIfWallExpired,
  verifyLiveRunCwd,
} from "../evidenceEligibilityHelpers.ts";
import {
  isSessionActiveAndUnblocked,
  type GuardController,
} from "../guardContextHelpers.ts";

/** Standard fix guidance shown when launch check loading fails. */
export const INVALID_CHECK_LOAD_FIX = `Pass a JSON array of 1 to 8 checks, for example: ${MAGPIE_CHECKS_FIX_EXAMPLE}`;

/** Narrowed declared check selection used by baseline and completion hooks. */
export type DeclaredSelection = Extract<Selection, { kind: "declared" }>;

/** Inputs for assembling shared `PassOptions` for baseline or completion. */
export type BuildPassOptionsInput = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  evidenceRun: EvidenceRun;
  ledger: Ledger;
  phase: CheckPhase;
  attempt: number;
  ctx: ExtensionContext;
};

/** Options for recording a startup failure and aborting before model work. */
export type AbortStartupFailureOptions = {
  controller: GuardController;
  run: Run;
  reason: string;
  fix?: string;
  isInvalidDeclaration: boolean;
};

/** Options for recording a baseline failure and aborting before model work. */
export type AbortBaselineFailureOptions = {
  controller: GuardController;
  run: Run;
  reason: string;
  results: readonly CheckResult[];
};

/** Builds a frozen invalid `LoadedChecksBinding` without echoing input. */
function _createInvalidLoadedBinding(
  options: Readonly<{ reason: string; fix?: string }>,
): LoadedChecksBinding {
  const { reason, fix = INVALID_CHECK_LOAD_FIX } = options;
  return {
    selection: Object.freeze({
      kind: "invalid" as const,
      reason,
      fix,
    }),
    launchCwd: "",
    canonicalLaunchCwd: undefined,
    launchCwdError: undefined,
  };
}

/** Validates an untrusted `Selection` object returned by `readChecks`. */
function _validateReadSelection(rawSelection: unknown): Selection | undefined {
  if (!isPlainRecord(rawSelection)) {
    return undefined;
  }
  const kind = rawSelection["kind"];
  if (kind === "omitted") {
    return Object.freeze({ kind: "omitted" as const });
  }
  if (kind === "invalid") {
    const rawReason = rawSelection["reason"];
    const rawFix = rawSelection["fix"];
    return Object.freeze({
      kind: "invalid" as const,
      reason:
        typeof rawReason === "string" && rawReason.trim() !== ""
          ? rawReason
          : "Declared checks are invalid.",
      fix:
        typeof rawFix === "string" && rawFix.trim() !== ""
          ? rawFix
          : INVALID_CHECK_LOAD_FIX,
    });
  }
  if (kind !== "declared") {
    return undefined;
  }
  const checks = rawSelection["checks"];
  const declarationDigest = rawSelection["declarationDigest"];
  if (!Array.isArray(checks) || typeof declarationDigest !== "string") {
    return undefined;
  }
  const reparsed = parseChecks(JSON.stringify(checks));
  return reparsed.kind === "declared" &&
    reparsed.declarationDigest === declarationDigest
    ? reparsed
    : undefined;
}

/** Canonicalizes a validated declared check selection's `launchCwd`. */
async function _canonicalizeDeclaredBinding(
  options: Readonly<{
    controller: GuardController;
    selection: DeclaredSelection;
    launchCwd: string;
  }>,
): Promise<LoadedChecksBinding> {
  const { controller, selection, launchCwd } = options;
  if (launchCwd.trim() === "" || launchCwd.includes("\0")) {
    return {
      selection,
      launchCwd,
      canonicalLaunchCwd: undefined,
      launchCwdError:
        "Launch working directory is unavailable for declared checks.",
    };
  }
  try {
    const canonicalLaunchCwd = await controller.resolveRealCwdFn(launchCwd);
    return {
      selection,
      launchCwd,
      canonicalLaunchCwd,
      launchCwdError: undefined,
    };
  } catch {
    return {
      selection,
      launchCwd,
      canonicalLaunchCwd: undefined,
      launchCwdError:
        "Launch working directory could not be resolved for declared checks.",
    };
  }
}

type RawChecksReadResult =
  | { ok: false; binding: LoadedChecksBinding }
  | { ok: true; selection: Selection | undefined; launchCwd: string };

/** Reads the raw `readChecks` payload and validates its outer shape. */
async function _readRawChecksPayload(
  readChecks: () => Promise<{ selection: Selection; launchCwd: string }>,
): Promise<RawChecksReadResult> {
  try {
    const loaded: unknown = await readChecks();
    if (!isPlainRecord(loaded)) {
      return {
        ok: false,
        binding: _createInvalidLoadedBinding({
          reason: "Declared checks reader failed.",
        }),
      };
    }
    const rawLaunchCwd = loaded["launchCwd"];
    return {
      ok: true,
      selection: _validateReadSelection(loaded["selection"]),
      launchCwd: typeof rawLaunchCwd === "string" ? rawLaunchCwd : "",
    };
  } catch {
    return {
      ok: false,
      binding: _createInvalidLoadedBinding({
        reason: "Failed to read declared checks.",
      }),
    };
  }
}

/** Creates a binding for a selection that needs no launch cwd. */
function _createUndeclaredBinding(
  options: Readonly<{ selection: Selection; launchCwd: string }>,
): LoadedChecksBinding {
  return {
    ...options,
    canonicalLaunchCwd: undefined,
    launchCwdError: undefined,
  };
}

/** Begins the active run's build step and loads the checks it names. */
async function _loadBuildStepChecks(
  options: Readonly<{
    controller: GuardController;
    build: BuildGuardRuntime;
  }>,
): Promise<LoadedChecksBinding> {
  const { controller, build } = options;
  const run = controller.activeRun;
  try {
    if (run === undefined) {
      throw new Error("There is no active run for the build step.");
    }
    const { checks } = await build.beginStep(run);
    const { launchCwd } = build;
    const selection: Selection =
      checks.length === 0
        ? Object.freeze({ kind: "omitted" as const })
        : createSelectionFromChecks({ checks, maxChecks: MAX_LEDGER_CHECKS });
    return selection.kind === "declared"
      ? await _canonicalizeDeclaredBinding({ controller, selection, launchCwd })
      : _createUndeclaredBinding({ selection, launchCwd });
  } catch (error: unknown) {
    return _createInvalidLoadedBinding({
      reason:
        error instanceof Error
          ? error.message
          : "The build step could not be read.",
      fix: buildResumeFix(build),
    });
  }
}

/** Reads and validates checks once, converting failures to invalid. */
async function _readAndValidateChecks(
  controller: GuardController,
): Promise<LoadedChecksBinding> {
  const { build } = controller.toolContext;
  if (build !== undefined) {
    return _loadBuildStepChecks({ controller, build });
  }
  const readChecks = controller.options.readChecks;
  if (readChecks === undefined) {
    return _createUndeclaredBinding({
      selection: Object.freeze({ kind: "omitted" as const }),
      launchCwd: "",
    });
  }
  const loadedResult = await _readRawChecksPayload(readChecks);
  if (!loadedResult.ok) {
    return loadedResult.binding;
  }
  if (loadedResult.selection === undefined) {
    return _createInvalidLoadedBinding({
      reason: "Declared checks selection is invalid.",
    });
  }
  if (loadedResult.selection.kind !== "declared") {
    return _createUndeclaredBinding({
      selection: loadedResult.selection,
      launchCwd: loadedResult.launchCwd,
    });
  }
  return _canonicalizeDeclaredBinding({
    controller,
    selection: loadedResult.selection,
    launchCwd: loadedResult.launchCwd,
  });
}

/**
 * Ensures checks are loaded once: per controller binding for `readChecks`, and
 * per run for a build step.
 *
 * Shared by session start, baseline initialization, and run settlement.
 */
export function ensureChecksLoaded(
  controller: GuardController,
): Promise<LoadedChecksBinding> {
  if (controller.checksLoadPromise !== undefined) {
    return controller.checksLoadPromise;
  }
  const loadPromise = _readAndValidateChecks(controller).then((binding) => {
    // A newer build run may have replaced this load while it was pending.
    if (controller.checksLoadPromise === loadPromise) {
      controller.checksBinding = binding;
    }
    return binding;
  });
  controller.checksLoadPromise = loadPromise;
  return loadPromise;
}

/**
 * Combines session, run-owned, and optional context abort signals.
 *
 * Shared by baseline and completion check passes.
 */
export function makeCheckSignalFromRun(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    ctx: ExtensionContext | undefined;
  }>,
): AbortSignal {
  const contextSignal = (() => {
    try {
      return options.ctx?.signal;
    } catch {
      return undefined;
    }
  })();
  const signals = [
    options.controller.options.session.signal,
    options.run.getEvidenceSignal(),
    contextSignal,
  ].filter((signal): signal is AbortSignal => {
    return signal !== undefined;
  });
  return AbortSignal.any(signals);
}

/**
 * Builds shared `PassOptions` with consolidated live cwd and liveness gates.
 *
 * Called for both baseline attempt 0 and completion check passes.
 */
export function makePassOptionsFromContext(
  options: Readonly<BuildPassOptionsInput>,
): PassOptions {
  const { controller, run, binding, evidenceRun, ledger, phase, attempt, ctx } =
    options;
  return {
    run: evidenceRun,
    ledger,
    phase,
    attempt,
    ctx,
    signal: makeCheckSignalFromRun({ controller, run, ctx }),
    authorize: controller.toolContext.authorizeFn,
    remainingMs: () => {
      return run.remainingMs();
    },
    isCurrent: () => {
      return isRunOwnedActive({ controller, run });
    },
    isHealthy: () => {
      return isSessionActiveAndUnblocked(controller);
    },
    isStopped: () => {
      return run.getStopReason() !== undefined;
    },
    verifyCwd: async () => {
      const cwdCheck = await verifyLiveRunCwd({
        controller,
        run,
        binding,
        expectedWorkspaceCwd: evidenceRun.workspace.cwd,
      });
      if (!cwdCheck.ok && isRunOwnedActive({ controller, run })) {
        run.evidence.cwdDriftFailure = cwdCheck.reason;
      }
      return cwdCheck.ok
        ? { ok: true }
        : { ok: false, reason: cwdCheck.reason };
    },
    createBashTool: controller.options.createBashToolFn,
    now: controller.options.now,
    wallClock: controller.wallClock,
  };
}

/**
 * Records a startup failure on `run` and aborts before model work.
 *
 * Called when launch checks are invalid or cwd drifts before baseline capture.
 */
export function abortRunForStartupFailure(
  options: Readonly<AbortStartupFailureOptions>,
): void {
  const { controller, run, reason, fix, isInvalidDeclaration } = options;
  if (!isRunOwnedActive({ controller, run })) {
    return;
  }
  run.evidence.startupFailure = { reason, fix, isInvalidDeclaration };
  abortContextSafely(run.getContext());
}

/**
 * Records a baseline failure on `run` and aborts before model work.
 *
 * Called when workspace setup, checkpointing, ledger open, or baseline fails.
 */
export function abortRunForBaselineFailure(
  options: Readonly<AbortBaselineFailureOptions>,
): void {
  const { controller, run, reason, results } = options;
  if (!isRunOwnedActive({ controller, run })) {
    return;
  }
  run.evidence.baselineFailure = {
    reason,
    results: [...results],
    wasAlreadyAborted: isRunAborted(run),
  };
  if (stopIfWallExpired({ controller, run })) {
    return;
  }
  abortContextSafely(run.getContext());
}
