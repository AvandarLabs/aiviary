import type {
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type {
  Admission,
  RevalidationResult,
} from "../../safety/safety.types.ts";
import { makeTimeoutSecondsFromBudget } from "../../shell/makeTimeoutSecondsFromBudget/makeTimeoutSecondsFromBudget.ts";
import {
  isKnownTreeDigest,
  type CheckFailureKind,
} from "../recordsHelpers/recordsHelpers.ts";
import {
  checkLiveAndCwd,
  checkPassLiveness,
  readContextCwd,
  recordIncompleteCheck,
} from "./checkLivenessHelpers.ts";
import type { CheckStepContext, PassRunnerContext } from "./runChecks.types.ts";

type PostRevalidateCheckOptions = {
  step: CheckStepContext;
  capturedCtx: ExtensionContext;
  verifiedRawCwd: string;
  revalidation: RevalidationResult;
};

/** Invokes safety `authorize` with a local bash `ToolCallEvent`. */
async function _authorizeCheckCall(
  step: Readonly<CheckStepContext>,
): Promise<Admission> {
  const { runner, check, toolCallId } = step;
  const toolCallEvent: ToolCallEvent = {
    type: "tool_call",
    toolCallId,
    toolName: "bash",
    input: { command: check.command },
  };
  try {
    return await runner.authorizeFunction({
      workspace: runner.options.run.workspace,
      event: toolCallEvent,
      ctx: runner.authContext,
      remainingMs: runner.options.remainingMs,
      isCurrent: () => {
        return checkPassLiveness(runner).ok;
      },
      ...(runner.options.gitEnv !== undefined
        ? { gitEnv: runner.options.gitEnv }
        : {}),
    });
  } catch {
    return {
      block: true,
      reason: "Blocked: safety authorization failed unexpectedly.",
    };
  }
}

/**
 * Authorizes one check and returns its required `revalidate` callback.
 *
 * Records a denied or aborted ledger row and returns `undefined` on block.
 */
export async function admitCheckOrRecordFailure(
  step: Readonly<CheckStepContext>,
): Promise<(() => Promise<RevalidationResult>) | undefined> {
  const admission = await _authorizeCheckCall(step);
  const postAuth = await checkLiveAndCwd(step.runner);
  if (!postAuth.ok) {
    await recordIncompleteCheck({
      step,
      beforeDigest: "unknown",
      afterDigest: "unknown",
      failureKind: postAuth.failureKind,
      passFailureKind: postAuth.failureKind,
      reason: postAuth.reason,
    });
    return undefined;
  }
  if (admission.block || typeof admission.revalidate !== "function") {
    const reason = admission.block
      ? admission.reason
      : "Refused check execution: safety admission omitted revalidation.";
    await recordIncompleteCheck({
      step,
      beforeDigest: "unknown",
      afterDigest: "unknown",
      failureKind: "denied",
      passFailureKind: "denied",
      reason,
    });
    return undefined;
  }
  return admission.revalidate;
}

/**
 * Runs `checkpoint.tree.scan` and returns either a valid digest or `undefined`.
 *
 * Shared by pre-check and post-check tree stability verification.
 */
export async function tryScanTreeDigest(
  runner: Readonly<PassRunnerContext>,
): Promise<string | undefined> {
  try {
    const digest = await runner.options.run.checkpoint.tree.scan(
      runner.options.run.selection.declarationDigest,
    );
    return isKnownTreeDigest(digest) ? digest : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Scans the workspace tree after waits and verifies stability against the pass.
 *
 * Returns the verified pre-check digest, or `undefined` on failure.
 */
export async function scanBeforeCheck(
  step: Readonly<CheckStepContext>,
): Promise<string | undefined> {
  const beforeDigest = await tryScanTreeDigest(step.runner);
  const liveness = checkPassLiveness(step.runner);
  if (!liveness.ok) {
    await recordIncompleteCheck({
      step,
      beforeDigest: beforeDigest ?? "unknown",
      afterDigest: "unknown",
      failureKind: liveness.failureKind,
      passFailureKind: liveness.failureKind,
      reason: liveness.reason,
    });
    return undefined;
  }
  if (beforeDigest === undefined) {
    await recordIncompleteCheck({
      step,
      beforeDigest: "unknown",
      afterDigest: "unknown",
      failureKind: "scan-error",
      passFailureKind: "scan-error",
      reason: "Workspace tree scan failed before check execution.",
    });
    return undefined;
  }
  if (step.state.passDigest === undefined) {
    step.state.passDigest = beforeDigest;
    return beforeDigest;
  }
  if (beforeDigest !== step.state.passDigest) {
    await recordIncompleteCheck({
      step,
      beforeDigest,
      afterDigest: "unknown",
      failureKind: "scan-error",
      passFailureKind: "drift",
      reason: "Workspace files changed between checks.",
    });
    return undefined;
  }
  return beforeDigest;
}

/** Runs `revalidate` safely, converting unexpected throws into denials. */
function _invokeRevalidationSafely(
  revalidate: () => Promise<RevalidationResult>,
): Promise<RevalidationResult> {
  return revalidate().catch((): RevalidationResult => {
    return {
      ok: false,
      reason: "Blocked: target revalidation failed unexpectedly.",
    };
  });
}

/** Synchronously validates liveness, context/cwd, revalidation, and timeout. */
function _validatePostRevalidateSync(
  options: Readonly<PostRevalidateCheckOptions>,
):
  | { ok: true; timeoutSeconds: number }
  | { ok: false; failureKind: CheckFailureKind; reason: string } {
  const { step, capturedCtx, verifiedRawCwd, revalidation } = options;
  const postLiveness = checkPassLiveness(step.runner);
  if (!postLiveness.ok) {
    return {
      ok: false,
      failureKind: postLiveness.failureKind,
      reason: postLiveness.reason,
    };
  }
  if (
    step.runner.options.ctx !== capturedCtx ||
    readContextCwd(step.runner.options.ctx) !== verifiedRawCwd
  ) {
    return {
      ok: false,
      failureKind: "denied",
      reason:
        "Refused declared checks after switching away from the launch working directory.",
    };
  }
  if (!revalidation.ok) {
    return { ok: false, failureKind: "denied", reason: revalidation.reason };
  }
  const timeoutSeconds = makeTimeoutSecondsFromBudget({
    remainingMs: postLiveness.remainingMs,
  });
  return timeoutSeconds === undefined
    ? {
        ok: false,
        failureKind: "timeout",
        reason: "Run wall-time budget exhausted before check execution.",
      }
    : { ok: true, timeoutSeconds };
}

/**
 * Verifies canonical cwd before target revalidation, then validates timeout.
 *
 * Returns clamped bash timeout seconds, or `undefined` after recording failure.
 */
export async function revalidateAndComputeTimeout(
  options: Readonly<{
    step: CheckStepContext;
    beforeDigest: string;
    revalidate: () => Promise<RevalidationResult>;
  }>,
): Promise<number | undefined> {
  const { step, beforeDigest, revalidate } = options;
  const preRevalidate = await checkLiveAndCwd(step.runner);
  if (!preRevalidate.ok) {
    await recordIncompleteCheck({
      step,
      beforeDigest,
      afterDigest: "unknown",
      failureKind: preRevalidate.failureKind,
      passFailureKind: preRevalidate.failureKind,
      reason: preRevalidate.reason,
    });
    return undefined;
  }
  const capturedCtx = step.runner.options.ctx;
  const verifiedRawCwd = readContextCwd(capturedCtx);
  const revalidation = await _invokeRevalidationSafely(revalidate);
  const checked = _validatePostRevalidateSync({
    step,
    capturedCtx,
    verifiedRawCwd,
    revalidation,
  });
  if (!checked.ok) {
    await recordIncompleteCheck({
      step,
      beforeDigest,
      afterDigest: "unknown",
      failureKind: checked.failureKind,
      passFailureKind: checked.failureKind,
      reason: checked.reason,
    });
    return undefined;
  }
  return checked.timeoutSeconds;
}
