import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ARM_SCHEMA, SCHEDULE_MODEL } from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import type {
  MonotonicClock,
  RunSlotResult,
} from "../supervisor/supervisor.ts";
import { CONTAINER_ID_RE, SHA256_RE } from "./outerTypes.ts";

const CONTROL_MSG_SCHEMA = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("setup"),
    token: z.string().regex(/^[0-9a-f]{48}$/),
    arm: ARM_SCHEMA,
    model: z.literal(SCHEDULE_MODEL),
    containerId: z.string().regex(CONTAINER_ID_RE),
  }),
  z.strictObject({
    op: z.literal("run"),
    token: z.string().regex(/^[0-9a-f]{48}$/),
    arm: ARM_SCHEMA,
    model: z.literal(SCHEDULE_MODEL),
    containerId: z.string().regex(CONTAINER_ID_RE),
    instructionSha256: z.string().regex(SHA256_RE),
    startNs: z.string().regex(/^[0-9]+$/),
  }),
  z.strictObject({
    op: z.literal("cancel"),
    token: z.string().regex(/^[0-9a-f]{48}$/),
    arm: ARM_SCHEMA,
    model: z.literal(SCHEDULE_MODEL),
    containerId: z.string().regex(CONTAINER_ID_RE),
  }),
]);

/** Mutable state tracked by the host-only outer control socket server. */
export type OuterControlState = {
  containerId?: string;
  setupDone: boolean;
  dispatched: boolean;
  nativeCancelled: boolean;
  slotAbortController: AbortController;
  inFlightRun?: Promise<RunSlotResult | undefined>;
  slotResult?: RunSlotResult;
  replayInstallPromise?: Promise<boolean>;
};

/** Configuration for one single-slot host-only outer control server. */
export type OuterControlOptions = {
  slot: Readonly<Slot>;
  instructionBytes: Buffer;
  expectedStrippedSha256: string;
  verifierReplayBundleDir?: string;
  clock?: Readonly<MonotonicClock>;
  parentSignal?: AbortSignal;
  prepareSlotBeforeRun?: (containerId: string) => Promise<void>;
  executeSlot: (
    context: Readonly<{
      containerId: string;
      input: Buffer;
      startNs: bigint;
      deadlineNs: bigint;
      signal: AbortSignal;
    }>,
  ) => Promise<RunSlotResult>;
  cancelSlot: (containerId: string) => Promise<void>;
  revokeRelay?: () => void;
  verifyWorkerAppWritable?: (containerId: string) => Promise<void>;
  installVerifierReplay: (
    containerId: string,
    bundleDir: string,
  ) => Promise<void>;
};

/** Reply payload serialized back to `MagpieAgent` over the control socket. */
export type ControlReply = {
  accepted: boolean;
  reason?: string;
  status?: string;
  exitCode?: number | null;
};

/** Compares two secret tokens in constant time. */
function _tokensEqual(actual: string, expected: string): boolean {
  const actualBuffer = Buffer.from(actual, "utf8");
  const expectedBuffer = Buffer.from(expected, "utf8");
  return (
    actualBuffer.byteLength === expectedBuffer.byteLength &&
    timingSafeEqual(actualBuffer, expectedBuffer)
  );
}

/** Parses adapter monotonic `startNs` without resetting stale starts. */
function _getSafeStartNs(
  rawStartNs: string,
  clock?: Readonly<MonotonicClock>,
): bigint {
  const nowNs = clock !== undefined ? clock.nowNs() : process.hrtime.bigint();
  const parsed = BigInt(rawStartNs);
  if (parsed > nowNs) {
    throw new Error("Outer startNs cannot be ahead of host monotonic clock.");
  }
  return parsed;
}

/** Serializes grading-only verifier replay installation post-stop. */
function _installReplayPostStop(
  containerId: string,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): Promise<boolean> {
  if (options.verifierReplayBundleDir === undefined) {
    return Promise.resolve(true);
  }
  if (state.replayInstallPromise !== undefined) {
    return state.replayInstallPromise;
  }
  const bundleDir = options.verifierReplayBundleDir;
  state.replayInstallPromise = options
    .installVerifierReplay(containerId, bundleDir)
    .then(() => {
      return true;
    })
    .catch(() => {
      return false;
    });
  return state.replayInstallPromise;
}

/** Finalizes `"run"` reply after confirming stop and replay install. */
async function _finalizeOuterRunReply(
  containerId: string,
  result: Readonly<RunSlotResult>,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): Promise<ControlReply> {
  if (!result.stopConfirmed) {
    return {
      accepted: false,
      reason: "stop_unconfirmed",
      status: "failed",
      exitCode: result.execution.exitCode,
    };
  }
  const replayReady = await _installReplayPostStop(containerId, state, options);
  if (!replayReady) {
    return { accepted: false, reason: "replay_install_failed" };
  }
  return {
    accepted: true,
    status:
      result.execution.supervisorTimeout === true ? "timed_out" : "completed",
    exitCode: result.execution.exitCode,
  };
}

