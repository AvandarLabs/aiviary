import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildGradingContainerArgv,
  CONTAINER_TREE_INSPECT_SCRIPT,
  gradeFixture,
  runInnerChecker,
  snapshotFixture,
} from "../innerGrade.ts";
import {
  createDirSnapshotDriver,
  createTestContainerRunner,
  REPO_ROOT,
  stageMutableTree,
} from "./testHelpers.ts";

describe("innerGrade nodeBinDirHost validation and EACCES handling", () => {
  it("rejects colon-bearing or symlinked nodeBinDirHost and catches runner errors", async () => {
    expect(() => {
      return buildGradingContainerArgv({
        imageDigest: `node@sha256:${"a".repeat(64)}`,
        workDirHost: "/tmp/example-work",
        nodePathInContainer: "/opt/m2/bin/node",
        nodeBinDirHost: "/tmp/bad:colon/bin",
      });
    }).toThrow(/nodeBinDirHost|colon/i);

    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-nodebin-")),
    );
    try {
      const realNodeDir = join(tempRoot, "real-node-bin");
      await mkdir(realNodeDir, { mode: 0o755 });
      const linkedNodeDir = join(tempRoot, "linked-node-bin");
      await symlink(realNodeDir, linkedNodeDir);
      const validSnapRun = join(tempRoot, "run-stable-dedupe");
      await expect(
        gradeFixture({
          id: "stable-dedupe",
          runDir: validSnapRun,
          imageDigest: `node@sha256:${"a".repeat(64)}`,
          nodeBinDirHost: linkedNodeDir,
          repoRoot: REPO_ROOT,
        }),
      ).rejects.toThrow(/symlink|canonical/i);

      const symlinkNodeCheck = await runInnerChecker({
        argv: [],
        env: {
          SMEVALS_RUN_DIR: validSnapRun,
          SMEVALS_TASK: "stable-dedupe",
          SMEVALS_TASK_FIXTURE: "stable-dedupe",
          MAGPIE_INNER_GRADER_IMAGE: `node@sha256:${"a".repeat(64)}`,
          MAGPIE_STAGED_NODE: linkedNodeDir,
        },
        repoRoot: REPO_ROOT,
      });
      expect(symlinkNodeCheck).toEqual({
        exitCode: 2,
        payload: {
          metrics: { complete: false, scope_valid: false, timed_out: false },
          tags: ["grader_failed"],
        },
      });

      const throwRun = join(tempRoot, "run-throw-runner");
      const throwContainer = join(tempRoot, "ctr-throw-runner");
      await mkdir(throwRun, { mode: 0o700 });
      await stageMutableTree("inclusive-date-filter", throwContainer);
      await snapshotFixture({
        id: "inclusive-date-filter",
        containerId: "ctr-throw-runner",
        runDir: throwRun,
        driver: createDirSnapshotDriver(
          new Map([["ctr-throw-runner", throwContainer]]),
        ),
        repoRoot: REPO_ROOT,
      });
      const caughtRunnerError = await runInnerChecker({
        argv: [],
        env: {
          SMEVALS_RUN_DIR: throwRun,
          SMEVALS_TASK: "inclusive-date-filter",
          SMEVALS_TASK_FIXTURE: "inclusive-date-filter",
        },
        runner: async () => {
          throw new Error("unexpected grader runner boom");
        },
        repoRoot: REPO_ROOT,
      });
      expect(caughtRunnerError).toEqual({
        exitCode: 2,
        payload: {
          metrics: { complete: false, scope_valid: false, timed_out: false },
          tags: ["grader_failed"],
        },
      });
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("handles EACCES on unreadable files and non-searchable dirs cleanly", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-perm-")),
    );
    try {
      const unreadableContainer = join(tempRoot, "ctr-unreadable");
      const unreadableRun = join(tempRoot, "run-unreadable");
      const unreadableFile = join(unreadableContainer, "src", "filter.js");
      await mkdir(unreadableRun, { mode: 0o700 });
      await stageMutableTree("inclusive-date-filter", unreadableContainer);
      await chmod(unreadableFile, 0o000);
      try {
        const inspectOut = execFileSync(
          process.execPath,
          [
            "-e",
            CONTAINER_TREE_INSPECT_SCRIPT,
            unreadableContainer,
            "src/filter.js",
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
        const parsedInspect = JSON.parse(inspectOut) as {
          entries: Array<{ path: string; mode: number; sha256?: string }>;
          allowedFileBase64: string | null;
        };
        const filterEntry = parsedInspect.entries.find((entry) => {
          return entry.path === "src/filter.js";
        });
        expect(filterEntry?.mode).toBe(0o000);
        expect(filterEntry?.sha256).toBeUndefined();
        expect(parsedInspect.allowedFileBase64).toBeNull();

        await snapshotFixture({
          id: "inclusive-date-filter",
          containerId: "ctr-unreadable",
          runDir: unreadableRun,
          driver: createDirSnapshotDriver(
            new Map([["ctr-unreadable", unreadableContainer]]),
          ),
          repoRoot: REPO_ROOT,
        });
        const unreadableGrade = await gradeFixture({
          id: "inclusive-date-filter",
          runDir: unreadableRun,
          runner: createTestContainerRunner(),
          repoRoot: REPO_ROOT,
        });
        expect(unreadableGrade.complete).toBe(true);
        expect(unreadableGrade.outcome).toBe("fail");
        expect(unreadableGrade.reasonCodes).toContain("scope_violation");
      } finally {
        await chmod(unreadableFile, 0o644).catch(() => {});
      }

      const unsearchableContainer = join(tempRoot, "ctr-unsearchable-dir");
      const unsearchableRun = join(tempRoot, "run-unsearchable-dir");
      const unsearchableSrc = join(unsearchableContainer, "src");
      await mkdir(unsearchableRun, { mode: 0o700 });
      await stageMutableTree("inclusive-date-filter", unsearchableContainer);
      await chmod(unsearchableSrc, 0o444);
      try {
        const inspectOut = execFileSync(
          process.execPath,
          [
            "-e",
            CONTAINER_TREE_INSPECT_SCRIPT,
            unsearchableContainer,
            "src/filter.js",
          ],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
        const parsedInspect = JSON.parse(inspectOut) as {
          entries: Array<{
            path: string;
            type: string;
            mode: number;
            nlink: number;
          }>;
          allowedFileBase64: string | null;
        };
        expect(
          parsedInspect.entries.find((entry) => {
            return entry.path === "src/filter.js";
          }),
        ).toEqual({
          path: "src/filter.js",
          type: "other",
          mode: 0,
          nlink: 0,
        });
        expect(parsedInspect.allowedFileBase64).toBeNull();

        await snapshotFixture({
          id: "inclusive-date-filter",
          containerId: "ctr-unsearchable-dir",
          runDir: unsearchableRun,
          driver: createDirSnapshotDriver(
            new Map([["ctr-unsearchable-dir", unsearchableContainer]]),
          ),
          repoRoot: REPO_ROOT,
        });
        const unsearchableGrade = await gradeFixture({
          id: "inclusive-date-filter",
          runDir: unsearchableRun,
          runner: createTestContainerRunner(),
          repoRoot: REPO_ROOT,
        });
        expect(unsearchableGrade.complete).toBe(true);
        expect(unsearchableGrade.outcome).toBe("fail");
        expect(unsearchableGrade.reasonCodes).toContain("scope_violation");
      } finally {
        await chmod(unsearchableSrc, 0o755).catch(() => {});
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
