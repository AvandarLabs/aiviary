import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { vi } from "vitest";
import { createDeferred } from "../../../runtime/bindSession/__tests__/bindSessionHarnessHelpers.ts";
import type { SessionOwner } from "../../../runtime/session/session.ts";
import type { Selection } from "../../evidence/declarations/declarationsHelpers.ts";
import type { Ledger } from "../../evidence/ledger/ledgerHelpers.ts";
import type { Pass, PassOptions } from "../../evidence/runChecks/runChecks.ts";
import { createSafetyTempFixture } from "../../safety/__tests__/safetyTestHelpers.ts";
import { authorize } from "../../safety/authorize.ts";
import { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import type { BindGuardsOptions } from "../bindGuards.types.ts";
import {
  createWrappedCapture,
  createWrappedOpenLedger,
  makeBeforeSettleEvent,
  mustDeclareChecks,
  recordSyntheticPass,
  type HeldEvidenceOperation,
  type LedgerWrapperState,
} from "./bindGuardsEvidenceStubHelpers.ts";
import {
  createGuardTestHarness,
  type GuardTestHarness,
} from "./bindGuardsTestHelpers.ts";
import { emitTurnWithTools } from "./bindGuardsTurnTestHelpers.ts";

export {
  abortFakeAgentSession,
  makeBeforeSettleEvent,
  makeOkBashResult,
  mustDeclareChecks,
  recordSyntheticPass,
  waitBriefTick,
  type BeforeSettleEventOverrides,
  type HeldEvidenceOperation,
} from "./bindGuardsEvidenceStubHelpers.ts";

/** Lifecycle stage reached by `setupDeclaredRunFixture` before returning. */
export type FixtureTargetStage =
  | "session_start"
  | "agent_start"
  | "provisional_green"
  | "exhausted_red";

/** Options for configuring a shared declared-check `bindGuards` fixture. */
export type SetupDeclaredRunOptions = {
  suite: Readonly<{
    trackSession: ReturnType<
      typeof import("./bindGuardsTestHelpers.ts").createGuardSuiteTracker
    >["trackSession"];
    trackCleanup: ReturnType<
      typeof import("./bindGuardsTestHelpers.ts").createGuardSuiteTracker
    >["trackCleanup"];
  }>;
  mode?: "print" | "rpc" | "json" | "tui";
  owner?: SessionOwner;
  checks?: ReadonlyArray<{ id: string; command: string }>;
  baselineExits?: readonly number[];
  completionExits?: readonly number[];
  holdOperation?: HeldEvidenceOperation;
  holdScanIndex?: number;
  failSyncOnCount?: number;
  advanceTo?: FixtureTargetStage;
  bindOverrides?: Partial<BindGuardsOptions>;
};

/** Returned handles and spies from `setupDeclaredRunFixture`. */
export type DeclaredRunFixture = {
  fixture: Awaited<ReturnType<typeof createSafetyTempFixture>>;
  launchCwd: string;
  harness: GuardTestHarness;
  selection: Extract<Selection, { kind: "declared" }>;
  getLedger: (index?: number) => Ledger;
  getOpenedLedgers: () => Ledger[];
  getLastCompletionDigest: () => string;
  holdEntered: ReturnType<typeof createDeferred<void>>;
  holdScanRelease: ReturnType<typeof createDeferred<string>>;
  holdFinishRelease: ReturnType<typeof createDeferred<void>>;
  holdArtifactsRelease: ReturnType<typeof createDeferred<void>>;
  closeSpy: ReturnType<typeof vi.fn<() => Promise<void>>>;
  finishSpy: ReturnType<typeof vi.fn<Ledger["finish"]>>;
  invalidatePublicationSpy: ReturnType<typeof vi.fn<() => void>>;
  runChecksSpy: ReturnType<
    typeof vi.fn<(passOptions: Readonly<PassOptions>) => Promise<Pass>>
  >;
  getLedgerReadOpensDuringFinish: () => number;
};

type BuildDeclaredRunFixtureResultOptions = {
  fixture: Awaited<ReturnType<typeof createSafetyTempFixture>>;
  launchCwd: string;
  harness: GuardTestHarness;
  selection: Extract<Selection, { kind: "declared" }>;
  ledgerState: LedgerWrapperState;
  holdEntered: ReturnType<typeof createDeferred<void>>;
  holdScanRelease: ReturnType<typeof createDeferred<string>>;
  holdFinishRelease: ReturnType<typeof createDeferred<void>>;
  holdArtifactsRelease: ReturnType<typeof createDeferred<void>>;
  runChecksSpy: DeclaredRunFixture["runChecksSpy"];
  getLastCompletionDigest: () => string;
};

type BuildFixtureBindOverridesOptions = {
  packageDir: string;
  launchCwd: string;
  selection: Extract<Selection, { kind: "declared" }>;
  holdOperation: HeldEvidenceOperation;
  holdScanIndex: number | undefined;
  advanceTo: FixtureTargetStage;
  controls: ReturnType<typeof _createFixtureControls>;
  runChecksSpy: DeclaredRunFixture["runChecksSpy"];
  bindOverrides: Partial<BindGuardsOptions>;
};

/** Advances `harness` through lifecycle hooks up to `advanceTo`. */
async function _advanceFixtureToStage(
  options: Readonly<{
    harness: GuardTestHarness;
    advanceTo: FixtureTargetStage;
  }>,
): Promise<void> {
  const { harness, advanceTo } = options;
  await harness.ext.emit(
    "session_start",
    { type: "session_start", reason: "startup" },
    harness.ctxHandle.ctx,
  );
  if (advanceTo === "session_start") {
    return;
  }
  await harness.ext.emit(
    "before_agent_start",
    { type: "before_agent_start" },
    harness.ctxHandle.ctx,
  );
  await harness.ext.emit(
    "agent_start",
    { type: "agent_start" },
    harness.ctxHandle.ctx,
  );
  if (advanceTo === "agent_start") {
    return;
  }
  const turns = advanceTo === "exhausted_red" ? [0, 1, 2] : [0];
  await turns.reduce<Promise<void>>(async (previousTurn, turnIndex) => {
    await previousTurn;
    await emitTurnWithTools({
      ext: harness.ext,
      ctx: harness.ctxHandle.ctx,
      turnIndex,
      toolResultCount: 0,
      messageStopReason: "stop",
    });
    await harness.ext.emit(
      "agent_before_settle",
      makeBeforeSettleEvent(),
      harness.ctxHandle.ctx,
    );
  }, Promise.resolve());
}

/** Returns the 1-based tree scan index corresponding to `holdOperation`. */
function _getHoldScanIndex(
  options: Readonly<{
    holdOperation: HeldEvidenceOperation;
    advanceTo: FixtureTargetStage;
  }>,
): number | undefined {
  if (options.holdOperation === "pre-end-scan") {
    return options.advanceTo === "exhausted_red" ? 5 : 3;
  }
  if (options.holdOperation === "settlement-scan") {
    return options.advanceTo === "exhausted_red" ? 6 : 4;
  }
  return undefined;
}

/** Builds initial wrapped ledger/hold state for `setupDeclaredRunFixture`. */
function _createFixtureControls(
  options: Readonly<{
    failSyncOnCount: number | undefined;
    holdOperation: HeldEvidenceOperation;
  }>,
): {
  ledgerState: LedgerWrapperState;
  holdEntered: ReturnType<typeof createDeferred<void>>;
  holdScanRelease: ReturnType<typeof createDeferred<string>>;
  holdFinishRelease: ReturnType<typeof createDeferred<void>>;
  holdArtifactsRelease: ReturnType<typeof createDeferred<void>>;
} {
  const holdEntered = createDeferred<void>();
  const holdScanRelease = createDeferred<string>();
  const holdFinishRelease = createDeferred<void>();
  const holdArtifactsRelease = createDeferred<void>();
  const ledgerState: LedgerWrapperState = {
    failSyncOnCount: options.failSyncOnCount,
    holdOperation: options.holdOperation,
    holdEntered,
    holdFinishRelease,
    holdArtifactsRelease,
    closeSpy: vi.fn<() => Promise<void>>(),
    finishSpy: vi.fn<Ledger["finish"]>(),
    invalidatePublicationSpy: vi.fn<() => void>(),
    openedLedgers: [],
    syncCalls: 0,
    inFinish: false,
    ledgerReadOpensDuringFinish: 0,
  };
  return {
    ledgerState,
    holdEntered,
    holdScanRelease,
    holdFinishRelease,
    holdArtifactsRelease,
  };
}

/** Projects internal fixture controls into the public `DeclaredRunFixture`. */
function _buildDeclaredRunFixtureResult(
  options: Readonly<BuildDeclaredRunFixtureResultOptions>,
): DeclaredRunFixture {
  return {
    fixture: options.fixture,
    launchCwd: options.launchCwd,
    harness: options.harness,
    selection: options.selection,
    getLedger: (index = 0) => {
      const target = options.ledgerState.openedLedgers[index];
      if (target === undefined) {
        throw new Error(`Expected ledger at index ${index}.`);
      }
      return target;
    },
    getOpenedLedgers: () => {
      return [...options.ledgerState.openedLedgers];
    },
    getLastCompletionDigest: options.getLastCompletionDigest,
    holdEntered: options.holdEntered,
    holdScanRelease: options.holdScanRelease,
    holdFinishRelease: options.holdFinishRelease,
    holdArtifactsRelease: options.holdArtifactsRelease,
    closeSpy: options.ledgerState.closeSpy,
    finishSpy: options.ledgerState.finishSpy,
    invalidatePublicationSpy: options.ledgerState.invalidatePublicationSpy,
    runChecksSpy: options.runChecksSpy,
    getLedgerReadOpensDuringFinish: () => {
      return options.ledgerState.ledgerReadOpensDuringFinish;
    },
  };
}

/** Creates the synthetic `runChecksFn` spy and tracks completion digest. */
function _createSyntheticRunChecksSpy(
  options: Readonly<{
    baselineExits: readonly number[];
    completionExits: readonly number[];
  }>,
): {
  runChecksSpy: DeclaredRunFixture["runChecksSpy"];
  getLastCompletionDigest: () => string;
} {
  let lastCompletionDigest = "";
  const runChecksSpy = vi.fn(async (passOptions: Readonly<PassOptions>) => {
    const pass = await recordSyntheticPass({
      passOptions,
      exitCodes:
        passOptions.phase === "baseline"
          ? options.baselineExits
          : options.completionExits,
    });
    if (passOptions.phase === "completion" && pass.complete) {
      lastCompletionDigest = pass.digest;
    }
    return pass;
  });
  return {
    runChecksSpy,
    getLastCompletionDigest: () => {
      return lastCompletionDigest;
    },
  };
}

/** Builds `bindGuards` overrides for `setupDeclaredRunFixture`. */
function _buildFixtureBindOverrides(
  options: Readonly<BuildFixtureBindOverridesOptions>,
): Partial<BindGuardsOptions> {
  return {
    packageDir: options.packageDir,
    createWorkspaceFn: createWorkspace,
    authorizeFn: authorize,
    captureFn: createWrappedCapture({
      holdScanIndex:
        options.holdScanIndex ??
        _getHoldScanIndex({
          holdOperation: options.holdOperation,
          advanceTo: options.advanceTo,
        }),
      holdEntered: options.controls.holdEntered,
      holdScanRelease: options.controls.holdScanRelease,
    }),
    openLedgerFn: createWrappedOpenLedger(options.controls.ledgerState),
    runChecksFn: options.runChecksSpy,
    readChecks: async () => {
      return { selection: options.selection, launchCwd: options.launchCwd };
    },
    ...options.bindOverrides,
  };
}

/**
 * Sets up a real temp workspace, capture, open ledger, and wired `bindGuards`
 * harness parameterized by held operation (`pre-end-scan`,
 * `settlement-scan`, `ledger-finish`, `verify-artifacts`, or `none`) and
 * lifecycle stage.
 */
export async function setupDeclaredRunFixture(
  options: Readonly<SetupDeclaredRunOptions>,
): Promise<DeclaredRunFixture> {
  const mode = options.mode ?? "print";
  const holdOperation = options.holdOperation ?? "none";
  const advanceTo = options.advanceTo ?? "provisional_green";
  const fixture = await createSafetyTempFixture();
  options.suite.trackCleanup(fixture.cleanup);
  await writeFile(join(fixture.cwd, "app.txt"), "v1\n", "utf8");
  const launchCwd = await realpath(fixture.cwd);
  const selection = mustDeclareChecks(
    options.checks ?? [{ id: "unit", command: "pnpm test" }],
  );
  const controls = _createFixtureControls({
    failSyncOnCount: options.failSyncOnCount,
    holdOperation,
  });
  const synthetic = _createSyntheticRunChecksSpy({
    baselineExits: options.baselineExits ?? [1],
    completionExits: options.completionExits ?? [0],
  });
  const bindOverrides = _buildFixtureBindOverrides({
    packageDir: fixture.packageDir,
    launchCwd,
    selection,
    holdOperation,
    holdScanIndex: options.holdScanIndex,
    advanceTo,
    controls,
    runChecksSpy: synthetic.runChecksSpy,
    bindOverrides: options.bindOverrides ?? {},
  });
  const harness = await createGuardTestHarness({
    mode,
    cwd: fixture.cwd,
    hasUI: mode === "rpc" || mode === "tui",
    owner: options.owner,
    bindOverrides,
  });
  options.suite.trackSession(harness.session);
  await _advanceFixtureToStage({ harness, advanceTo });
  return _buildDeclaredRunFixtureResult({
    fixture,
    launchCwd,
    harness,
    selection,
    ...controls,
    ...synthetic,
  });
}
