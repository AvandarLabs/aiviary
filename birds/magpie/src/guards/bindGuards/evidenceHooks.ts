import type {
  AgentBeforeSettleEvent,
  AgentBeforeSettleEventResult,
  AgentSettledEvent,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { onBeforeSettle } from "../evidence/completion.ts";
import {
  MAGPIE_CHECKS_FIX_EXAMPLE,
  parseChecks,
  type Selection,
} from "../evidence/declarations.ts";
import type { EvidenceRun, Ledger } from "../evidence/ledger.ts";
import {
  isKnownTreeDigest,
  type CheckPhase,
  type CheckResult,
} from "../evidence/records.ts";
import type { Pass, PassOptions } from "../evidence/runChecks.ts";
import type { Workspace } from "../safety/safety.types.ts";
import type { LoadedChecksBinding, Run, Verdict } from "./bindGuards.types.ts";
import { abortContextSafely } from "./createRun/runTimerHelpers.ts";
import {
  ALIEN_CWD_REASON,
  checkLiveRunGate,
  isRunLiveForEvidence,
  isRunOwned,
  isRunOwnedActive,
  stopIfWallExpired,
  verifyLiveRunCwd,
} from "./evidenceEligibilityHelpers.ts";
import {
  buildTargetFinalizationPlan,
  finishAndValidateEnd,
  isCheckReportSuppressed,
  settleDeclaredChecksRun,
  type PreSettleTarget,
} from "./evidenceSettleHelpers.ts";
import {
  hasPendingContextMessages,
  isSessionActiveAndUnblocked,
  type GuardController,
} from "./guardContextHelpers.ts";

const _INVALID_LOAD_FIX = `Pass a JSON array of 1 to 8 checks, for example: ${MAGPIE_CHECKS_FIX_EXAMPLE}`;

type DeclaredSelection = Extract<Selection, { kind: "declared" }>;

type BuildPassOptionsInput = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  evidenceRun: EvidenceRun;
  ledger: Ledger;
  phase: CheckPhase;
  attempt: number;
  ctx: ExtensionContext;
};

type AbortStartupFailureOptions = {
  controller: GuardController;
  run: Run;
  reason: string;
  fix?: string;
  isInvalidDeclaration: boolean;
};

type AbortBaselineFailureOptions = {
  controller: GuardController;
  run: Run;
  reason: string;
  results: readonly CheckResult[];
};

type BaselineGateOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  expectedWorkspaceCwd?: string;
};

type DeclaredBaselineStepOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  selection: DeclaredSelection;
};

type OpenLedgerBaselineOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  evidenceRun: EvidenceRun;
};

type CaptureBaselineCheckpointOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  workspace: Workspace;
};

type ApplyBaselinePassResultOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  evidenceRun: EvidenceRun;
  pass: Pass;
};

type BlockedCompletionPassOptions = {
  attempt: number;
  failureKind: "denied" | "aborted" | "timeout" | "execution-error";
  reason: string;
  results?: readonly CheckResult[];
};

type CheckCompletionGateOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  evidenceRun: EvidenceRun;
  ctx: ExtensionContext;
  attempt: number;
  phaseLabel: "before" | "during";
  results?: readonly CheckResult[];
};

type RecordPreSettleFailureOptions = {
  run: Run;
  target: Readonly<PreSettleTarget>;
  endWritten: boolean;
  reason: string;
  observedDigest: string;
};

type RunCompletionPassOptions = {
  controller: GuardController;
  run: Run;
  ctx: ExtensionContext;
  attempt: number;
};

type PreSettleFinalizationOptions = {
  controller: GuardController;
  run: Run;
  ctx: ExtensionContext;
  binding: Readonly<LoadedChecksBinding>;
  selection: DeclaredSelection;
  target: PreSettleTarget;
};

type SettleNonDeclaredOptions = {
  controller: GuardController;
  run: Run;
  event: AgentSettledEvent;
  selection: Selection;
};

/** Builds a frozen invalid `LoadedChecksBinding` without echoing input. */
function _createInvalidLoadedBinding(reason: string): LoadedChecksBinding {
  return {
    selection: Object.freeze({
      kind: "invalid" as const,
      reason,
      fix: _INVALID_LOAD_FIX,
    }),
    launchCwd: "",
    canonicalLaunchCwd: undefined,
    launchCwdError: undefined,
  };
}

