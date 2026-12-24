import {
  chmod,
  lstat,
  open,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { applyAnswers } from "../../applyAnswers/applyAnswers.ts";
import { revalidatePlan } from "../../decision/decisionHelpers.ts";
import { createPlanningScope } from "../../workspace/workspaceHelpers.ts";
import type { PlanStoreIo } from "../store.types.ts";
import {
  BLOCKING_MARKER_FILENAME,
  DECISION_FILENAME,
  DRAFT_FILENAME,
  PROGRESS_FILENAME,
} from "../store.constants.ts";
import { publishDraft, readPlan, saveProgress } from "../storeHelpers.ts";
import {
  EMPTY_DECLARATIONS,
  FIXED_NOW,
  hashFileBytes,
  makeDraftFixture,
  pathExists,
  writeDatesFile,
} from "./storeFixtureHelpers.ts";
import {
  createInitialProgress,
  createPlanHarness,
} from "./storeTestHelpers.ts";

afterEach(cleanupCheckpointTestFixtures);

describe("store publication regressions and payload safety", () => {
  it("rejects an externally planted decision.json during publishDraft read-back", async () => {
    const harness = await createPlanHarness();
    const initial = await createInitialProgress({
      scope: harness.scope,
      depth: "standard",
      declarations: EMPTY_DECLARATIONS,
    });
    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });
    const runDir = join(harness.home, "plans", created.runId);
    let plantedDecision = false;
    const plantDecisionIo: PlanStoreIo = {
      rename: async (oldPath, newPath) => {
        await rename(oldPath, newPath);
        if (!plantedDecision && String(newPath).endsWith(PROGRESS_FILENAME)) {
          plantedDecision = true;
          const draftSha256 = await hashFileBytes(join(runDir, DRAFT_FILENAME));
          const planted = {
            version: 1,
            runId: created.runId,
            decision: "approved",
            draftSha256,
            workspace: {
              cwd: created.progress.tree.cwd,
              cwdIdentity: created.progress.tree.cwdIdentity,
              sourceMode: "plain",
            },
            treeDigest: created.progress.tree.digest,
            decidedAt: FIXED_NOW,
            source: "flag",
          };
          const decisionPath = join(runDir, DECISION_FILENAME);
          await writeFile(decisionPath, `${JSON.stringify(planted)}\n`, {
            mode: 0o600,
          });
          await chmod(decisionPath, 0o600);
        }
      },
    };
    await expect(
      publishDraft({
        scope: harness.scope,
        expected: created,
        draft: makeDraftFixture({ useDeclaredCheck: false }),
        io: plantDecisionIo,
      }),
    ).rejects.toThrow(/blocked|state|mismatch/i);
    expect(await pathExists(join(runDir, BLOCKING_MARKER_FILENAME))).toBe(true);
    await expect(
      readPlan({ scope: harness.scope, id: created.runId }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);
  });

  it("rejects crossed-cwd saveProgress updates and publishDraft before touching .lock", async () => {
    const harness = await createPlanHarness();
    const initial = await createInitialProgress({ scope: harness.scope });
    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });
    const allResolved = applyAnswers({
      questions: created.progress.questions,
      answers: JSON.stringify({ Q1: "B", Q2: "A" }),
    });
    const answered = await saveProgress({
      scope: harness.scope,
      expected: created,
      progress: { ...created.progress, resolutions: allResolved },
    });

    const otherFixture = await createCheckpointTempFixture();
    await writeDatesFile(otherFixture.cwd);
    const crossedScope = await createPlanningScope({
      cwd: otherFixture.cwd,
      home: harness.home,
      create: false,
    });

    const openedPaths: string[] = [];
    const spyIo: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        openedPaths.push(String(filePath));
        return open(filePath, flags, mode);
      },
    };
    const partialAnswers = applyAnswers({
      questions: created.progress.questions,
      answers: JSON.stringify({ Q1: "B" }),
    });
    await expect(
      saveProgress({
        scope: crossedScope,
        expected: created,
        progress: { ...created.progress, resolutions: partialAnswers },
        io: spyIo,
      }),
    ).rejects.toThrow(/cwd|workspace|--magpie-plan/i);
    await expect(
      publishDraft({
        scope: crossedScope,
        expected: answered,
        draft: makeDraftFixture(),
        io: spyIo,
      }),
    ).rejects.toThrow(/cwd|workspace|--magpie-plan/i);
    expect(openedPaths).toEqual([]);
  });

  it("rejects forged presentPaths on revalidation, __proto__ in omissions, duplicate keys in progress, and mid-scan blocking in revalidatePlan", async () => {
    const harness = await createPlanHarness();
    const initial = await createInitialProgress({ scope: harness.scope });

    // Forged empty presentPaths/pathListing with valid initialPaths+digest.
    await expect(
      saveProgress({
        scope: harness.scope,
        progress: {
          ...initial,
          tree: {
            ...initial.tree,
            presentPaths: [],
            pathListing: {
              paths: [],
              omittedCount: 0,
              excludedCount: 0,
              totalCount: 0,
              byteLength: 0,
            },
          },
        },
      }),
    ).rejects.toThrow(/drift|--magpie-plan/i);

    // Own "__proto__" key in omissions rejected both in-memory and on disk.
    const protoOmissions = JSON.parse('{"__proto__":1}') as Record<
      string,
      number
    >;
    await expect(
      saveProgress({
        scope: harness.scope,
        progress: {
          ...initial,
          tree: { ...initial.tree, omissions: protoOmissions },
        },
      }),
    ).rejects.toThrow(/omissions|forbidden|invalid/i);

    const created = await saveProgress({
      scope: harness.scope,
      progress: initial,
    });
    const runDir = join(harness.home, "plans", created.runId);
    const progressPath = join(runDir, PROGRESS_FILENAME);
    const validProgressText = await readFile(progressPath, "utf8");

    const protoOnDiskText = validProgressText.replace(
      '"omissions":{}',
      '"omissions":{"__proto__":1}',
    );
    expect(protoOnDiskText).not.toBe(validProgressText);
    await writeFile(progressPath, protoOnDiskText, { mode: 0o600 });
    await chmod(progressPath, 0o600);
    await expect(
      readPlan({ scope: harness.scope, id: created.runId }),
    ).rejects.toThrow(/duplicate|forbidden|omissions/i);

    // Duplicate top-level key in progress.json rejected on readPlan.
    const duplicateKeyText = validProgressText.replace(
      '{"version":1,',
      '{"version":1,"version":1,',
    );
    await writeFile(progressPath, duplicateKeyText, { mode: 0o600 });
    await chmod(progressPath, 0o600);
    await expect(
      readPlan({ scope: harness.scope, id: created.runId }),
    ).rejects.toThrow(/duplicate|forbidden/i);

    await writeFile(progressPath, validProgressText, { mode: 0o600 });
    await chmod(progressPath, 0o600);

    // Mid-scan blocking marker placed after initial read is caught.
    const reloaded = await readPlan({
      scope: harness.scope,
      id: created.runId,
    });
    let plantedAfterFirstRead = false;
    let progressLstatCount = 0;
    const midScanBlockIo: PlanStoreIo = {
      lstat: (async (filePath, options) => {
        const result = await lstat(filePath, options);
        if (String(filePath) === progressPath) {
          progressLstatCount += 1;
          if (!plantedAfterFirstRead && progressLstatCount === 3) {
            plantedAfterFirstRead = true;
            const markerPath = join(runDir, BLOCKING_MARKER_FILENAME);
            await writeFile(markerPath, '{"version":1}\n', { mode: 0o600 });
            await chmod(markerPath, 0o600);
          }
        }
        return result;
      }) as typeof lstat,
    };
    await expect(
      revalidatePlan({
        scope: harness.scope,
        plan: reloaded,
        io: midScanBlockIo,
      }),
    ).rejects.toThrow(/blocked|--magpie-plan/i);
    expect(plantedAfterFirstRead).toBe(true);
  });
});
