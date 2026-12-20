import { basename, dirname, join } from "node:path";
import type { Attempt, ReasonCode } from "../../evidence/schemas.ts";
import { runNativeSmevalsReport } from "../../inner/inner.ts";
import type { Slot } from "../../schedule/schedule.ts";
import { memoizeTeardown } from "../campaignState/campaignState.ts";
import { persistPairMarkers } from "../campaignState/evidencePersistenceHelpers.ts";
import type {
  ActiveSlotTeardown,
  ExecutionState,
  InnerReportContext,
  RunInnerNativeReportOptions,
} from "../campaignTypes.ts";

type InnerReportOwnershipMeta = {
  ownerId: string;
  slot: Slot;
  attemptGroup: number;
  actualOrder: number;
  scratchName: string;
};

type RegisteredReportTeardown = {
  teardown: ActiveSlotTeardown;
  unregister: () => void;
};

/** Marks an inner attempt faulted with safe report or cleanup reason codes. */
function _markInnerReportFault(
  attempt: Readonly<Attempt>,
  faultCodes: readonly ReasonCode[],
): Attempt {
  const invalidationReasons: ReasonCode[] = [
    ...new Set<ReasonCode>([...faultCodes, ...attempt.invalidationReasons]),
  ];
  const gradeReasons: ReasonCode[] = [
    ...new Set<ReasonCode>([
      ...faultCodes,
      ...attempt.grade.reasonCodes.filter((code) => {
        return code !== "ok";
      }),
    ]),
  ];
  return {
    ...attempt,
    valid: false,
    invalidationReasons,
    grade: {
      ...attempt.grade,
      verifierStatus: "error",
      outcome: "fault",
      timedPass: false,
      complete: false,
      reasonCodes: gradeReasons,
    },
  };
}

/** Default runner for native inner `smevals report` with teardown tracking. */
function _defaultRunInnerReport(
  context: Readonly<InnerReportContext>,
): Promise<unknown> {
  return runNativeSmevalsReport({
    evalDir: context.evalDir,
    runsDir: context.runsDir,
    uvCacheDir: context.uvCacheDir,
    uvPythonInstallDir: context.uvPythonInstallDir,
    dockerHost: context.dockerHost,
    toolPath: context.toolPath,
    signal: context.signal,
    onTeardownRegistered: (teardown) => {
      context.registerTeardown(teardown);
    },
  });
}

/** Durably persists active native report ownership before child spawn. */
async function _persistActiveInnerReportOwnership(
  state: ExecutionState,
  meta: Readonly<InnerReportOwnershipMeta>,
): Promise<void> {
  state.ownershipRecords.set(meta.ownerId, {
    id: meta.ownerId,
    kind: "native_process",
    pairId: meta.slot.pairId,
    arm: meta.slot.arm,
    attemptGroup: meta.attemptGroup,
    actualOrder: meta.actualOrder,
    status: "active",
    scratchName: meta.scratchName,
    teardownUncertain: true,
  });
  try {
    await persistPairMarkers(state);
  } catch (error: unknown) {
    state.ownershipRecords.delete(meta.ownerId);
    throw error;
  }
}

/** Settles report teardowns independently and reconciles report ownership. */
async function _settleInnerReportTeardowns(
  options: Readonly<{
    state: ExecutionState;
    registered: readonly RegisteredReportTeardown[];
    meta: Readonly<InnerReportOwnershipMeta>;
  }>,
): Promise<boolean> {
  const { state, registered, meta } = options;
  const settled = await Promise.allSettled(
    registered.map(async (entry) => {
      await entry.teardown();
      entry.unregister();
    }),
  );
  const hasRejection = settled.some((entry) => {
    return entry.status === "rejected";
  });
  if (!hasRejection) {
    if (state.ownershipRecords.delete(meta.ownerId)) {
      await persistPairMarkers(state).catch(() => {});
    }
    return true;
  }
  state.teardownFailed = true;
  state.halted = true;
  state.ownershipRecords.set(meta.ownerId, {
    id: meta.ownerId,
    kind: "native_process",
    pairId: meta.slot.pairId,
    arm: meta.slot.arm,
    attemptGroup: meta.attemptGroup,
    actualOrder: meta.actualOrder,
    status: "cleanup_failed",
    faultCode: "stop_unconfirmed",
    scratchName: meta.scratchName,
    teardownUncertain: true,
  });
  await persistPairMarkers(state).catch(() => {});
  return false;
}