/** Validates an untrusted `Selection` object returned by `readChecks`. */
function _validateReadSelection(rawSelection: unknown): Selection | undefined {
  if (typeof rawSelection !== "object" || rawSelection === null) {
    return undefined;
  }
  const candidate = rawSelection as Partial<Selection>;
  if (candidate.kind === "omitted") {
    return Object.freeze({ kind: "omitted" as const });
  }
  if (candidate.kind === "invalid") {
    const invalid = rawSelection as { reason?: unknown; fix?: unknown };
    return Object.freeze({
      kind: "invalid" as const,
      reason:
        typeof invalid.reason === "string" && invalid.reason.trim() !== ""
          ? invalid.reason
          : "Declared checks are invalid.",
      fix:
        typeof invalid.fix === "string" && invalid.fix.trim() !== ""
          ? invalid.fix
          : _INVALID_LOAD_FIX,
    });
  }
  if (candidate.kind !== "declared") {
    return undefined;
  }
  const declared = rawSelection as {
    checks?: unknown;
    declarationDigest?: unknown;
  };
  if (
    !Array.isArray(declared.checks) ||
    typeof declared.declarationDigest !== "string"
  ) {
    return undefined;
  }
  const reparsed = parseChecks(JSON.stringify(declared.checks));
  return reparsed.kind === "declared" &&
    reparsed.declarationDigest === declared.declarationDigest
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

/** Reads and validates `readChecks` once, converting failures to invalid. */
async function _readAndValidateChecks(
  controller: GuardController,
): Promise<LoadedChecksBinding> {
  const readChecks = controller.options.readChecks;
  if (readChecks === undefined) {
    return {
      selection: Object.freeze({ kind: "omitted" as const }),
      launchCwd: "",
      canonicalLaunchCwd: undefined,
      launchCwdError: undefined,
    };
  }
  let selection: Selection | undefined;
  let launchCwd = "";
  try {
    const loaded: unknown = await readChecks();
    if (typeof loaded !== "object" || loaded === null) {
      return _createInvalidLoadedBinding("Declared checks reader failed.");
    }
    const rawRecord = loaded as { selection?: unknown; launchCwd?: unknown };
    selection = _validateReadSelection(rawRecord.selection);
    launchCwd =
      typeof rawRecord.launchCwd === "string" ? rawRecord.launchCwd : "";
  } catch {
    return _createInvalidLoadedBinding("Failed to read declared checks.");
  }
  if (selection === undefined) {
    return _createInvalidLoadedBinding("Declared checks selection is invalid.");
  }
  if (selection.kind !== "declared") {
    return {
      selection,
      launchCwd,
      canonicalLaunchCwd: undefined,
      launchCwdError: undefined,
    };
  }
  return _canonicalizeDeclaredBinding({ controller, selection, launchCwd });
}

/** Ensures `readChecks` is awaited once per controller binding. */
export function ensureChecksLoaded(
  controller: GuardController,
): Promise<LoadedChecksBinding> {
  if (controller.checksLoadPromise === undefined) {
    controller.checksLoadPromise = _readAndValidateChecks(controller).then(
      (binding) => {
        controller.checksBinding = binding;
        return binding;
      },
    );
  }
  return controller.checksLoadPromise;
}

/** Combines session, run-owned, and optional context abort signals. */
function _buildCheckSignal(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    ctx: ExtensionContext | undefined;
  }>,
): AbortSignal {
  const signals: AbortSignal[] = [
    options.controller.options.session.signal,
    options.run.getEvidenceSignal(),
  ];
  try {
    if (options.ctx?.signal !== undefined) {
      signals.push(options.ctx.signal);
    }
  } catch {
    // Ignore stale context signal getter failures.
  }
  return AbortSignal.any(signals);
}

