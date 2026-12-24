import {
  open,
  readFile,
  readdir,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupCheckpointTestFixtures } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { applyAnswers } from "../../applyAnswers/applyAnswers.ts";
import * as workspaceHelpers from "../../workspace/workspaceHelpers.ts";
import type { PlanStoreIo, SaveProgressOptions } from "../store.types.ts";
import {
  BLOCKING_MARKER_FILENAME,
  PROGRESS_FILENAME,
} from "../store.constants.ts";
import { saveProgress } from "../storeHelpers.ts";
import { pathExists, wrapFileHandle } from "./storeFixtureHelpers.ts";
import {
  createInitialProgress,
  createPlanHarness,
} from "./storeTestHelpers.ts";

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupCheckpointTestFixtures();
});

async function _createProgressUpdate(): Promise<{
  harness: Awaited<ReturnType<typeof createPlanHarness>>;
  runDirectory: string;
  update: SaveProgressOptions;
}> {
  const harness = await createPlanHarness();
  const initial = await createInitialProgress({ scope: harness.scope });
  const saved = await saveProgress({ scope: harness.scope, progress: initial });
  const resolutions = applyAnswers({
    questions: saved.progress.questions,
    answers: '{"Q1":"B"}',
  });
  return {
    harness,
    runDirectory: join(harness.home, "plans", saved.runId),
    update: {
      scope: harness.scope,
      expected: saved,
      progress: { ...saved.progress, resolutions },
    },
  };
}

function _createTempReplacementIo(
  options: Readonly<{ root: string; stage: "open" | "sync" }>,
): { io: PlanStoreIo; replacement: { tempPath: string; movedTemp: string } } {
  const movedTemp = join(options.root, "original-temp");
  const replacement = { tempPath: "", movedTemp };
  const replaceTemp = async () => {
    await rename(replacement.tempPath, movedTemp);
    await writeFile(replacement.tempPath, "replacement must survive", {
      mode: 0o600,
    });
  };
  const io: PlanStoreIo = {
    open: async (filePath, flags, mode) => {
      const handle = await open(filePath, flags, mode);
      if (!String(filePath).endsWith(".tmp")) {
        return handle;
      }
      replacement.tempPath = String(filePath);
      if (options.stage === "open") {
        await replaceTemp();
        return handle;
      }
      return wrapFileHandle({
        handle,
        onSync: async () => {
          await replaceTemp();
          throw new Error("Injected temp sync failure");
        },
      });
    },
  };
  return { io, replacement };
}

describe("temp publication directory and inode integrity", () => {
  it("creates no workspace temp after a run directory swap during revalidation", async () => {
    const { harness, runDirectory, update } = await _createProgressUpdate();
    const movedDirectory = join(harness.root, "held-run");
    const originalBytes = await readFile(join(runDirectory, PROGRESS_FILENAME));
    const scanPlanTree = workspaceHelpers.scanPlanTree;
    vi.spyOn(workspaceHelpers, "scanPlanTree").mockImplementationOnce(
      async (options) => {
        const tree = await scanPlanTree(options);
        await rename(runDirectory, movedDirectory);
        await symlink(harness.cwd, runDirectory);
        return tree;
      },
    );
    const tempOpens: string[] = [];
    const io: PlanStoreIo = {
      open: async (filePath, flags, mode) => {
        if (String(filePath).endsWith(".tmp")) {
          tempOpens.push(String(filePath));
        }
        return open(filePath, flags, mode);
      },
    };

    await expect(saveProgress({ ...update, io })).rejects.toThrow(
      /directory|symlink/i,
    );
    expect(tempOpens).toEqual([]);
    expect(await readdir(harness.cwd)).toEqual(["src"]);
    expect(await readFile(join(movedDirectory, PROGRESS_FILENAME))).toEqual(
      originalBytes,
    );
  });

  it.each(["open", "sync"] as const)(
    "preserves a replacement temp inode swapped during %s",
    async (stage) => {
      const { harness, runDirectory, update } = await _createProgressUpdate();
      const { io, replacement } = _createTempReplacementIo({
        root: harness.root,
        stage,
      });

      await expect(saveProgress({ ...update, io })).rejects.toThrow(
        /identity|blocked|sync/i,
      );
      expect(await readFile(replacement.tempPath, "utf8")).toBe(
        "replacement must survive",
      );
      expect(
        await pathExists(join(runDirectory, BLOCKING_MARKER_FILENAME)),
      ).toBe(true);
      if (stage === "open") {
        expect(await readFile(replacement.movedTemp, "utf8")).toBe("");
      }
      expect(
        JSON.parse(
          await readFile(join(runDirectory, PROGRESS_FILENAME), "utf8"),
        ).resolutions,
      ).toEqual([]);
    },
  );
});