/** Creates a teardown registrar bound to `state.activeTeardowns`. */
function _createInnerReportRegistrar(state: ExecutionState): {
  registered: RegisteredReportTeardown[];
  registerTeardown: (teardown: ActiveSlotTeardown) => () => void;
} {
  const registered: RegisteredReportTeardown[] = [];
  const registerTeardown = (teardown: ActiveSlotTeardown): (() => void) => {
    const memoized = memoizeTeardown(teardown);
    state.activeTeardowns.add(memoized);
    const unregister = (): void => {
      if (!state.signalHandlingStarted) {
        state.activeTeardowns.delete(memoized);
      }
    };
    registered.push({ teardown: memoized, unregister });
    return unregister;
  };
  return { registered, registerTeardown };
}

/** Builds the final inner attempt from report and cleanup outcomes. */
function _buildInnerReportAttempt(
  options: Readonly<{
    attempt: Readonly<Attempt>;
    cleanupConfirmed: boolean;
    reportFailed: boolean;
  }>,
): Attempt {
  const { attempt, cleanupConfirmed, reportFailed } = options;
  if (!cleanupConfirmed) {
    const codes: ReasonCode[] = reportFailed
      ? ["stop_unconfirmed", "grader_failed"]
      : ["stop_unconfirmed"];
    return _markInnerReportFault(attempt, codes);
  }
  return reportFailed
    ? _markInnerReportFault(attempt, ["grader_failed"])
    : { ...attempt };
}

/** Builds durable ownership metadata for an inner native report child. */
function _createInnerReportOwnerMeta(
  options: Readonly<{
    state: Readonly<ExecutionState>;
    slot: Readonly<Slot>;
    runsDir: string;
  }>,
): InnerReportOwnershipMeta {
  const reservation = options.state.inFlightReservation?.reservation;
  const attemptGroup = reservation?.attemptGroup ?? 1;
  const actualOrder = reservation?.actualOrder ?? 1;
  return {
    ownerId: `inner-report-g${attemptGroup}-o${actualOrder}`,
    slot: { ...options.slot },
    attemptGroup,
    actualOrder,
    scratchName: basename(dirname(options.runsDir)),
  };
}

/**
 * Runs native inner `smevals report` with durable pre-spawn ownership and
 * confirmed teardown reconciliation. Called by `slotDispatch`.
 *
 * @param options Execution state, slot, runs dir, cache dir, and attempt row.
 * @returns Settled `Attempt` reflecting report and cleanup confirmation.
 */
export async function runInnerNativeReport(
  options: Readonly<RunInnerNativeReportOptions>,
): Promise<Attempt> {
  const { state, uvCacheDir } = options;
  const ownerMeta = _createInnerReportOwnerMeta({
    state,
    slot: options.slot,
    runsDir: options.runsDir,
  });
  await _persistActiveInnerReportOwnership(state, ownerMeta);
  if (state.signalHandlingStarted) {
    if (state.ownershipRecords.delete(ownerMeta.ownerId)) {
      await persistPairMarkers(state).catch(() => {});
    }
    return _markInnerReportFault(options.attempt, ["interrupted"]);
  }
  const { registered, registerTeardown } = _createInnerReportRegistrar(state);
  const reportFn = options.execOptions.runInnerReport ?? _defaultRunInnerReport;
  let reportFailed = false;
  try {
    await reportFn({
      evalDir: join(state.repoRoot, "evals", "magpie", "inner"),
      runsDir: options.runsDir,
      uvCacheDir,
      uvPythonInstallDir: state.uvPythonInstallDir,
      dockerHost: state.dockerHost,
      toolPath: state.toolPath,
      signal: state.abortController.signal,
      registerTeardown,
      slot: options.slot,
    });
  } catch {
    reportFailed = true;
  }
  const cleanupConfirmed = await _settleInnerReportTeardowns({
    state,
    registered,
    meta: ownerMeta,
  });
  return _buildInnerReportAttempt({
    attempt: options.attempt,
    cleanupConfirmed,
    reportFailed,
  });
}