/** Builds shared `PassOptions` with consolidated live cwd and liveness. */
function _buildPassOptions(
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
    signal: _buildCheckSignal({ controller, run, ctx }),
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

/** Records a startup failure on `run` and aborts before model work. */
function _abortRunForStartupFailure(
  options: Readonly<AbortStartupFailureOptions>,
): void {
  const { controller, run, reason, fix, isInvalidDeclaration } = options;
  if (!isRunOwnedActive({ controller, run })) {
    return;
  }
  run.evidence.startupFailure = { reason, fix, isInvalidDeclaration };
  abortContextSafely(run.getContext());
}

/** Records a baseline failure on `run` and aborts before model work. */
function _abortRunForBaselineFailure(
  options: Readonly<AbortBaselineFailureOptions>,
): void {
  const { controller, run, reason, results } = options;
  if (!isRunOwnedActive({ controller, run })) {
    return;
  }
  run.evidence.baselineFailure = { reason, results: [...results] };
  if (stopIfWallExpired({ controller, run })) {
    return;
  }
  abortContextSafely(run.getContext());
}

/** Rechecks ownership, liveness, budget, and live canonical `ctx.cwd`. */
async function _recheckBaselineGate(
  options: Readonly<BaselineGateOptions>,
): Promise<boolean> {
  const { controller, run, binding, expectedWorkspaceCwd } = options;
  const gate = await checkLiveRunGate({
    controller,
    run,
    binding,
    expectedWorkspaceCwd,
    stopOnWallExpiry: true,
  });
  if (gate.ok) {
    return true;
  }
  if (gate.kind === "cwd-drift") {
    run.evidence.cwdDriftFailure = gate.reason;
    _abortRunForStartupFailure({
      controller,
      run,
      reason: gate.reason,
      isInvalidDeclaration: false,
    });
  }
  return false;
}

/** Resolves and verifies the run workspace against canonical `launchCwd`. */
async function _ensureBaselineWorkspace(
  options: Readonly<BaselineGateOptions>,
): Promise<Workspace | undefined> {
  const { controller, run, binding } = options;
  const packageDir = controller.toolContext.packageDir;
  if (packageDir === undefined || packageDir === "") {
    _abortRunForBaselineFailure({
      controller,
      run,
      reason: "Magpie isolated launch layout is unavailable for checks.",
      results: [],
    });
    return undefined;
  }
  const workspaceResult = await run.ensureWorkspace({
    packageDir,
    createWorkspaceFn: controller.toolContext.createWorkspaceFn,
  });
  if (!isRunLiveForEvidence({ controller, run, stopOnWallExpiry: true })) {
    return undefined;
  }
  if (!workspaceResult.ok) {
    _abortRunForBaselineFailure({
      controller,
      run,
      reason: workspaceResult.reason,
      results: [],
    });
    return undefined;
  }
  if (workspaceResult.workspace.cwd !== binding.canonicalLaunchCwd) {
    run.evidence.cwdDriftFailure = ALIEN_CWD_REASON;
    _abortRunForStartupFailure({
      controller,
      run,
      reason: ALIEN_CWD_REASON,
      isInvalidDeclaration: false,
    });
    return undefined;
  }
  return workspaceResult.workspace;
}

/** Captures the baseline checkpoint and verifies live cwd around it. */
async function _captureBaselineCheckpoint(
  options: Readonly<CaptureBaselineCheckpointOptions>,
): Promise<EvidenceRun["checkpoint"] | undefined> {
  const { controller, run, binding, workspace } = options;
  const checkpointResult = await run.ensureCheckpoint({
    workspace,
    captureFn: controller.toolContext.captureFn,
  });
  if (!isRunLiveForEvidence({ controller, run, stopOnWallExpiry: true })) {
    return undefined;
  }
  if (!checkpointResult.ok) {
    _abortRunForBaselineFailure({
      controller,
      run,
      reason: checkpointResult.reason,
      results: [],
    });
    return undefined;
  }
  const gateOk = await _recheckBaselineGate({
    controller,
    run,
    binding,
    expectedWorkspaceCwd: workspace.cwd,
  });
  return gateOk ? checkpointResult.checkpoint : undefined;
}

/** Captures the shared baseline checkpoint and builds `EvidenceRun`. */
async function _prepareBaselineEvidenceRun(
  options: Readonly<DeclaredBaselineStepOptions>,
): Promise<EvidenceRun | undefined> {
  const { controller, run, binding, selection } = options;
  const workspace = await _ensureBaselineWorkspace({
    controller,
    run,
    binding,
  });
  if (
    workspace === undefined ||
    !(await _recheckBaselineGate({
      controller,
      run,
      binding,
      expectedWorkspaceCwd: workspace.cwd,
    }))
  ) {
    return undefined;
  }
  const checkpoint = await _captureBaselineCheckpoint({
    controller,
    run,
    binding,
    workspace,
  });
  return checkpoint === undefined
    ? undefined
    : {
        selection,
        workspace,
        checkpoint,
        startedAt: run.getStartedAt(),
      };
}

/** Opens the private run ledger and closes it immediately if run died. */
async function _openRunLedger(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    evidenceRun: EvidenceRun;
  }>,
): Promise<Ledger | undefined> {
  const { controller, run, evidenceRun } = options;
  let ledger: Ledger;
  try {
    ledger = await controller.openLedgerFn(evidenceRun);
  } catch {
    _abortRunForBaselineFailure({
      controller,
      run,
      reason: "Failed to open private evidence ledger before baseline checks.",
      results: [],
    });
    return undefined;
  }
  run.evidence.ledger = ledger;
  if (
    !isRunOwnedActive({ controller, run }) ||
    !isSessionActiveAndUnblocked(controller)
  ) {
    await run.closeLedgerOnce();
    return undefined;
  }
  run.evidence.evidenceRun = evidenceRun;
  return isRunLiveForEvidence({ controller, run, stopOnWallExpiry: true })
    ? ledger
    : undefined;
}

