import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ExtensionCommandContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import {
  BUILD_TEST_ID,
  BUILD_TEST_NONCE,
} from "../../../delivery/buildChild/__tests__/buildChildTestHelpers.ts";
import type {
  BuildGuardBinding,
  BuildStatus,
  BuildStep,
} from "../../../delivery/buildChild/buildChild.types.ts";
import {
  MAGPIE_BUILD_MEASURE_COMMAND,
  MAGPIE_BUILD_STATUS_KEY,
  parseBuildStatusText,
} from "../../../delivery/buildChild/buildStatusHelpers/buildStatusHelpers.ts";
import {
  openLedger,
  type EvidenceRun,
} from "../../evidence/ledger/ledgerHelpers.ts";
import type { PassOptions } from "../../evidence/runChecks/runChecks.ts";
import {
  createSafetyTempFixture,
  type SafetyTempFixture,
} from "../../safety/__tests__/safetyTestHelpers.ts";
import type { BindGuardsOptions } from "../bindGuards.types.ts";
import {
  makeBeforeSettleEvent,
  recordSyntheticPass,
} from "./bindGuardsEvidenceTestHelpers.ts";
import {
  createGuardSuiteTracker,
  createGuardTestHarness,
  type GuardTestHarness,
} from "./bindGuardsTestHelpers.ts";
import { emitTurnWithTools } from "./bindGuardsTurnTestHelpers.ts";

/** Tracks build guard fixtures for cleanup between tests. */
export const buildGuardSuite = createGuardSuiteTracker();

/** Exit codes of the synthetic checks, in the order of the step's checks. */
export type SyntheticExits = {
  baseline?: readonly number[];
  completion?: readonly number[];
};

/** Overrides for a build guard fixture. */
export type CreateBuildHarnessOptions = {
  steps?: readonly BuildStep[];
  exits?: Readonly<SyntheticExits>;
  mode?: "rpc" | "tui" | "print" | "json";
  emitSessionStart?: boolean;
  buildOverrides?: Partial<BuildGuardBinding>;
  bindOverrides?: Partial<BindGuardsOptions>;
};

/** Build guard harness and what it observed. */
export type BuildHarness = {
  fixture: SafetyTempFixture;
  harness: GuardTestHarness;
  readStep: ReturnType<typeof vi.fn<BuildGuardBinding["readStep"]>>;
  openLedgerFn: ReturnType<
    typeof vi.fn<NonNullable<BindGuardsOptions["openLedgerFn"]>>
  >;
  runChecksFn: ReturnType<
    typeof vi.fn<NonNullable<BindGuardsOptions["runChecksFn"]>>
  >;
};

/** What the simulated pi did with one prompt. */
export type BuildPromptResult = {
  isHandled: boolean;
  modelRequests: number;
  toolOutcomes: unknown[];
};

/** Lists every `magpie-build` status that the child sent. */
function _listStatuses(harness: Readonly<GuardTestHarness>): BuildStatus[] {
  return harness.ctxHandle.setStatus.mock.calls.flatMap((call) => {
    if (call[0] !== MAGPIE_BUILD_STATUS_KEY) {
      return [];
    }
    const status = parseBuildStatusText(call[1]);
    if (status === undefined) {
      throw new Error("The child emitted an invalid build status.");
    }
    return [status];
  });
}

/** Lists the statuses that say when the child was ready and a step settled. */
export function getBuildStatuses(
  harness: Readonly<GuardTestHarness>,
): BuildStatus[] {
  return _listStatuses(harness).filter((status) => {
    return status.phase !== "snapshot";
  });
}

/** Lists the snapshots that the child named, each before its step settled. */
export function getNamedSnapshots(
  harness: Readonly<GuardTestHarness>,
): Array<{ stepNumber: number; guardRunId: string }> {
  const statuses = _listStatuses(harness);
  return statuses.flatMap((status, index) => {
    if (status.phase !== "snapshot") {
      return [];
    }
    const { stepNumber, guardRunId } = status;
    const didSettleBefore = statuses.slice(0, index).some((earlier) => {
      return earlier.phase === "settled" && earlier.stepNumber === stepNumber;
    });
    if (didSettleBefore) {
      throw new Error("The child named a snapshot after its step settled.");
    }
    return [{ stepNumber, guardRunId }];
  });
}

/** Creates a step reader that returns each step once, in order. */
function _createStepReader(
  steps: readonly BuildStep[],
): BuildHarness["readStep"] {
  const pendingSteps = [...steps];
  return vi.fn<BuildGuardBinding["readStep"]>(async () => {
    const step = pendingSteps.shift();
    if (step === undefined) {
      throw new Error("The test has no more steps.");
    }
    return step;
  });
}

/** Emits pi's `session_start` for a fresh or reloaded session. */
export async function emitSessionStart(
  options: Readonly<{ harness: Readonly<GuardTestHarness>; reason?: string }>,
): Promise<void> {
  const { harness, reason = "startup" } = options;
  await harness.ext.emit(
    "session_start",
    { type: "session_start", reason },
    harness.ctxHandle.ctx,
  );
}