/** Executes the validated `"run"` op once and gates on confirmed stop. */
async function _handleOuterRunOp(
  message: Readonly<Extract<z.infer<typeof CONTROL_MSG_SCHEMA>, { op: "run" }>>,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): Promise<ControlReply> {
  if (
    !state.setupDone ||
    state.dispatched ||
    state.nativeCancelled ||
    state.slotAbortController.signal.aborted ||
    state.containerId !== message.containerId ||
    message.instructionSha256 !== options.expectedStrippedSha256
  ) {
    return { accepted: false, reason: "dispatch_rejected" };
  }
  let startNs: bigint;
  try {
    startNs = _getSafeStartNs(message.startNs, options.clock);
  } catch {
    return { accepted: false, reason: "dispatch_rejected" };
  }
  const deadlineNs =
    startNs + BigInt(options.slot.agentSeconds) * 1_000_000_000n;
  state.dispatched = true;
  const runPromise = options
    .executeSlot({
      containerId: message.containerId,
      input: options.instructionBytes,
      startNs,
      deadlineNs,
      signal: state.slotAbortController.signal,
    })
    .then((result) => {
      state.slotResult = result;
      return result;
    });
  state.inFlightRun = runPromise;
  const result = await runPromise;
  return _finalizeOuterRunReply(message.containerId, result, state, options);
}

/** Cancels every candidate container ID without skipping mismatches. */
async function _cancelTargetContainers(
  targetIds: readonly string[],
  cancelSlot: (containerId: string) => Promise<void>,
): Promise<boolean> {
  const outcomes = await Promise.all(
    targetIds.map(async (targetId) => {
      try {
        await cancelSlot(targetId);
        return true;
      } catch {
        return false;
      }
    }),
  );
  return outcomes.length > 0 && outcomes.every(Boolean);
}

/** Collects deduplicated candidate container IDs to stop on cancel. */
function _collectCancelTargetIds(
  stateContainerId: string | undefined,
  messageContainerId: string,
): string[] {
  return [
    ...new Set(
      [stateContainerId, messageContainerId].filter((id): id is string => {
        return id !== undefined;
      }),
    ),
  ];
}

/** Handles `"cancel"` by aborting, revoking relay, and stopping targets. */
async function _handleOuterCancelOp(
  message: Readonly<
    Extract<z.infer<typeof CONTROL_MSG_SCHEMA>, { op: "cancel" }>
  >,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): Promise<ControlReply> {
  state.nativeCancelled = true;
  if (!state.slotAbortController.signal.aborted) {
    state.slotAbortController.abort(new Error("Outer trial cancelled."));
  }
  options.revokeRelay?.();
  const targetIds = _collectCancelTargetIds(
    state.containerId,
    message.containerId,
  );
  const cancelStopOk = await _cancelTargetContainers(
    targetIds,
    options.cancelSlot,
  );
  await state.inFlightRun?.catch(() => {});
  const idMatched =
    state.containerId !== undefined &&
    state.containerId === message.containerId;
  const stopConfirmed =
    idMatched && cancelStopOk && (state.slotResult?.stopConfirmed ?? false);
  if (!stopConfirmed) {
    return {
      accepted: false,
      reason: idMatched ? "stop_unconfirmed" : "container_id_mismatch",
    };
  }
  const replayReady = await _installReplayPostStop(
    message.containerId,
    state,
    options,
  );
  return replayReady
    ? { accepted: true, status: "cancelled" }
    : { accepted: false, reason: "replay_install_failed" };
}

/** Handles `"setup"` by verifying `/app` writability and pre-entry setup. */
async function _handleOuterSetupOp(
  message: Readonly<
    Extract<z.infer<typeof CONTROL_MSG_SCHEMA>, { op: "setup" }>
  >,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): Promise<ControlReply> {
  if (state.setupDone) {
    return { accepted: false, reason: "duplicate_setup" };
  }
  if (state.nativeCancelled || state.slotAbortController.signal.aborted) {
    return { accepted: false, reason: "cancelled" };
  }
  try {
    await options.verifyWorkerAppWritable?.(message.containerId);
  } catch {
    return { accepted: false, reason: "app_not_writable" };
  }
  try {
    await options.prepareSlotBeforeRun?.(message.containerId);
  } catch {
    return { accepted: false, reason: "dispatch_rejected" };
  }
  state.setupDone = true;
  state.containerId = message.containerId;
  return { accepted: true, status: "ready" };
}

/** Handles one validated message on the host-only outer control socket. */
export async function handleOuterControlMessage(
  rawText: string,
  token: string,
  state: OuterControlState,
  options: Readonly<OuterControlOptions>,
): Promise<ControlReply> {
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch {
    return { accepted: false, reason: "invalid_json" };
  }
  const parsed = CONTROL_MSG_SCHEMA.safeParse(rawJson);
  if (
    !parsed.success ||
    !_tokensEqual(parsed.data.token, token) ||
    parsed.data.arm !== options.slot.arm ||
    parsed.data.model !== options.slot.model
  ) {
    return { accepted: false, reason: "pin_mismatch" };
  }
  const message = parsed.data;
  if (message.op === "setup") {
    return _handleOuterSetupOp(message, state, options);
  }
  if (message.op === "cancel") {
    return _handleOuterCancelOp(message, state, options);
  }
  return _handleOuterRunOp(message, state, options);
}