/** Validates live gate before accepting baseline or recording its failure. */
async function _applyBaselinePassResult(
  options: Readonly<ApplyBaselinePassResultOptions>,
): Promise<void> {
  const { controller, run, binding, evidenceRun, pass } = options;
  if (!isRunOwnedActive({ controller, run })) {
    return;
  }
  if (pass.complete) {
    const gatePassed = await _recheckBaselineGate({
      controller,
      run,
      binding,
      expectedWorkspaceCwd: evidenceRun.workspace.cwd,
    });
    if (gatePassed) {
      run.evidence.completion.baselineComplete = true;
    }
    return;
  }
  _abortRunForBaselineFailure({
    controller,
    run,
    reason: pass.reason,
    results: pass.results,
  });
}

/** Runs baseline attempt 0 on an opened ledger and updates run state. */
async function _openLedgerAndRunBaseline(
  options: Readonly<OpenLedgerBaselineOptions>,
): Promise<void> {
  const { controller, run, binding, evidenceRun } = options;
  const ledger = await _openRunLedger({ controller, run, evidenceRun });
  if (
    ledger === undefined ||
    !(await _recheckBaselineGate({
      controller,
      run,
      binding,
      expectedWorkspaceCwd: evidenceRun.workspace.cwd,
    }))
  ) {
    return;
  }
  const ctx = run.getContext();
  if (ctx === undefined) {
    _abortRunForBaselineFailure({
      controller,
      run,
      reason: "Execution context became unavailable before baseline checks.",
      results: [],
    });
    return;
  }
  const pass = await controller.runChecksFn(
    _buildPassOptions({
      controller,
      run,
      binding,
      evidenceRun,
      ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
    }),
  );
  await _applyBaselinePassResult({
    controller,
    run,
    binding,
    evidenceRun,
    pass,
  });
}

/** Runs the one-time startup validation and baseline pass for `run`. */
async function _runStartupBaseline(
  options: Readonly<{ controller: GuardController; run: Run }>,
): Promise<void> {
  const { controller, run } = options;
  const binding = await ensureChecksLoaded(controller);
  if (
    !isRunOwnedActive({ controller, run }) ||
    !isSessionActiveAndUnblocked(controller)
  ) {
    return;
  }
  run.evidence.selection = binding.selection;
  run.evidence.launchCwd = binding.canonicalLaunchCwd ?? binding.launchCwd;
  if (binding.selection.kind === "omitted") {
    return;
  }
  if (binding.selection.kind === "invalid") {
    _abortRunForStartupFailure({
      controller,
      run,
      reason: binding.selection.reason,
      fix: binding.selection.fix,
      isInvalidDeclaration: true,
    });
    return;
  }
  if (!(await _recheckBaselineGate({ controller, run, binding }))) {
    return;
  }
  const evidenceRun = await _prepareBaselineEvidenceRun({
    controller,
    run,
    binding,
    selection: binding.selection,
  });
  if (evidenceRun !== undefined) {
    await _openLedgerAndRunBaseline({ controller, run, binding, evidenceRun });
  }
}

/** Rechecks prior failures and live cwd before handing control back to pi. */
async function _recheckStartAfterBaseline(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    isInitialStart: boolean;
  }>,
): Promise<void> {
  const { controller, run, isInitialStart } = options;
  if (
    !isRunOwnedActive({ controller, run }) ||
    !isSessionActiveAndUnblocked(controller)
  ) {
    return;
  }
  if (
    run.evidence.startupFailure !== undefined ||
    run.evidence.baselineFailure !== undefined ||
    run.evidence.cwdDriftFailure !== undefined
  ) {
    if (!isInitialStart) {
      abortContextSafely(run.getContext());
    }
    return;
  }
  const binding = controller.checksBinding;
  if (binding === undefined || binding.selection.kind !== "declared") {
    return;
  }
  const gate = await checkLiveRunGate({
    controller,
    run,
    binding,
    expectedWorkspaceCwd: run.evidence.evidenceRun?.workspace.cwd,
    stopOnWallExpiry: true,
  });
  if (gate.ok || gate.kind !== "cwd-drift") {
    return;
  }
  run.evidence.cwdDriftFailure = gate.reason;
  run.evidence.completion.baselineComplete = false;
  run.evidence.completion.candidate = undefined;
  abortContextSafely(run.getContext());
}

