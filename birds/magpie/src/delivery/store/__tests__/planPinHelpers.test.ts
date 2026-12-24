import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import {
  createInitialProgress,
  createPlanHarness,
} from "../../../planning/store/__tests__/storeTestHelpers.ts";
import { NEW_RUN_REMEDY } from "../../../planning/store/store.constants.ts";
import type { SavedPlan } from "../../../planning/store/store.types.ts";
import { saveProgress } from "../../../planning/store/storeHelpers.ts";
import {
  DELIVERY_CHECKS,
  DELIVERY_TASKS,
} from "../../__tests__/buildRecordTestHelpers.ts";
import {
  createWorkspaceBuild,
  seedApprovedPlan,
  seedDecidedPlan,
  seedPendingPlan,
} from "../../__tests__/deliveryTestHelpers.ts";
import type { BuildRecord } from "../../records/delivery.types.ts";
import {
  assertPlanPins,
  openApprovedPlan,
  type ApprovedPlan,
} from "../planPinHelpers.ts";
import { NEW_BUILD_REMEDY } from "../storeHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

type PlanHarness = Awaited<ReturnType<typeof createPlanHarness>>;

type BuildFixture = {
  harness: PlanHarness;
  plan: SavedPlan;
  build: BuildRecord;
};

/** Pins an approved plan in a build the way the controller starts one. */
async function _createPinnedBuild(): Promise<BuildFixture> {
  const harness = await createPlanHarness();
  const plan = await seedApprovedPlan({ fixture: harness });
  const { draft, decision } = plan.files;
  if (
    draft === undefined ||
    decision === undefined ||
    plan.draftSha256 === undefined
  ) {
    throw new Error("Expected an approved plan with pinned files.");
  }
  const build = createWorkspaceBuild({
    scope: harness.scope,
    overrides: {
      planId: plan.runId,
      planPins: { draft, decision, draftSha256: plan.draftSha256 },
    },
  });
  return { harness, plan, build };
}

/** Swaps one plan file for another private file with the given content. */
async function _replacePlanFile(
  options: Readonly<{
    harness: PlanHarness;
    planId: string;
    fileName: string;
    change?: (text: string) => string;
  }>,
): Promise<void> {
  const { harness, planId, fileName, change } = options;
  const filePath = join(harness.home, "plans", planId, fileName);
  const text = await readFile(filePath, "utf8");
  const clonePath = join(harness.root, "clone.json");
  await writeFile(clonePath, change === undefined ? text : change(text));
  await chmod(clonePath, 0o600);
  await rename(clonePath, filePath);
}

describe("openApprovedPlan", () => {
  it("returns the plan, its draft and its receipt", async () => {
    const harness = await createPlanHarness();
    const plan = await seedApprovedPlan({ fixture: harness });

    const approved = await openApprovedPlan({
      scope: harness.scope,
      planId: plan.runId,
    });

    expect(approved).toEqual<ApprovedPlan>({
      plan,
      draft: expect.objectContaining({ plan: { tasks: DELIVERY_TASKS } }),
      receipt: expect.objectContaining({ decision: "approved" }),
    });
    expect(approved.plan.progress.declarations.checks).toEqual(DELIVERY_CHECKS);
  });

  it("refuses a plan that does not exist", async () => {
    const harness = await createPlanHarness();
    const planId = "f".repeat(32);

    await expect(
      openApprovedPlan({ scope: harness.scope, planId }),
    ).rejects.toThrow(`No saved plan ${planId} exists. ${NEW_RUN_REMEDY}`);
  });

  it("refuses a plan with open questions and shows how to go on", async () => {
    const { scope } = await createPlanHarness();
    const plan = await saveProgress({
      scope,
      progress: await createInitialProgress({ scope }),
    });

    await expect(
      openApprovedPlan({ scope, planId: plan.runId }),
    ).rejects.toMatchObject({
      message: `Plan ${plan.runId} still has open questions. Only an approved plan can be built.`,
      fix: expect.stringContaining(
        `magpie --magpie-plan --resume ${plan.runId} --answers`,
      ),
    });
  });

  it("refuses a pending plan and shows how to approve it", async () => {
    const harness = await createPlanHarness();
    const plan = await seedPendingPlan({ fixture: harness });

    await expect(
      openApprovedPlan({ scope: harness.scope, planId: plan.runId }),
    ).rejects.toMatchObject({
      message: `Plan ${plan.runId} is waiting for your decision. Only an approved plan can be built.`,
      fix: `Review it with --status, then run: magpie --magpie-plan --resume ${plan.runId} --approve ${plan.draftSha256}`,
    });
  });

  it("refuses a declined plan", async () => {
    const harness = await createPlanHarness();
    const plan = await seedDecidedPlan({
      fixture: harness,
      decision: "declined",
    });

    await expect(
      openApprovedPlan({ scope: harness.scope, planId: plan.runId }),
    ).rejects.toMatchObject({
      message: `Plan ${plan.runId} was declined. Only an approved plan can be built.`,
      fix: NEW_RUN_REMEDY,
    });
  });

  it.each([
    [
      "draft.json",
      (text: string) => {
        return text.replace("February 30", "February 31");
      },
    ],
    [
      "decision.json",
      (text: string) => {
        return text.replace('"decision":"approved"', '"decision":"declined"');
      },
    ],
  ])("refuses an altered %s", async (fileName, change) => {
    const harness = await createPlanHarness();
    const { runId: planId } = await seedApprovedPlan({ fixture: harness });
    await _replacePlanFile({ harness, planId, fileName, change });

    await expect(
      openApprovedPlan({ scope: harness.scope, planId }),
    ).rejects.toThrow();
  });

  it("refuses files that changed since the approval", async () => {
    const harness = await createPlanHarness();
    const { runId: planId } = await seedApprovedPlan({ fixture: harness });
    await writeFile(harness.datePath, "return 0\n");

    await expect(
      openApprovedPlan({ scope: harness.scope, planId }),
    ).rejects.toThrow(
      `Workspace tree drifted from pinned planning digest. ${NEW_RUN_REMEDY}`,
    );
  });
});

