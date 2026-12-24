import {
  createReadToolDefinition,
  type AgentToolResult,
  type AgentToolUpdateCallback,
  type ExtensionToolContext,
  type ReadOperations,
  type ReadToolDetails,
  type ReadToolInput,
} from "@earendil-works/pi-coding-agent";
import type {
  AdmittedPlanningRead,
  GuardToolContext,
  PlanningGuardRuntime,
  Run,
} from "../../guards/bindGuards/bindGuards.types.ts";
import type { Workspace } from "../../guards/safety/safety.types.ts";
import { checkPlanningLiveness } from "../readPolicy/readPolicyPathHelpers.ts";
import { isPlainRecord } from "../sharedHelpers/jsonObjectHelpers.ts";
import { openVerifiedPlanningReadHandle } from "./openVerifiedPlanningReadHandle.ts";
import { createPinnedReadOperations } from "./createPinnedReadOperations.ts";

const _ALLOWED_READ_KEYS = new Set(["path", "offset", "limit"]);

/** Options for constructing the planning-only handle-pinned `read` override. */
export type CreatePinnedPlanningReadToolOptions = {
  toolContext: GuardToolContext;
  fallbackCwd?: string;
};

type ConsumedPlanningRead = {
  planning: PlanningGuardRuntime;
  run: Run;
  workspace: Workspace;
  admitted: AdmittedPlanningRead;
  assertLive: () => void;
};

type ExecutePinnedPlanningReadOptions = {
  toolContext: GuardToolContext;
  toolCallId: string;
  params: ReadToolInput;
  signal: AbortSignal | undefined;
  onUpdate: AgentToolUpdateCallback<ReadToolDetails | undefined> | undefined;
  ctx: ExtensionToolContext;
};

/** Checks that tool execution `params` match the admitted `read` arguments. */
function _doesParamsMatchAdmission(
  options: Readonly<{
    params: unknown;
    admitted: Readonly<AdmittedPlanningRead>;
  }>,
): boolean {
  const { params, admitted } = options;
  if (!isPlainRecord(params)) {
    return false;
  }
  const keysAllowed = Object.keys(params).every((key) => {
    return _ALLOWED_READ_KEYS.has(key);
  });
  return (
    keysAllowed &&
    params["path"] === admitted.rawPath &&
    params["offset"] === admitted.offset &&
    params["limit"] === admitted.limit
  );
}

/** Creates a per-call liveness assertion for pinned planning reads. */
function _createPinnedReadLivenessAsserter(
  options: Readonly<{
    toolContext: GuardToolContext;
    run: Run;
    ctx: ExtensionToolContext;
    planning: PlanningGuardRuntime;
    workspace: Workspace;
    signal: AbortSignal | undefined;
  }>,
): () => void {
  const {
    toolContext,
    run,
    ctx: context,
    planning,
    workspace,
    signal,
  } = options;
  return (): void => {
    if (signal?.aborted) {
      throw new Error("Operation aborted");
    }
    if (toolContext.getActiveRun() !== run) {
      throw new Error("Blocked planning read: active run changed.");
    }
    const block = checkPlanningLiveness({
      toolContext,
      run,
      ctx: context,
      planning,
      expectedWorkspace: workspace,
    });
    if (block !== undefined) {
      throw new Error(
        block.reason ?? "Blocked planning read: planning session is inactive.",
      );
    }
  };
}

/** Validates active planning context and consumes one-shot read admission. */
function _consumeAdmittedRead(
  options: Readonly<ExecutePinnedPlanningReadOptions>,
): ConsumedPlanningRead {
  const { toolContext, toolCallId, params, signal, ctx: context } = options;
  if (signal?.aborted) {
    throw new Error("Operation aborted");
  }
  const planning = toolContext.planning;
  const run = toolContext.getActiveRun();
  const workspace = planning?.getWorkspace();
  if (planning === undefined || run === undefined || workspace === undefined) {
    throw new Error(
      "Blocked planning read: planning read-only policy is inactive.",
    );
  }
  const assertLive = _createPinnedReadLivenessAsserter({
    toolContext,
    run,
    ctx: context,
    planning,
    workspace,
    signal,
  });
  assertLive();
  const admitted = planning.consumeAdmittedRead({ run, toolCallId });
  if (
    admitted === undefined ||
    admitted.workspace !== workspace ||
    !_doesParamsMatchAdmission({ params, admitted })
  ) {
    throw new Error(
      "Blocked planning read: missing, expired, or mismatched read admission.",
    );
  }
  return { planning, run, workspace, admitted, assertLive };
}