/** Builds an incomplete completion pass without executing checks. */
function _makeBlockedCompletionPass(
  options: Readonly<BlockedCompletionPassOptions>,
): Pass {
  return {
    complete: false,
    phase: "completion",
    attempt: options.attempt,
    failureKind: options.failureKind,
    reason: options.reason,
    results: [...(options.results ?? [])],
  };
}

/** Evaluates live gate around completion `runChecks`, blocking on failure. */
async function _checkCompletionGateOrBlock(
  options: Readonly<CheckCompletionGateOptions>,
): Promise<Pass | undefined> {
  const { controller, run, binding, evidenceRun, ctx, attempt } = options;
  const gate = await checkLiveRunGate({
    controller,
    run,
    binding,
    expectedWorkspaceCwd: evidenceRun.workspace.cwd,
    ctx,
    stopOnWallExpiry: true,
  });
  if (gate.ok) {
    return undefined;
  }
  if (gate.kind === "cwd-drift") {
    run.evidence.cwdDriftFailure = gate.reason;
    return _makeBlockedCompletionPass({
      attempt,
      failureKind: "denied",
      reason: gate.reason,
      results: options.results,
    });
  }
  return _makeBlockedCompletionPass({
    attempt,
    failureKind: run.remainingMs() <= 0 ? "timeout" : "aborted",
    reason: `Run became ineligible ${options.phaseLabel} completion checks.`,
    results: options.results,
  });
}

/** Runs one completion pass for `attempt` with pre- and post-wait cwd gates. */
async function _runCompletionCheckPass(
  options: Readonly<RunCompletionPassOptions>,
): Promise<Pass> {
  const { controller, run, ctx, attempt } = options;
  const binding = controller.checksBinding;
  const { evidenceRun, ledger } = run.evidence;
  if (
    binding?.selection.kind !== "declared" ||
    evidenceRun === undefined ||
    ledger === undefined
  ) {
    return _makeBlockedCompletionPass({
      attempt,
      failureKind: "execution-error",
      reason: "Declared check evidence state is unavailable.",
    });
  }
  const shared = { controller, run, binding, evidenceRun, ctx, attempt };
  const preBlock = await _checkCompletionGateOrBlock({
    ...shared,
    phaseLabel: "before",
  });
  if (preBlock !== undefined) {
    return preBlock;
  }
  const pass = await controller.runChecksFn(
    _buildPassOptions({ ...shared, ledger, phase: "completion" }),
  );
  if (pass.results.length > 0) {
    run.evidence.lastRecordedCompletionAttempt = attempt;
  }
  if (!pass.complete) {
    return pass;
  }
  return (
    (await _checkCompletionGateOrBlock({
      ...shared,
      phaseLabel: "during",
      results: pass.results,
    })) ?? pass
  );
}

/** Extracts the provisional green or exhausted-red target after completion. */
function _getPreSettleTarget(run: Run): PreSettleTarget | undefined {
  const { evidenceRun, ledger, completion } = run.evidence;
  if (evidenceRun === undefined || ledger === undefined) {
    return undefined;
  }
  if (completion.candidate !== undefined) {
    return {
      kind: "verified",
      attempt: completion.candidate.attempt,
      expectedDigest: completion.candidate.digest,
      candidate: completion.candidate,
      evidenceRun,
      ledger,
    };
  }
  if (completion.terminalFailure?.kind === "failed") {
    return {
      kind: "failed",
      attempt: completion.terminalFailure.attempt,
      expectedDigest: completion.terminalFailure.digest,
      failure: completion.terminalFailure,
      evidenceRun,
      ledger,
    };
  }
  return undefined;
}

/** Extracts check results associated with a pre-settlement target. */
function _getTargetResults(target: Readonly<PreSettleTarget>): CheckResult[] {
  return target.kind === "verified"
    ? [...target.candidate.results]
    : [...target.failure.failures];
}

/** Discards provisional boundary state if new work queued mid-verification. */
function _discardIfPendingWorkQueued(
  options: Readonly<{ run: Run; ctx: ExtensionContext }>,
): boolean {
  if (!hasPendingContextMessages(options.ctx)) {
    return false;
  }
  options.run.evidence.completion.candidate = undefined;
  options.run.evidence.completion.terminalFailure = undefined;
  options.run.evidence.provisionalFinalization = undefined;
  return true;
}