describe("assertPlanPins", () => {
  it("accepts the same plan files although the build changed the project", async () => {
    const { harness, plan, build } = await _createPinnedBuild();
    await writeFile(harness.datePath, "return 0\n");
    await writeFile(join(harness.cwd, "new.ts"), "");

    const approved = await assertPlanPins({ scope: harness.scope, build });

    expect(approved.plan).toEqual(plan);
    expect(approved.draft.plan.tasks).toEqual(DELIVERY_TASKS);
    expect(approved.receipt.decision).toBe("approved");
  });

  it("refuses a decision replaced by an equal one", async () => {
    const { harness, plan, build } = await _createPinnedBuild();
    await _replacePlanFile({
      harness,
      planId: plan.runId,
      fileName: "decision.json",
    });

    await expect(
      assertPlanPins({ scope: harness.scope, build }),
    ).rejects.toThrow(
      `Plan ${plan.runId} was replaced since build ${build.buildId} started. ${NEW_BUILD_REMEDY}`,
    );
  });

  it("refuses a draft replaced by an equal one", async () => {
    const { harness, plan, build } = await _createPinnedBuild();
    await _replacePlanFile({
      harness,
      planId: plan.runId,
      fileName: "draft.json",
    });

    await expect(
      assertPlanPins({ scope: harness.scope, build }),
    ).rejects.toThrow();
  });

  it.each<[string, (pins: BuildRecord["planPins"]) => void]>([
    [
      "draft identity",
      (pins) => {
        pins.draft.identity.ino = "1";
      },
    ],
    [
      "draft file hash",
      (pins) => {
        pins.draft.sha256 = "0".repeat(64);
      },
    ],
    [
      "decision hash",
      (pins) => {
        pins.decision.sha256 = "0".repeat(64);
      },
    ],
    [
      "draft hash",
      (pins) => {
        pins.draftSha256 = "0".repeat(64);
      },
    ],
  ])("refuses another %s", async (_name, change) => {
    const { harness, plan, build } = await _createPinnedBuild();
    const otherBuild = structuredClone(build);
    change(otherBuild.planPins);

    await expect(
      assertPlanPins({ scope: harness.scope, build: otherBuild }),
    ).rejects.toThrow(`Plan ${plan.runId} was replaced`);
  });

  it("refuses a plan that lost its approval", async () => {
    const { harness, build } = await _createPinnedBuild();
    const pending = await seedPendingPlan({ fixture: harness });

    await expect(
      assertPlanPins({
        scope: harness.scope,
        build: { ...build, planId: pending.runId },
      }),
    ).rejects.toThrow(`Plan ${pending.runId} is waiting for your decision.`);
  });
});
