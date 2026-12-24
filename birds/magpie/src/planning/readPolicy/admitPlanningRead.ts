import { join } from "node:path";
import type {
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import type {
  EvaluateToolCallOptions,
  GuardToolCallOutcome,
  PlanningGuardRuntime,
  Run,
} from "../../guards/bindGuards/bindGuards.types.ts";
import {
  createNestedRepoChecker,
  validateRelativePathSegments,
} from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import type {
  FileIdentity,
  Workspace,
} from "../../guards/safety/safety.types.ts";
import { isSafePlanningRelativePath } from "../records/recordsPathHelpers.ts";
import { isPlainRecord } from "../sharedHelpers/jsonObjectHelpers.ts";
import type { RunPlanningAdmissionOptions } from "./readPolicy.types.ts";
import {
  assertPlanningScopeLive,
  checkPlanningLiveness,
  inspectSafeReadLeaf,
  verifyPiReadAgreement,
  verifyPostWaitFileIdentity,
  walkPlanningParents,
} from "./readPolicyPathHelpers.ts";

const _ALLOWED_READ_KEYS = new Set(["path", "offset", "limit"]);

/** Checks that an optional read paging argument is a positive safe integer. */
function _isValidReadPagingValue(value: unknown): value is number | undefined {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 1)
  );
}

/** Extracts a validated plain input object with only allowed `read` keys. */
function _asAllowedReadRecord(
  input: unknown,
):
  | { ok: true; record: Record<string, unknown> }
  | { ok: false; reason: string } {
  if (!isPlainRecord(input)) {
    return {
      ok: false,
      reason: "Blocked planning read: input must be an object.",
    };
  }
  const hasUnknownKey = Object.keys(input).some((key) => {
    return !_ALLOWED_READ_KEYS.has(key);
  });
  return hasUnknownKey
    ? { ok: false, reason: "Blocked planning read: unsupported input key." }
    : { ok: true, record: input };
}

type ValidatedStockReadInput = {
  rawPath: string;
  offset: number | undefined;
  limit: number | undefined;
};

/** Validates stock `read` input shape, paging integers, and lexical path. */
function _validateStockReadInput(
  event: Readonly<ToolCallEvent>,
): ({ ok: true } & ValidatedStockReadInput) | { ok: false; reason: string } {
  if (event.toolName !== "read") {
    return {
      ok: false,
      reason:
        "Magpie planning mode allows only stock read of eligible workspace files.",
    };
  }
  if (typeof event.toolCallId !== "string" || event.toolCallId.trim() === "") {
    return {
      ok: false,
      reason: "Blocked planning read: toolCallId is missing.",
    };
  }
  const inputRecord = _asAllowedReadRecord(event.input);
  if (!inputRecord.ok) {
    return inputRecord;
  }
  const rawPath = inputRecord.record["path"];
  if (typeof rawPath !== "string" || !isSafePlanningRelativePath(rawPath)) {
    return {
      ok: false,
      reason:
        "Blocked planning read: path must be a safe workspace-relative file path.",
    };
  }
  const rawOffset = inputRecord.record["offset"];
  const rawLimit = inputRecord.record["limit"];
  if (
    !_isValidReadPagingValue(rawOffset) ||
    !_isValidReadPagingValue(rawLimit)
  ) {
    return {
      ok: false,
      reason:
        "Blocked planning read: offset and limit must be positive integers.",
    };
  }
  return { ok: true, rawPath, offset: rawOffset, limit: rawLimit };
}

/** Blocks with `safetyBlocks` increment when the run is still live. */
function _recordPolicyBlock(
  options: Readonly<{ run: Run; reason: string }>,
): ToolCallEventResult {
  if (
    !options.run.isSettled() &&
    !options.run.isDisposed() &&
    options.run.getStopReason() === undefined
  ) {
    options.run.incrementSafetyBlocks();
  }
  return { block: true, reason: options.reason };
}