/** Records a failed `provisionalFinalization` outcome for `target`. */
function _recordPreSettleFailure(
  options: Readonly<RecordPreSettleFailureOptions>,
): void {
  options.run.evidence.provisionalFinalization = {
    status: "failed",
    kind: options.target.kind,
    attempt: options.target.attempt,
    endWritten: options.endWritten,
    reason: options.reason,
    observedDigest: options.observedDigest,
    results: _getTargetResults(options.target),
  };
}

/** Verifies live run gate during `agent_before_settle`, recording cwd drift. */
async function _verifyPreSettleGate(
  options: Readonly<PreSettleFinalizationOptions & { endWritten: boolean }>,
): Promise<boolean> {
  const { controller, run, ctx, binding, target, endWritten } = options;
  const gate = await checkLiveRunGate({
    controller,
    run,
    binding,
    expectedWorkspaceCwd: target.evidenceRun.workspace.cwd,
    ctx,
    stopOnWallExpiry: true,
  });
  if (_discardIfPendingWorkQueued({ run, ctx })) {
    if (endWritten) {
      target.ledger.invalidatePublication();
    }
    return false;
  }
  if (gate.ok) {
    return true;
  }
  if (endWritten) {
    target.ledger.invalidatePublication();
  }
  if (gate.kind === "cwd-drift") {
    run.evidence.cwdDriftFailure = gate.reason;
    _recordPreSettleFailure({
      run,
      target,
      endWritten,
      reason: gate.reason,
      observedDigest: "unknown",
    });
  }
  return false;
}

/** Performs one safe read-only tree scan for pre-settlement verification. */
async function _scanPreSettleDigest(
  options: Readonly<{
    evidenceRun: EvidenceRun;
    selection: DeclaredSelection;
  }>,
): Promise<string | undefined> {
  try {
    const rawDigest = await options.evidenceRun.checkpoint.tree.scan(
      options.selection.declarationDigest,
    );
    return isKnownTreeDigest(rawDigest) ? rawDigest : undefined;
  } catch {
    return undefined;
  }
}

/** Validates accumulated ledger integrity before the pre-settlement scan. */
async function _verifyPendingLedgerPreSettle(
  options: Readonly<PreSettleFinalizationOptions>,
): Promise<boolean> {
  const { controller, run, ctx, target } = options;
  try {
    await target.ledger.verifyPending();
    return (
      isRunLiveForEvidence({ controller, run, ctx, stopOnWallExpiry: true }) &&
      !_discardIfPendingWorkQueued({ run, ctx })
    );
  } catch {
    if (
      isRunOwnedActive({ controller, run }) &&
      !_discardIfPendingWorkQueued({ run, ctx })
    ) {
      _recordPreSettleFailure({
        run,
        target,
        endWritten: false,
        reason: "Accumulated check evidence failed integrity validation.",
        observedDigest: "unknown",
      });
    }
    return false;
  }
}

/** Persists a provisional `End` inside cancellable `agent_before_settle`. */
async function _persistProvisionalTargetEnd(
  options: Readonly<PreSettleFinalizationOptions & { finalDigest: string }>,
): Promise<void> {
  const { controller, run, ctx, selection, target, finalDigest } = options;
  const plan = buildTargetFinalizationPlan({
    controller,
    selection,
    target,
    finalDigest,
    repairs: run.evidence.completion.repairs,
  });
  const persisted = await finishAndValidateEnd({
    run,
    ledger: target.ledger,
    selection,
    end: plan.end,
  });
  if (_discardIfPendingWorkQueued({ run, ctx })) {
    target.ledger.invalidatePublication();
    return;
  }
  if (!persisted) {
    if (isRunOwnedActive({ controller, run })) {
      _recordPreSettleFailure({
        run,
        target,
        endWritten: true,
        reason: plan.failureReason,
        observedDigest: "unknown",
      });
    }
    return;
  }
  if (!(await _verifyPreSettleGate({ ...options, endWritten: true }))) {
    return;
  }
  run.evidence.provisionalFinalization = {
    status: "ready",
    kind: target.kind,
    attempt: target.attempt,
    end: plan.end,
    successVerdict: plan.successVerdict,
    failureResults: plan.failureResults,
    evidenceRun: target.evidenceRun,
    ledger: target.ledger,
  };
}