/** Creates a disposable project with a build child bound to it. */
export async function createBuildHarness(
  options: Readonly<CreateBuildHarnessOptions> = {},
): Promise<BuildHarness> {
  const fixture = await createSafetyTempFixture();
  buildGuardSuite.trackCleanup(fixture.cleanup);
  await mkdir(join(fixture.cwd, "src"), { recursive: true });
  await writeFile(join(fixture.cwd, "src", "date.ts"), "return null\n", "utf8");
  const readStep = _createStepReader(options.steps ?? []);
  const openLedgerFn = vi.fn((run: Readonly<EvidenceRun>) => {
    return openLedger(run);
  });
  const runChecksFn = vi.fn((passOptions: Readonly<PassOptions>) => {
    return recordSyntheticPass({
      passOptions,
      exitCodes: options.exits?.[passOptions.phase] ?? [],
    });
  });
  const harness = await createGuardTestHarness({
    mode: options.mode ?? "rpc",
    cwd: fixture.cwd,
    hasUI: true,
    bindOverrides: {
      packageDir: fixture.packageDir,
      openLedgerFn,
      runChecksFn,
      build: {
        buildId: BUILD_TEST_ID,
        nonce: BUILD_TEST_NONCE,
        launchCwd: fixture.cwd,
        verifyLaunchFlags: () => {
          return { ok: true };
        },
        readStep,
        ...options.buildOverrides,
      },
      ...options.bindOverrides,
    },
  });
  buildGuardSuite.trackSession(harness.session);
  if (options.emitSessionStart !== false) {
    await emitSessionStart({ harness });
  }
  return { fixture, harness, readStep, openLedgerFn, runChecksFn };
}

/** Emits pi's `agent_settled`. */
export async function emitSettled(
  options: Readonly<{ harness: Readonly<GuardTestHarness>; aborted?: boolean }>,
): Promise<void> {
  const { harness, aborted = false } = options;
  await harness.ext.emit(
    "agent_settled",
    { type: "agent_settled", aborted },
    harness.ctxHandle.ctx,
  );
}

/** Starts an agent run and reports whether the guards aborted it. */
export async function emitRunStart(
  harness: Readonly<GuardTestHarness>,
): Promise<{ wasAborted: boolean }> {
  const { ext, ctxHandle } = harness;
  const abortsBefore = ctxHandle.abort.mock.calls.length;
  await ext.emit(
    "before_agent_start",
    { type: "before_agent_start" },
    ctxHandle.ctx,
  );
  await ext.emit("agent_start", { type: "agent_start" }, ctxHandle.ctx);
  return { wasAborted: ctxHandle.abort.mock.calls.length > abortsBefore };
}

/** Runs model turns until the evidence gate asks for no further repair. */
async function _runModelTurns(
  options: Readonly<{
    harness: GuardTestHarness;
    toolCalls: readonly ToolCallEvent[];
    stopReason: "stop" | "error" | "length";
    turnIndex?: number;
  }>,
): Promise<{ modelRequests: number; toolOutcomes: unknown[] }> {
  const { harness, toolCalls, stopReason, turnIndex = 0 } = options;
  const { ext, ctxHandle } = harness;
  const toolOutcomes = await emitTurnWithTools({
    ext,
    ctx: ctxHandle.ctx,
    turnIndex,
    toolCalls,
    messageStopReason: stopReason,
  });
  const boundary: unknown = await ext.emit(
    "agent_before_settle",
    makeBeforeSettleEvent(),
    ctxHandle.ctx,
  );
  const needsRepair =
    typeof boundary === "object" &&
    boundary !== null &&
    "continue" in boundary &&
    boundary.continue === true;
  if (!needsRepair) {
    return { modelRequests: 1, toolOutcomes };
  }
  const rest = await _runModelTurns({
    ...options,
    toolCalls: [],
    turnIndex: turnIndex + 1,
  });
  return {
    modelRequests: rest.modelRequests + 1,
    toolOutcomes: [...toolOutcomes, ...rest.toolOutcomes],
  };
}

/**
 * Drives one prompt the way pi does. A run that the guards abort while it
 * starts sends no model request.
 */
export async function runBuildPrompt(
  options: Readonly<{
    harness: GuardTestHarness;
    toolCalls?: readonly ToolCallEvent[];
    stopReason?: "stop" | "error" | "length";
  }>,
): Promise<BuildPromptResult> {
  const { harness, toolCalls = [], stopReason = "stop" } = options;
  const { ext, ctxHandle } = harness;
  const inputResult: unknown = await ext.emit(
    "input",
    { type: "input", text: "Build the next task.", source: "rpc" },
    ctxHandle.ctx,
  );
  if (
    typeof inputResult === "object" &&
    inputResult !== null &&
    "action" in inputResult &&
    inputResult.action === "handled"
  ) {
    return { isHandled: true, modelRequests: 0, toolOutcomes: [] };
  }
  const { wasAborted } = await emitRunStart(harness);
  const turns = wasAborted
    ? { modelRequests: 0, toolOutcomes: [] }
    : await _runModelTurns({ harness, toolCalls, stopReason });
  await emitSettled({ harness, aborted: wasAborted });
  return { isHandled: false, ...turns };
}

/** Runs the measurement command the way pi does, with its text arguments. */
export async function runMeasurement(
  options: Readonly<{
    harness: Readonly<GuardTestHarness>;
    commandArgs?: string;
  }>,
): Promise<void> {
  const { harness, commandArgs = "" } = options;
  const { ext, ctxHandle } = harness;
  const handler = ext.registeredCommands.get(MAGPIE_BUILD_MEASURE_COMMAND);
  if (handler === undefined) {
    throw new Error("The child registered no measurement command.");
  }
  // The fake context has only the parts of pi's command context that guards
  // use.
  await handler(
    commandArgs,
    ctxHandle.ctx as unknown as ExtensionCommandContext,
  );
}
