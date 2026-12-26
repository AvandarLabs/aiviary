import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { vi } from "vitest";
import { createCheckpointTempFixture } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { Check } from "../../../guards/evidence/declarations/declarationsHelpers.ts";
import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import { createWorkspace } from "../../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import {
  createWorkspaceBuild,
  seedApprovedPlan,
} from "../../__tests__/deliveryTestHelpers.ts";
import { BUILD_TEST_NONCE } from "../../buildChild/__tests__/buildChildTestHelpers.ts";
import type {
  AskConsent,
  BuildConversation,
  SettledBuildStatus,
} from "../../conversation/buildConversation.types.ts";
import { readGitPins } from "../../gitState/gitStateHelpers/gitStateHelpers.ts";
import { openApprovedPlan } from "../../store/planPinHelpers/planPinHelpers.ts";
import {
  createBuild,
  updateBuild,
} from "../../store/storeHelpers/storeHelpers.ts";
import { captureTreeState } from "../../treeState/treeStateHelpers.ts";
import { BuildStopError } from "../buildStopError.ts";
import { runStep } from "../runStep.ts";
import type { DeliveryContext, RunStepOptions } from "../runStep.types.ts";

/** Check that fails until `src/date.ts` holds the fix. */
export const DATES_CHECK: Check = {
  id: "dates",
  command: `node -e 'process.exit(require("node:fs").readFileSync("src/date.ts", "utf8").includes("fixed") ? 0 : 1)'`,
};

/** Refuses every command, as a person who says no would. */
async function _refuseConsent(): Promise<boolean> {
  return false;
}

/** Creates a saved build in `scope` and the context that its stages share. */
export async function createDeliveryContext(
  options: Readonly<{
    scope: WorkspaceScope;
    entry: string;
    signal?: AbortSignal;
    env?: DeliveryContext["env"];
    askConsent?: AskConsent;
  }>,
): Promise<DeliveryContext> {
  const { scope, entry, env = {}, askConsent = _refuseConsent } = options;
  const plan = await seedApprovedPlan({ fixture: { scope } });
  const startGit = await readGitPins({ scope });
  let build = await createBuild({
    scope,
    build: createWorkspaceBuild({
      scope,
      overrides: { planId: plan.runId, ...(startGit && { startGit }) },
    }),
  });
  return {
    scope,
    entry,
    env,
    signal: options.signal ?? new AbortController().signal,
    plan: await openApprovedPlan({ scope, planId: plan.runId }),
    getBuild: () => {
      return build;
    },
    save: async (update) => {
      build = await updateBuild({
        scope,
        expectedBuild: build,
        nextRecord: {
          ...update(build.record),
          updatedAt: new Date().toISOString(),
        },
      });
    },
    askConsent,
    report: () => {
      return undefined;
    },
  };
}

/** A step whose child is only a script. */
export type FakeStep = {
  /** What the fake child does in place of a real step. */
  onStep: (
    cwd: string,
    step: Parameters<BuildConversation["sendStep"]>[0],
  ) => Promise<Partial<SettledBuildStatus>>;
  signal?: AbortSignal;
  request?: Partial<RunStepOptions>;
  /** Saves the files of the workspace as those that the build starts from. */
  hasStartTree?: boolean;
  /** Runs after the build was saved and before the step starts. */
  beforeStep?: (cwd: string) => Promise<void>;
};

/** Creates a conversation whose steps end the way `onStep` says. */
function _createFakeConversation(
  options: Readonly<
    Pick<FakeStep, "onStep"> & {
      context: DeliveryContext;
      close: BuildConversation["close"];
    }
  >,
): BuildConversation {
  const { context, onStep, close } = options;
  const { cwd } = context.scope;
  return {
    nonce: BUILD_TEST_NONCE,
    sendStep: async (step) => {
      return {
        phase: "settled",
        buildId: context.getBuild().record.buildId,
        nonce: BUILD_TEST_NONCE,
        cwd,
        stepNumber: step.stepNumber,
        outcome: "omitted",
        ...(await onStep(cwd, step)),
      };
    },
    close,
  };
}

/** Runs a step against a fake child in a real workspace and build record. */
export async function runFakeStep(options: Readonly<FakeStep>): Promise<{
  context: DeliveryContext;
  close: ReturnType<typeof vi.fn>;
  result: ReturnType<typeof runStep>;
}> {
  const fixture = await createCheckpointTempFixture();
  await mkdir(join(fixture.cwd, "src"), { recursive: true });
  await writeFile(join(fixture.cwd, "src", "date.ts"), "return null\n");
  const scope = await createWorkspace(fixture);
  const context = await createDeliveryContext({
    scope,
    entry: "/unused/main.ts",
    signal: options.signal,
  });
  if (options.hasStartTree === true) {
    const startTree = await captureTreeState({ scope });
    await context.save((record) => {
      return { ...record, startTree };
    });
  }
  await options.beforeStep?.(scope.cwd);
  const close = vi.fn(async () => {
    return undefined;
  });
  const conversation = _createFakeConversation({
    context,
    onStep: options.onStep,
    close,
  });
  const result = runStep({
    context,
    conversation,
    label: "T1",
    kind: "model",
    checks: [],
    message: "Build T1.",
    ...options.request,
  });
  result.catch(() => {
    return undefined;
  });
  return { context, close, result };
}

/** Returns the error that ended the step. */
export async function getStopError(
  result: ReturnType<typeof runStep>,
): Promise<BuildStopError> {
  const error = await result.then(
    () => {
      return undefined;
    },
    (cause: unknown) => {
      return cause;
    },
  );
  if (!(error instanceof BuildStopError)) {
    throw new Error("The step did not stop the build.", { cause: error });
  }
  return error;
}

/** Returns the stop that ended the step. */
export async function getStop(
  result: ReturnType<typeof runStep>,
): Promise<BuildStopError["stop"]> {
  return (await getStopError(result)).stop;
}
