import { constants as fsConstants } from "node:fs";
import {
  link,
  open,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanupCheckpointTestFixtures,
  createCheckpointTempFixture,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { PlanStoreIo, SavedPlan } from "../../store/store.types.ts";
import { readPlan } from "../../store/storeHelpers.ts";
import {
  writeDatesFile,
  wrapFileHandle,
  pathExists,
} from "../../store/__tests__/storeFixtureHelpers.ts";
import {
  createPendingPlan,
  createPlanHarness,
  createRealBaselineRun,
} from "../../store/__tests__/storeTestHelpers.ts";
import * as workspaceHelpers from "../../workspace/workspaceHelpers.ts";
import { decidePlan } from "../decisionHelpers.ts";
import type { DecidePlanOptions } from "../decision.types.ts";

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupCheckpointTestFixtures();
});

function _createStageIo(
  options: Readonly<{
    onOpen?: (tempPath: string) => Promise<void>;
    onSync?: () => Promise<void>;
  }>,
): PlanStoreIo {
  return {
    open: async (filePath, flags, mode) => {
      const handle = await open(filePath, flags, mode);
      if (
        !String(filePath).includes(".decision-") ||
        typeof flags !== "number" ||
        (flags & fsConstants.O_CREAT) === 0
      ) {
        return handle;
      }
      await options.onOpen?.(String(filePath));
      return wrapFileHandle({
        handle,
        onSync: async () => {
          await options.onSync?.();
          await handle.sync();
        },
      });
    },
  };
}

function _createApprovalOptions(
  pending: Readonly<SavedPlan>,
): Pick<DecidePlanOptions, "expected" | "decision" | "digest" | "source"> {
  return {
    expected: pending,
    decision: "approved" as const,
    digest: pending.draftSha256 ?? "",
    source: "flag" as const,
  };
}

describe("decision staging revalidation", () => {
  it("rejects a persistent same-size tracked edit made when the decision temp opens", async () => {
    const harness = await createPlanHarness({ git: true });
    const pending = await createPendingPlan({ scope: harness.scope });
    const io = _createStageIo({
      onOpen: async () => {
        await writeFile(harness.datePath, "return true\n", "utf8");
      },
    });
    await expect(
      decidePlan({
        scope: harness.scope,
        ..._createApprovalOptions(pending),
        io,
      }),
    ).rejects.toThrow(/tree drifted.*--magpie-plan/i);
    expect(await readdir(join(harness.home, "plans", pending.runId))).toEqual([
      "draft.json",
      "progress.json",
    ]);
    const saved = await readPlan({ scope: harness.scope, id: pending.runId });
    expect(saved.state).toBe("pending");
    expect(saved.receipt).toBeUndefined();
  });

  it("rejects historical evidence removed before syncing the staged decision", async () => {
    const fixture = await createCheckpointTempFixture();
    await writeDatesFile(fixture.cwd);
    const scope = await workspaceHelpers.createPlanningScope({
      cwd: fixture.cwd,
      home: fixture.birdHome,
      create: false,
    });
    const { baseline, runDirectory } = await createRealBaselineRun({
      cwd: fixture.cwd,
      packageDir: fixture.packageDir,
      scope,
    });
    const pending = await createPendingPlan({ scope, baseline });
    const io = _createStageIo({
      onSync: async () => {
        await unlink(join(runDirectory, "ledger.jsonl"));
      },
    });
    await expect(
      decidePlan({ scope, ..._createApprovalOptions(pending), io }),
    ).rejects.toThrow(/baseline failed revalidation.*--magpie-plan/i);
    expect(
      await readdir(join(fixture.birdHome, "plans", pending.runId)),
    ).toEqual(["draft.json", "progress.json"]);
    const saved = await readPlan({ scope, id: pending.runId });
    expect(saved.state).toBe("pending");
    expect(saved.receipt).toBeUndefined();
  });

  it("scans once and publishes one decision when staging leaves the workspace unchanged", async () => {
    const harness = await createPlanHarness({ git: true });
    const pending = await createPendingPlan({ scope: harness.scope });
    const scan = vi.spyOn(workspaceHelpers, "scanPlanTree");
    const linkFile = vi.fn(link);
    const approved = await decidePlan({
      scope: harness.scope,
      ..._createApprovalOptions(pending),
      io: { link: linkFile },
    });
    expect(approved.receipt?.decision).toBe("approved");
    expect(scan).toHaveBeenCalledTimes(1);
    expect(linkFile).toHaveBeenCalledTimes(1);
    expect(await readdir(join(harness.home, "plans", pending.runId))).toEqual([
      "decision.json",
      "draft.json",
      "progress.json",
    ]);
  });
});