/** Runs pending verification, tree scan, and provisional End before settle. */
async function _runPreSettleFinalization(
  options: Readonly<PreSettleFinalizationOptions>,
): Promise<void> {
  const { run, selection, target } = options;
  if (!(await _verifyPreSettleGate({ ...options, endWritten: false }))) {
    return;
  }
  if (!(await _verifyPendingLedgerPreSettle(options))) {
    return;
  }
  const scannedDigest = await _scanPreSettleDigest({
    evidenceRun: target.evidenceRun,
    selection,
  });
  if (!(await _verifyPreSettleGate({ ...options, endWritten: false }))) {
    return;
  }
  if (scannedDigest === undefined) {
    _recordPreSettleFailure({
      run,
      target,
      endWritten: false,
      reason: "Final workspace tree scan failed at settlement.",
      observedDigest: "unknown",
    });
    return;
  }
  if (scannedDigest !== target.expectedDigest) {
    _recordPreSettleFailure({
      run,
      target,
      endWritten: false,
      reason: "Workspace files changed after completion checks ran.",
      observedDigest: scannedDigest,
    });
    return;
  }
  await _persistProvisionalTargetEnd({
    ...options,
    finalDigest: scannedDigest,
  });
}

/** Returns true when `run` is ready to evaluate completion checks. */
function _isReadyForBeforeSettle(
  options: Readonly<{ controller: GuardController; run: Run }>,
): boolean {
  const { controller, run } = options;
  return (
    isSessionActiveAndUnblocked(controller) &&
    isRunOwnedActive({ controller, run }) &&
    run.evidence.selection?.kind === "declared" &&
    run.evidence.startupFailure === undefined &&
    run.evidence.baselineFailure === undefined &&
    run.evidence.cwdDriftFailure === undefined &&
    run.evidence.completion.baselineComplete
  );
}

/** Settles an omitted or invalid check selection after draining work. */
function _settleNonDeclaredSelection(
  options: Readonly<SettleNonDeclaredOptions>,
): Verdict | undefined {
  const { controller, run, event, selection } = options;
  if (selection.kind === "omitted") {
    stopIfWallExpired({ controller, run, eventAborted: event.aborted });
    const snapshot = run.freeze();
    return isCheckReportSuppressed({ controller, run, event, snapshot })
      ? { kind: "suppressed" }
      : { kind: "omitted" };
  }
  if (
    selection.kind !== "invalid" &&
    run.evidence.startupFailure?.isInvalidDeclaration !== true
  ) {
    return undefined;
  }
  stopIfWallExpired({ controller, run, eventAborted: event.aborted });
  const snapshot = run.freeze();
  if (isCheckReportSuppressed({ controller, run, event, snapshot })) {
    return { kind: "suppressed" };
  }
  return {
    kind: "unverified",
    reason:
      run.evidence.startupFailure?.reason ??
      (selection.kind === "invalid"
        ? selection.reason
        : "Declared checks are invalid."),
    fix:
      run.evidence.startupFailure?.fix ??
      (selection.kind === "invalid" ? selection.fix : _INVALID_LOAD_FIX),
    isInvalidDeclaration: true,
    attempts: 0,
    repairs: 0,
    results: [],
    ledgerPath: undefined,
  };
}

/**
 * Awaits the launch check selection once on tracked `session_start`.
 *
 * Never throws through pi; failures retain an invalid selection state.
 */
export async function onSessionStartChecks(
  controller: GuardController,
): Promise<void> {
  if (controller.isDisposed || !controller.options.session.isCurrent()) {
    return;
  }
  try {
    await ensureChecksLoaded(controller);
  } catch {
    // Failures are already retained as invalid inside ensureChecksLoaded.
  }
}

/**
 * Validates launch checks and runs the memoized baseline once before work
 * on the active run's awaited `agent_start`.
 *
 * Called by `bindGuards` when `readChecks` is supplied.
 */
export async function startChecks(controller: GuardController): Promise<void> {
  try {
    if (!isSessionActiveAndUnblocked(controller)) {
      return;
    }
    const run = controller.activeRun;
    if (run === undefined || !isRunOwnedActive({ controller, run })) {
      return;
    }
    const isInitialStart = run.evidence.baselinePromise === undefined;
    if (isInitialStart) {
      run.evidence.baselinePromise = run.trackInFlight(
        _runStartupBaseline({ controller, run }),
      );
    }
    await run.evidence.baselinePromise;
    await run.trackInFlight(
      _recheckStartAfterBaseline({ controller, run, isInitialStart }),
    );
  } catch {
    const activeRun = controller.activeRun;
    if (
      activeRun !== undefined &&
      isRunOwnedActive({ controller, run: activeRun })
    ) {
      _abortRunForBaselineFailure({
        controller,
        run: activeRun,
        reason: "Baseline check initialization failed unexpectedly.",
        results: [],
      });
    }
  }
}

