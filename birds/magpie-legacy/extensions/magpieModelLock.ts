import { assertBirdSession } from "@avandar/aiviary-core";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { MAGPIE_MODEL } from "../src/model/MagpieModelHelpers/MagpieModelHelpers.ts";
import { restoreMagpieModel } from "../src/model/restoreMagpieModel/restoreMagpieModel.ts";

type ModelRef = Readonly<{ provider: string; id: string }> | undefined;

type LockState = {
  isRestoring: boolean;
  isUnavailable: boolean;
};

const UNAVAILABLE_MESSAGE = `Magpie Legacy could not restore ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}.`;

/** Returns true when `model` matches Magpie's fixed provider and ID. */
function _isLockedModel(model: ModelRef): boolean {
  return (
    model !== undefined &&
    model.provider === MAGPIE_MODEL.provider &&
    model.id === MAGPIE_MODEL.id
  );
}

/** Validates an in-session switch target inside the active session directory. */
async function _validateSessionSwitch(
  targetSessionFile: string | undefined,
  ctx: ExtensionContext,
): Promise<{ cancel: true } | undefined> {
  const sessionDir = ctx.sessionManager.getSessionDir();
  if (targetSessionFile === undefined || sessionDir === "") {
    ctx.ui.notify(
      "Magpie Legacy blocked switching to an unconfined session.",
      "error",
    );
    return { cancel: true };
  }
  const rawPackageDir = process.env["PI_PACKAGE_DIR"];
  try {
    await assertBirdSession({
      sessionDir,
      target: targetSessionFile,
      packageDir:
        rawPackageDir !== undefined && rawPackageDir !== ""
          ? rawPackageDir
          : undefined,
    });
    return undefined;
  } catch (error: unknown) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    ctx.ui.notify(`Magpie Legacy blocked session switch${detail}`, "error");
    return { cancel: true };
  }
}

type EnforceModelLockOptions = {
  pi: ExtensionAPI;
  state: LockState;
  currentModel: ModelRef;
  ctx: ExtensionContext;
};

/** Reasserts Magpie's locked model and updates `state.isUnavailable`. */
async function _enforceModelLock(
  options: Readonly<EnforceModelLockOptions>,
): Promise<void> {
  const { pi, state, currentModel, ctx } = options;
  if (state.isRestoring) {
    return;
  }
  if (_isLockedModel(currentModel)) {
    state.isUnavailable = false;
    return;
  }
  state.isRestoring = true;
  try {
    const result = await restoreMagpieModel({
      currentModel: currentModel ?? { provider: "", id: "" },
      availableModels: ctx.scopedModels,
      setModel: (model) => {
        return pi.setModel(model);
      },
    });
    state.isUnavailable = result === "unavailable";
    if (state.isUnavailable) {
      ctx.ui.notify(UNAVAILABLE_MESSAGE, "error");
    }
  } finally {
    state.isRestoring = false;
  }
}

/** Returns true when generation must be blocked because the lock is unsatisfied. */
function _isGenerationBlocked(
  state: Readonly<LockState>,
  ctx: ExtensionContext,
): boolean {
  return state.isUnavailable || !_isLockedModel(ctx.model);
}

/**
 * Called by pi to keep Magpie on its fixed local model, block session switches
 * outside its validated session directory before open, and prevent generation
 * when restoration is unavailable.
 */
export default function magpieModelLock(pi: ExtensionAPI): void {
  const state: LockState = { isRestoring: false, isUnavailable: false };

  pi.on("session_before_switch", async (event, ctx) => {
    if (event.reason === "new") {
      return undefined;
    }
    return _validateSessionSwitch(event.targetSessionFile, ctx);
  });
  pi.on("session_start", async (_event, ctx) => {
    await _enforceModelLock({ pi, state, currentModel: ctx.model, ctx });
  });
  pi.on("model_select", async (event, ctx) => {
    await _enforceModelLock({ pi, state, currentModel: event.model, ctx });
  });
  pi.on("input", async (_event, ctx) => {
    if (_isGenerationBlocked(state, ctx)) {
      await _enforceModelLock({ pi, state, currentModel: ctx.model, ctx });
    }
    return _isGenerationBlocked(state, ctx)
      ? { action: "handled" }
      : { action: "continue" };
  });

  const onAgentRun = (_event: unknown, ctx: ExtensionContext): void => {
    if (_isGenerationBlocked(state, ctx)) {
      ctx.ui.notify(UNAVAILABLE_MESSAGE, "error");
      ctx.abort();
    }
  };
  pi.on("before_agent_start", onAgentRun);
  pi.on("agent_start", onAgentRun);
}
