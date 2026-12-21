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
import type { CheckPhase, CheckResult } from "../evidence/records.ts";
import type { Pass, PassOptions } from "../evidence/runChecks.ts";
import type { Workspace } from "../safety/safety.types.ts";
import type { LoadedChecksBinding, Run, Verdict } from "./bindGuards.types.ts";
import {
  abortContextSafely,
  readContextCwd,
} from "./createRun/runTimerHelpers.ts";
import {
  isCheckReportSuppressed,
  settleDeclaredChecksRun,
} from "./evidenceSettleHelpers.ts";
import {
  isContextAborted,
  isSessionActiveAndUnblocked,
  type GuardController,
} from "./guardContextHelpers.ts";

const _INVALID_LOAD_FIX = `Pass a JSON array of 1 to 8 checks, for example: ${MAGPIE_CHECKS_FIX_EXAMPLE}`;
const _ALIEN_CWD_REASON =
  "Refused declared checks after switching away from the launch working directory.";

type DeclaredSelection = Extract<Selection, { kind: "declared" }>;

type CwdCheckResult =
  | { ok: true; canonicalCwd: string }
  | { ok: false; reason: string };

type BuildPassOptionsInput = {
  controller: GuardController;
  run: Run;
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

type CheckCompletionCwdOptions = {
  controller: GuardController;
  run: Run;
  ctx: ExtensionContext;
  attempt: number;
  binding: Readonly<LoadedChecksBinding>;
  evidenceRun: EvidenceRun;
};

type RunCompletionPassOptions = {
  controller: GuardController;
  run: Run;
  ctx: ExtensionContext;
  attempt: number;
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

/** Checks whether `run` is still owned by `controller` and active. */
function _isRunOwnedForEvidence(
  options: Readonly<{ controller: GuardController; run: Run }>,
): boolean {
  const { controller, run } = options;
  return (
    !controller.isDisposed &&
    controller.options.session.isCurrent() &&
    controller.activeRun === run &&
    !run.isSettled() &&
    !run.isSettling() &&
    !run.isDisposed()
  );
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

/** Compares real current `ctx.cwd` against canonical `launchCwd`. */
async function _verifyCurrentCwdMatchesLaunch(
  options: Readonly<{
    controller: GuardController;
    ctx: ExtensionContext | undefined;
    binding: Readonly<LoadedChecksBinding>;
  }>,
): Promise<CwdCheckResult> {
  const { controller, ctx, binding } = options;
  if (
    binding.launchCwdError !== undefined ||
    binding.canonicalLaunchCwd === undefined
  ) {
    return {
      ok: false,
      reason:
        binding.launchCwdError ??
        "Launch working directory could not be verified.",
    };
  }
  const rawCwd = readContextCwd(ctx);
  if (rawCwd.trim() === "" || rawCwd.includes("\0")) {
    return {
      ok: false,
      reason: "Current working directory is unavailable for declared checks.",
    };
  }
  try {
    const canonicalCwd = await controller.resolveRealCwdFn(rawCwd);
    return canonicalCwd === binding.canonicalLaunchCwd
      ? { ok: true, canonicalCwd }
      : { ok: false, reason: _ALIEN_CWD_REASON };
  } catch {
    return {
      ok: false,
      reason: "Current working directory could not be verified for checks.",
    };
  }
}

/** Builds shared `PassOptions` for baseline and completion check runs. */
function _buildPassOptions(
  options: Readonly<BuildPassOptionsInput>,
): PassOptions {
  const { controller, run, evidenceRun, ledger, phase, attempt, ctx } = options;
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
      return _isRunOwnedForEvidence({ controller, run });
    },
    isHealthy: () => {
      return isSessionActiveAndUnblocked(controller);
    },
    isStopped: () => {
      return run.getStopReason() !== undefined;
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
  if (!_isRunOwnedForEvidence({ controller, run })) {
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
  if (!_isRunOwnedForEvidence({ controller, run })) {
    return;
  }
  run.evidence.baselineFailure = { reason, results: [...results] };
  if (
    run.remainingMs() <= 0 &&
    run.getStopReason() === undefined &&
    !isContextAborted(run.getContext()) &&
    isSessionActiveAndUnblocked(controller)
  ) {
    run.stop("wall-time");
    return;
  }
  abortContextSafely(run.getContext());
}

/** Synchronously checks baseline liveness, abort state, and wall budget. */
function _isBaselineRunEligible(
  options: Readonly<{ controller: GuardController; run: Run }>,
): boolean {
  const { controller, run } = options;
  if (
    !_isRunOwnedForEvidence({ controller, run }) ||
    !isSessionActiveAndUnblocked(controller) ||
    run.getStopReason() !== undefined ||
    isContextAborted(run.getContext())
  ) {
    return false;
  }
  if (run.remainingMs() <= 0) {
    run.stop("wall-time");
    return false;
  }
  return true;
}

type BaselineGateOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
};

/** Rechecks liveness, budget, and real `ctx.cwd` vs canonical `launchCwd`. */
async function _recheckBaselineGate(
  options: Readonly<BaselineGateOptions>,
): Promise<boolean> {
  const { controller, run, binding } = options;
  if (!_isBaselineRunEligible({ controller, run })) {
    return false;
  }
  const cwdCheck = await _verifyCurrentCwdMatchesLaunch({
    controller,
    ctx: run.getContext(),
    binding,
  });
  if (!_isBaselineRunEligible({ controller, run })) {
    return false;
  }
  if (!cwdCheck.ok) {
    run.evidence.cwdDriftFailure = cwdCheck.reason;
    _abortRunForStartupFailure({
      controller,
      run,
      reason: cwdCheck.reason,
      isInvalidDeclaration: false,
    });
    return false;
  }
  return true;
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
  if (!_isBaselineRunEligible({ controller, run })) {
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
    run.evidence.cwdDriftFailure = _ALIEN_CWD_REASON;
    _abortRunForStartupFailure({
      controller,
      run,
      reason: _ALIEN_CWD_REASON,
      isInvalidDeclaration: false,
    });
    return undefined;
  }
  return workspaceResult.workspace;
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
    !(await _recheckBaselineGate({ controller, run, binding }))
  ) {
    return undefined;
  }
  const checkpointResult = await run.ensureCheckpoint({
    workspace,
    captureFn: controller.toolContext.captureFn,
  });
  if (!_isBaselineRunEligible({ controller, run })) {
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
  if (!(await _recheckBaselineGate({ controller, run, binding }))) {
    return undefined;
  }
  return {
    selection,
    workspace,
    checkpoint: checkpointResult.checkpoint,
    startedAt: controller.wallClock().toISOString(),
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
    !_isRunOwnedForEvidence({ controller, run }) ||
    !isSessionActiveAndUnblocked(controller)
  ) {
    await run.closeLedgerOnce();
    return undefined;
  }
  run.evidence.evidenceRun = evidenceRun;
  return _isBaselineRunEligible({ controller, run }) ? ledger : undefined;
}

/** Applies the completed or incomplete result of baseline attempt 0. */
function _applyBaselinePassResult(
  options: Readonly<{ controller: GuardController; run: Run; pass: Pass }>,
): void {
  const { controller, run, pass } = options;
  if (!_isRunOwnedForEvidence({ controller, run })) {
    return;
  }
  if (pass.complete) {
    run.evidence.completion.baselineComplete = true;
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
    !(await _recheckBaselineGate({ controller, run, binding }))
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
      evidenceRun,
      ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
    }),
  );
  _applyBaselinePassResult({ controller, run, pass });
}

/** Verifies cwd and runs workspace, checkpoint, ledger, and baseline pass. */
async function _runDeclaredBaseline(
  options: Readonly<DeclaredBaselineStepOptions>,
): Promise<void> {
  const { controller, run, binding, selection } = options;
  if (!(await _recheckBaselineGate({ controller, run, binding }))) {
    return;
  }
  const evidenceRun = await _prepareBaselineEvidenceRun({
    controller,
    run,
    binding,
    selection,
  });
  if (evidenceRun !== undefined) {
    await _openLedgerAndRunBaseline({ controller, run, binding, evidenceRun });
  }
}

/** Runs the one-time startup validation and baseline pass for `run`. */
async function _runStartupBaseline(
  options: Readonly<{ controller: GuardController; run: Run }>,
): Promise<void> {
  const { controller, run } = options;
  const binding = await ensureChecksLoaded(controller);
  if (
    !_isRunOwnedForEvidence({ controller, run }) ||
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
  await _runDeclaredBaseline({
    controller,
    run,
    binding,
    selection: binding.selection,
  });
}

/** Rechecks cwd and prior startup/baseline failures on subsequent starts. */
async function _recheckSubsequentStart(
  options: Readonly<{ controller: GuardController; run: Run }>,
): Promise<void> {
  const { controller, run } = options;
  if (
    !_isRunOwnedForEvidence({ controller, run }) ||
    !isSessionActiveAndUnblocked(controller)
  ) {
    return;
  }
  if (!run.evidence.hasObservedFirstStart) {
    run.evidence.hasObservedFirstStart = true;
    return;
  }
  if (
    run.evidence.startupFailure !== undefined ||
    run.evidence.baselineFailure !== undefined ||
    run.evidence.cwdDriftFailure !== undefined
  ) {
    abortContextSafely(run.getContext());
    return;
  }
  const binding = controller.checksBinding;
  if (binding === undefined || binding.selection.kind !== "declared") {
    return;
  }
  const cwdCheck = await _verifyCurrentCwdMatchesLaunch({
    controller,
    ctx: run.getContext(),
    binding,
  });
  if (!_isRunOwnedForEvidence({ controller, run }) || cwdCheck.ok) {
    return;
  }
  run.evidence.cwdDriftFailure = cwdCheck.reason;
  run.evidence.completion.candidate = undefined;
  abortContextSafely(run.getContext());
}

/** Builds an incomplete completion pass without executing checks. */
function _makeBlockedCompletionPass(
  options: Readonly<{
    attempt: number;
    failureKind: "denied" | "execution-error";
    reason: string;
  }>,
): Pass {
  return {
    complete: false,
    phase: "completion",
    attempt: options.attempt,
    failureKind: options.failureKind,
    reason: options.reason,
    results: [],
  };
}

/** Verifies launch cwd and workspace match before a completion attempt. */
async function _checkCompletionCwdOrBlock(
  options: Readonly<CheckCompletionCwdOptions>,
): Promise<Pass | undefined> {
  const { controller, run, ctx, attempt, binding, evidenceRun } = options;
  const cwdCheck = await _verifyCurrentCwdMatchesLaunch({
    controller,
    ctx,
    binding,
  });
  if (cwdCheck.ok && evidenceRun.workspace.cwd === binding.canonicalLaunchCwd) {
    return undefined;
  }
  const reason = cwdCheck.ok ? _ALIEN_CWD_REASON : cwdCheck.reason;
  run.evidence.cwdDriftFailure = reason;
  return _makeBlockedCompletionPass({ attempt, failureKind: "denied", reason });
}

/** Runs one completion pass for `attempt` after re-verifying launch cwd. */
async function _runCompletionCheckPass(
  options: Readonly<RunCompletionPassOptions>,
): Promise<Pass> {
  const { controller, run, attempt } = options;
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
  const cwdBlock = await _checkCompletionCwdOrBlock({
    ...options,
    binding,
    evidenceRun,
  });
  if (cwdBlock !== undefined) {
    return cwdBlock;
  }
  const pass = await controller.runChecksFn(
    _buildPassOptions({
      ...options,
      evidenceRun,
      ledger,
      phase: "completion",
    }),
  );
  if (pass.results.length > 0) {
    run.evidence.lastRecordedCompletionAttempt = attempt;
  }
  return pass;
}

/** Returns true when `run` is ready to evaluate completion checks. */
function _isReadyForBeforeSettle(
  options: Readonly<{ controller: GuardController; run: Run }>,
): boolean {
  const { controller, run } = options;
  return (
    isSessionActiveAndUnblocked(controller) &&
    _isRunOwnedForEvidence({ controller, run }) &&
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
    if (run === undefined || !_isRunOwnedForEvidence({ controller, run })) {
      return;
    }
    if (run.evidence.baselinePromise === undefined) {
      run.evidence.baselinePromise = run.trackInFlight(
        _runStartupBaseline({ controller, run }),
      );
    }
    await run.evidence.baselinePromise;
    await run.trackInFlight(_recheckSubsequentStart({ controller, run }));
  } catch {
    const activeRun = controller.activeRun;
    if (
      activeRun !== undefined &&
      _isRunOwnedForEvidence({ controller, run: activeRun })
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

/**
 * Runs declared completion checks and bounded repair continuation at pi's
 * `agent_before_settle` boundary, catching unexpected errors as unverified.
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
  try {
    return await onBeforeSettle({
      event,
      ctx,
      run,
      state: run.evidence.completion,
      isCurrent: () => {
        return _isRunOwnedForEvidence({ controller, run });
      },
      isHealthy: () => {
        return isSessionActiveAndUnblocked(controller);
      },
      signal: _buildCheckSignal({ controller, run, ctx }),
      check: (attempt) => {
        return _runCompletionCheckPass({ controller, run, ctx, attempt });
      },
    });
  } catch {
    run.evidence.completion.candidate = undefined;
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
  const isOwned = (): boolean => {
    return (
      !controller.isDisposed &&
      controller.options.session.isCurrent() &&
      controller.activeRun === run
    );
  };
  if (!isOwned()) {
    return { kind: "suppressed" };
  }
  const binding =
    controller.checksBinding ?? (await ensureChecksLoaded(controller));
  if (!isOwned()) {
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
 * Drains in-flight work, performs the final verification scan while the run
 * and wall-time timer remain owned, freezes M4, persists and validates one
 * terminal End row, closes the ledger once, and returns the run `Verdict`.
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