async function _tamperDecisionTemp(
  options: Readonly<{
    tempPath: string;
    backupPath?: string;
  }>,
): Promise<string> {
  const original = await readFile(options.tempPath, "utf8");
  const changed = original.replace(
    '"decision":"approved"',
    '"decision":"declined"',
  );
  expect(changed).not.toBe(original);
  expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(original));
  if (options.backupPath !== undefined) {
    await rename(options.tempPath, options.backupPath);
  }
  await writeFile(options.tempPath, changed, { mode: 0o600 });
  return changed;
}

function _afterNextScan(callback: () => Promise<void>): void {
  const scanPlanTree = workspaceHelpers.scanPlanTree;
  vi.spyOn(workspaceHelpers, "scanPlanTree").mockImplementationOnce(
    async (options) => {
      const tree = await scanPlanTree(options);
      await callback();
      return tree;
    },
  );
}

describe("decision temp integrity across publication waits", () => {
  it.each(["replacement", "in-place edit"])(
    "rejects a temp %s during the pre-link scan",
    async (kind) => {
      const harness = await createPlanHarness();
      const pending = await createPendingPlan({ scope: harness.scope });
      const runDirectory = join(harness.home, "plans", pending.runId);
      let tempPath = "";
      let changed = "";
      _afterNextScan(async () => {
        changed = await _tamperDecisionTemp({
          tempPath,
          backupPath:
            kind === "replacement"
              ? join(harness.root, "held-temp")
              : undefined,
        });
      });
      const linkFile = vi.fn(link);
      const io: PlanStoreIo = {
        link: linkFile,
        ..._createStageIo({
          onOpen: async (filePath) => {
            tempPath = filePath;
          },
        }),
      };
      await expect(
        decidePlan({
          scope: harness.scope,
          ..._createApprovalOptions(pending),
          io,
        }),
      ).rejects.toThrow(/identity|bytes|blocked/i);
      expect(linkFile).not.toHaveBeenCalled();
      expect(await pathExists(join(runDirectory, "decision.json"))).toBe(false);
      if (kind === "replacement") {
        expect(await readFile(tempPath, "utf8")).toBe(changed);
        expect(
          await pathExists(join(runDirectory, ".publication-blocked")),
        ).toBe(true);
      } else {
        expect(await pathExists(tempPath)).toBe(false);
        expect(
          (await readPlan({ scope: harness.scope, id: pending.runId })).receipt,
        ).toBeUndefined();
      }
    },
  );

  it.each(["temp", "target"])(
    "preserves the temp name when the %s is replaced after link",
    async (kind) => {
      const harness = await createPlanHarness();
      const pending = await createPendingPlan({ scope: harness.scope });
      const runDirectory = join(harness.home, "plans", pending.runId);
      let tempPath = "";
      let replacedPath = "";
      const io: PlanStoreIo = {
        link: async (source, target) => {
          await link(source, target);
          tempPath = String(source);
          replacedPath = kind === "temp" ? tempPath : String(target);
          await rename(
            replacedPath,
            join(harness.root, "held-published-inode"),
          );
          await writeFile(replacedPath, "replacement must survive", {
            mode: 0o600,
          });
        },
      };
      await expect(
        decidePlan({
          scope: harness.scope,
          ..._createApprovalOptions(pending),
          io,
        }),
      ).rejects.toThrow(/blocked/i);
      expect(await pathExists(tempPath)).toBe(true);
      expect(await readFile(replacedPath, "utf8")).toBe(
        "replacement must survive",
      );
      expect(await pathExists(join(runDirectory, ".publication-blocked"))).toBe(
        true,
      );
    },
  );
});