/** Verifies scope and exact membership in freshly enumerated present files. */
async function _verifyEnumeratedPresentPath(
  options: Readonly<RunPlanningAdmissionOptions>,
): Promise<ToolCallEventResult | undefined> {
  const {
    workspace,
    ctx: context,
    planning,
    rawPath,
    run,
    checkLiveness,
  } = options;
  await assertPlanningScopeLive({ workspace, ctx: context, planning });
  const afterScope = checkLiveness();
  if (afterScope !== undefined) {
    return afterScope;
  }
  const enumeration = await planning.enumerateDetailedFn({
    workspace,
    gitEnv: planning.gitEnv,
  });
  const afterEnum = checkLiveness();
  if (afterEnum !== undefined) {
    return afterEnum;
  }
  const isPresentEligible =
    enumeration.paths.includes(rawPath) &&
    !enumeration.absentPaths.has(rawPath);
  return isPresentEligible
    ? undefined
    : _recordPolicyBlock({
        run,
        reason:
          "Blocked planning read: file is not an eligible present workspace file.",
      });
}

type VerifyLeafRecheckOptions = {
  workspace: Workspace;
  ctx: ExtensionContext;
  toolCallId: string;
  rawPath: string;
  offset: number | undefined;
  limit: number | undefined;
  segments: string[];
  expectedPath: string;
  expectedIdentity: FileIdentity;
  planning: PlanningGuardRuntime;
  run: Run;
  checkLiveness: () => ToolCallEventResult | undefined;
};

/** Runs `pi-read` agreement, post-wait recheck, and pins admission ticket. */
async function _verifyLeafResolutionAndRecheck(
  options: Readonly<VerifyLeafRecheckOptions>,
): Promise<GuardToolCallOutcome> {
  const { run, checkLiveness } = options;
  const piReadError = await verifyPiReadAgreement(options);
  const afterPiRead = checkLiveness();
  if (afterPiRead !== undefined) {
    return afterPiRead;
  }
  if (piReadError !== undefined) {
    return _recordPolicyBlock({ run, reason: piReadError });
  }
  const postWaitError = await verifyPostWaitFileIdentity(options);
  const afterFinal = checkLiveness();
  if (afterFinal !== undefined) {
    return afterFinal;
  }
  if (postWaitError !== undefined) {
    return _recordPolicyBlock({ run, reason: postWaitError });
  }
  const recorded = options.planning.recordAdmittedRead({
    run,
    toolCallId: options.toolCallId,
    admission: {
      rawPath: options.rawPath,
      offset: options.offset,
      limit: options.limit,
      segments: options.segments,
      canonicalPath: options.expectedPath,
      identity: options.expectedIdentity,
      workspace: options.workspace,
    },
  });
  return recorded
    ? undefined
    : _recordPolicyBlock({
        run,
        reason: "Blocked planning read: duplicate or inactive read admission.",
      });
}

/** Runs component walk, `pi-read` agreement, and final post-wait check. */
async function _verifyWalkAndIdentity(
  options: Readonly<RunPlanningAdmissionOptions>,
): Promise<GuardToolCallOutcome> {
  const {
    workspace,
    ctx: context,
    planning,
    rawPath,
    run,
    checkLiveness,
  } = options;
  const segments = validateRelativePathSegments(rawPath);
  const parentBlock = await walkPlanningParents({
    workspace,
    parentSegments: segments.slice(0, -1),
    nestedRepoChecker: createNestedRepoChecker(planning.gitEnv),
    checkLiveness,
  });
  if (parentBlock !== undefined) {
    return parentBlock;
  }
  const leafPath = join(workspace.cwd, ...segments);
  const leaf = await inspectSafeReadLeaf({ workspace, leafPath });
  const afterLeaf = checkLiveness();
  if (afterLeaf !== undefined) {
    return afterLeaf;
  }
  if (!leaf.ok) {
    return _recordPolicyBlock({ run, reason: leaf.reason });
  }
  return _verifyLeafResolutionAndRecheck({
    workspace,
    ctx: context,
    toolCallId: options.toolCallId,
    rawPath,
    offset: options.offset,
    limit: options.limit,
    segments,
    expectedPath: leaf.canonicalPath,
    expectedIdentity: leaf.identity,
    planning,
    run,
    checkLiveness,
  });
}