/** Runs tracked pre-settlement finalization when a target exists. */
async function _maybeRunPreSettleFinalization(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    ctx: ExtensionContext;
  }>,
): Promise<void> {
  const { controller, run, ctx } = options;
  const target = _getPreSettleTarget(run);
  const binding = controller.checksBinding;
  if (target === undefined || binding?.selection.kind !== "declared") {
    return;
  }
  await run.trackInFlight(
    _runPreSettleFinalization({
      controller,
      run,
      ctx,
      binding,
      selection: binding.selection,
      target,
    }),
  );
}

/**
 * Runs declared completion checks, bounded repair continuation, and
 * cancellable pre-settlement evidence/tree verification and provisional End
 * persistence at pi's `agent_before_settle` boundary, catching unexpected
 * errors as unverified.
 */
export async function onBeforeSettleChecks(
  options: Readonly<{
    controller: GuardController;
    event: AgentBeforeSettleEvent;
    ctx: ExtensionContext;
  }>,
): Promise<AgentBeforeSettleEventResult | undefined> {
  const { controller, event, ctx } = options;
  const run = controller.activeRun;
  if (run === undefined || !_isReadyForBeforeSettle({ controller, run })) {
    return undefined;
  }
  run.evidence.provisionalFinalization = undefined;
  try {
    const reply = await onBeforeSettle({
      event,
      ctx,
      run,
      state: run.evidence.completion,
      isCurrent: () => {
        return isRunOwnedActive({ controller, run });
      },
      isHealthy: () => {
        return isSessionActiveAndUnblocked(controller);
      },
      signal: _buildCheckSignal({ controller, run, ctx }),
      check: (attempt) => {
        return _runCompletionCheckPass({ controller, run, ctx, attempt });
      },
    });
    if (reply !== undefined) {
      return reply;
    }
    await _maybeRunPreSettleFinalization({ controller, run, ctx });
    return undefined;
  } catch {
    run.evidence.ledger?.invalidatePublication();
    run.evidence.completion.candidate = undefined;
    run.evidence.provisionalFinalization = undefined;
    run.evidence.completion.terminalFailure = {
      kind: "incomplete",
      attempt: run.evidence.completion.attempts,
      failureKind: "execution-error",
      reason: "Completion check boundary failed unexpectedly.",
      results: [],
    };
    return undefined;
  }
}

/** Runs the main `settleChecks` flow after draining in-flight work. */
async function _settleLoadedRunChecks(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    event: AgentSettledEvent;
  }>,
): Promise<Verdict> {
  const { controller, run, event } = options;
  if (!isRunOwned({ controller, run })) {
    return { kind: "suppressed" };
  }
  const binding =
    controller.checksBinding ?? (await ensureChecksLoaded(controller));
  if (!isRunOwned({ controller, run })) {
    return { kind: "suppressed" };
  }
  const selection = run.evidence.selection ?? binding.selection;
  const nonDeclared = _settleNonDeclaredSelection({
    controller,
    run,
    event,
    selection,
  });
  if (nonDeclared !== undefined) {
    return nonDeclared;
  }
  return selection.kind === "declared"
    ? settleDeclaredChecksRun({ controller, run, event, binding, selection })
    : { kind: "suppressed" };
}

/**
 * Drains in-flight work, keeps ownership and the wall-time timer live through
 * final verification, persistence, and post-persistence freshness gating,
 * freezes M4 only after terminal publication, closes the ledger once, and
 * returns the run `Verdict`.
 *
 * Called by `settlementHelpers` on `agent_settled` when `readChecks` is bound.
 */
export async function settleChecks(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    event: AgentSettledEvent;
  }>,
): Promise<Verdict> {
  const { controller, run, event } = options;
  try {
    if (event.aborted) {
      run.abortEvidence();
    }
    await run.waitForInFlight();
    return await _settleLoadedRunChecks({ controller, run, event });
  } catch {
    run.evidence.ledger?.invalidatePublication();
    stopIfWallExpired({ controller, run, eventAborted: event.aborted });
    const snapshot = run.freeze();
    return isCheckReportSuppressed({ controller, run, event, snapshot })
      ? { kind: "suppressed" }
      : {
          kind: "unverified",
          reason: "Check settlement failed unexpectedly.",
          isInvalidDeclaration: false,
          attempts: run.evidence.completion.attempts,
          repairs: run.evidence.completion.repairs,
          results: [],
          ledgerPath: run.evidence.ledger?.path,
        };
  } finally {
    await run.closeLedgerOnce();
  }
}