/** Omits unsupported image payloads before pi serializes planning events. */
function _omitUnsupportedImageBytes(
  result: Readonly<AgentToolResult<ReadToolDetails | undefined>>,
): AgentToolResult<ReadToolDetails | undefined> {
  if (result.details?.imageUnsupportedByModel === undefined) {
    return result;
  }
  return {
    content: result.content.filter((block) => {
      return block.type !== "image";
    }),
    details: result.details,
  };
}

/** Runs pi's stock `read` executor over `operations` and closes the handle. */
async function _runStockReaderAndCloseHandle(
  options: Readonly<{
    workspaceCwd: string;
    operations: ReadOperations;
    closeHandle: () => Promise<void>;
    assertLive: () => void;
    call: Readonly<ExecutePinnedPlanningReadOptions>;
  }>,
): Promise<AgentToolResult<ReadToolDetails | undefined>> {
  const { workspaceCwd, operations, closeHandle, assertLive, call } = options;
  let hasPrimaryError = false;
  try {
    const stockReader = createReadToolDefinition(workspaceCwd, { operations });
    const result = await stockReader.execute(
      call.toolCallId,
      call.params,
      call.signal,
      call.onUpdate,
      call.ctx,
    );
    assertLive();
    return _omitUnsupportedImageBytes(result);
  } catch (error: unknown) {
    hasPrimaryError = true;
    throw error;
  } finally {
    if (hasPrimaryError) {
      await closeHandle().catch(() => {
        return undefined;
      });
    } else {
      await closeHandle();
    }
  }
}

/** Executes one stock `read` call strictly from a verified open handle. */
async function _executePinnedPlanningRead(
  options: Readonly<ExecutePinnedPlanningReadOptions>,
): Promise<AgentToolResult<ReadToolDetails | undefined>> {
  const { planning, run, workspace, admitted, assertLive } =
    _consumeAdmittedRead(options);
  return run.trackInFlight(
    (async (): Promise<AgentToolResult<ReadToolDetails | undefined>> => {
      const { fileHandle, openedStats } = await openVerifiedPlanningReadHandle({
        workspace,
        ctx: options.ctx,
        planning,
        admitted,
        assertLive,
      });
      const { operations, closeHandle } = createPinnedReadOperations({
        fileHandle,
        openedStats,
        assertLive,
      });
      return _runStockReaderAndCloseHandle({
        workspaceCwd: workspace.cwd,
        operations,
        closeHandle,
        assertLive,
        call: options,
      });
    })(),
  );
}

/**
 * Creates pi 1.8.0's stock `read` tool definition with execution bound to a
 * verified `O_NOFOLLOW` single-link regular-file handle for planning mode.
 *
 * Preserves pi's exact tool name, description, parameters, prompt snippet,
 * guidelines, output schema, paging, truncation, and renderers while closing
 * every handle on all outcomes and omitting unsupported image payloads.
 */
export function createPinnedPlanningReadTool(
  options: Readonly<CreatePinnedPlanningReadToolOptions>,
): ReturnType<typeof createReadToolDefinition> {
  const baseDefinition = createReadToolDefinition(options.fallbackCwd ?? "");
  return {
    ...baseDefinition,
    execute: (toolCallId, params, signal, onUpdate, context) => {
      return _executePinnedPlanningRead({
        toolContext: options.toolContext,
        toolCallId,
        params,
        signal,
        onUpdate,
        ctx: context,
      });
    },
  };
}