/** Executes tracked async planning read checks with fail-closed catch. */
async function _runTrackedPlanningReadChecks(
  options: Readonly<RunPlanningAdmissionOptions>,
): Promise<GuardToolCallOutcome> {
  try {
    return await options.run.trackInFlight(
      (async (): Promise<GuardToolCallOutcome> => {
        const enumBlock = await _verifyEnumeratedPresentPath(options);
        if (enumBlock !== undefined) {
          return enumBlock;
        }
        return _verifyWalkAndIdentity(options);
      })(),
    );
  } catch {
    return _recordPolicyBlock({
      run: options.run,
      reason:
        "Magpie blocked planning read because workspace eligibility could not be verified.",
    });
  }
}

type ReadyPlanningContextResult =
  | {
      ok: true;
      planning: PlanningGuardRuntime;
      run: Run;
      workspace: Workspace;
      checkLiveness: () => ToolCallEventResult | undefined;
    }
  | { ok: false; block: ToolCallEventResult };

/** Extracts ready planning context or returns an immediate block outcome. */
function _getReadyPlanningContext(
  options: Readonly<EvaluateToolCallOptions>,
): ReadyPlanningContextResult {
  const { toolContext, ctx: context } = options;
  const planning = toolContext.planning;
  const run = toolContext.getActiveRun();
  if (planning === undefined || run === undefined) {
    return {
      ok: false,
      block: {
        block: true,
        reason: "Magpie blocked tool execution outside an active planning run.",
      },
    };
  }
  const workspace = planning.getWorkspace();
  if (!planning.isReady() || workspace === undefined) {
    return {
      ok: false,
      block: _recordPolicyBlock({
        run,
        reason:
          "Magpie blocked tool execution because planning read-only policy is not ready.",
      }),
    };
  }
  const checkLiveness = (): ToolCallEventResult | undefined => {
    return checkPlanningLiveness({
      toolContext,
      run,
      ctx: context,
      planning,
      expectedWorkspace: workspace,
    });
  };
  const preBlock = checkLiveness();
  return preBlock !== undefined
    ? { ok: false, block: preBlock }
    : { ok: true, planning, run, workspace, checkLiveness };
}

/**
 * Evaluates a `tool_call` in planning mode under deny-by-default rules.
 *
 * Admits only stock `read` calls with valid positive integer paging (when
 * present) targeting an exact enumerated present eligible regular file whose
 * safe component walk, `makeWorkspacePathFromInput` (`pi-read`) resolution,
 * and post-wait filesystem identity all agree. Converts every error into an
 * explicit `{ block: true, reason }` without mutating `event.input`.
 */
export async function admitPlanningRead(
  options: Readonly<EvaluateToolCallOptions>,
): Promise<GuardToolCallOutcome> {
  const ready = _getReadyPlanningContext(options);
  if (!ready.ok) {
    return ready.block;
  }
  const parsedInput = _validateStockReadInput(options.event);
  if (!parsedInput.ok) {
    return _recordPolicyBlock({ run: ready.run, reason: parsedInput.reason });
  }
  return _runTrackedPlanningReadChecks({
    toolContext: options.toolContext,
    run: ready.run,
    ctx: options.ctx,
    planning: ready.planning,
    workspace: ready.workspace,
    toolCallId: options.event.toolCallId,
    rawPath: parsedInput.rawPath,
    offset: parsedInput.offset,
    limit: parsedInput.limit,
    checkLiveness: ready.checkLiveness,
  });
}
