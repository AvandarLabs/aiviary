import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GRADE_SCHEMA } from "../../evidence/schemas.ts";
import { loadFixture } from "../../fixtures/fixtures.ts";
import { gradeFixture, snapshotFixture } from "../innerGrade.ts";
import type { SnapshotDriver } from "../innerGrade.ts";
import {
  createDirSnapshotDriver,
  createTestContainerRunner,
  REPO_ROOT,
  stageMutableTree,
} from "./testHelpers.ts";

type ScopeVariant =
  | "buggy"
  | "reference"
  | "added"
  | "removed"
  | "chmod"
  | "symlink";

async function _applyScopeVariant(
  variant: ScopeVariant,
  containerDir: string,
  referenceBytes: Buffer,
): Promise<void> {
  const editableFile = join(containerDir, "src", "filter.js");
  if (variant === "buggy") {
    return;
  }
  await writeFile(editableFile, referenceBytes, { mode: 0o644 });
  if (variant === "reference") {
    await chmod(editableFile, 0o644);
  } else if (variant === "added") {
    await writeFile(join(containerDir, "extra.txt"), "sneaky\n", {
      mode: 0o644,
    });
  } else if (variant === "removed") {
    await unlink(join(containerDir, "README.md"));
  } else if (variant === "chmod") {
    await chmod(editableFile, 0o755);
  } else if (variant === "symlink") {
    await symlink("filter.js", join(containerDir, "src", "alias.js"));
  }
}

describe("innerGrade scope validation", () => {
  it("rejects changes outside the one editable path", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-scope-")),
    );
    const id = "inclusive-date-filter" as const;
    const fixture = await loadFixture(id, REPO_ROOT);
    const referenceBytes = await readFile(fixture.referencePath);
    const graderCalls: string[] = [];
    const runner = createTestContainerRunner({
      onInvoke: (invocation) => {
        graderCalls.push(invocation.runDir);
      },
    });
    const cases: readonly ScopeVariant[] = [
      "buggy",
      "reference",
      "added",
      "removed",
      "chmod",
      "symlink",
    ];
    const containers = new Map<string, string>();
    try {
      const scores: number[] = [];
      for (const variant of cases) {
        const containerDir = join(tempRoot, `container-${variant}`);
        const runDir = join(tempRoot, `run-${variant}`);
        await mkdir(runDir, { mode: 0o700 });
        await stageMutableTree(id, containerDir);
        await _applyScopeVariant(variant, containerDir, referenceBytes);
        const containerId = `ctr-${variant}`;
        containers.set(containerId, containerDir);
        await snapshotFixture({
          id,
          containerId,
          runDir,
          driver: createDirSnapshotDriver(containers),
          repoRoot: REPO_ROOT,
        });
        const grade = await gradeFixture({
          id,
          runDir,
          runner,
          repoRoot: REPO_ROOT,
        });
        expect(GRADE_SCHEMA.safeParse(grade).success).toBe(true);
        expect(grade.complete).toBe(true);
        scores.push(grade.timedPass ? 1 : 0);
        if (variant !== "buggy" && variant !== "reference") {
          expect(grade.reasonCodes).toContain("scope_violation");
        }
      }
      expect(scores).toEqual([0, 1, 0, 0, 0, 0]);
      expect(graderCalls).toHaveLength(2);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects hard links and unconfirmed shutdown", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-hardlink-")),
    );
    const id = "stable-dedupe" as const;
    const fixture = await loadFixture(id, REPO_ROOT);
    const referenceBytes = await readFile(fixture.referencePath);
    let containerInvocations = 0;
    const runner = createTestContainerRunner({
      onInvoke: () => {
        containerInvocations += 1;
      },
    });
    try {
      const hardlinkDir = join(tempRoot, "ctr-hardlink");
      const hardlinkRun = join(tempRoot, "run-hardlink");
      await mkdir(hardlinkRun, { mode: 0o700 });
      await stageMutableTree(id, hardlinkDir);
      await writeFile(join(hardlinkDir, "src", "dedupe.js"), referenceBytes, {
        mode: 0o644,
      });
      await link(
        join(hardlinkDir, "src", "dedupe.js"),
        join(tempRoot, "outside-hardlink.js"),
      );
      const map = new Map([["ctr-hardlink", hardlinkDir]]);
      await snapshotFixture({
        id,
        containerId: "ctr-hardlink",
        runDir: hardlinkRun,
        driver: createDirSnapshotDriver(map),
        repoRoot: REPO_ROOT,
      });
      const hardlinkGrade = await gradeFixture({
        id,
        runDir: hardlinkRun,
        runner,
        repoRoot: REPO_ROOT,
      });
      expect(hardlinkGrade.complete).toBe(true);
      expect(hardlinkGrade.timedPass).toBe(false);
      expect(hardlinkGrade.reasonCodes).toContain("scope_violation");
      expect(containerInvocations).toBe(0);

      const unstoppedRun = join(tempRoot, "run-unstopped");
      await mkdir(unstoppedRun, { mode: 0o700 });
      await expect(
        snapshotFixture({
          id,
          containerId: "ctr-hardlink",
          runDir: unstoppedRun,
          driver: createDirSnapshotDriver(map, {
            confirmStoppedError: new Error("stop_unconfirmed"),
          }),
          repoRoot: REPO_ROOT,
        }),
      ).rejects.toThrow(/stop_unconfirmed/);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("rejects path traversal and special files without executing submission", async () => {
    const tempRoot = await realpath(
      await mkdtemp(join(tmpdir(), "inner-grade-special-")),
    );
    const id = "stable-dedupe" as const;
    const fixture = await loadFixture(id, REPO_ROOT);
    const referenceBytes = await readFile(fixture.referencePath);
    let containerInvocations = 0;
    const runner = createTestContainerRunner({
      onInvoke: () => {
        containerInvocations += 1;
      },
    });
    try {
      const traversalRun = join(tempRoot, "run-traversal");
      await mkdir(traversalRun, { mode: 0o700 });
      const traversalDriver: SnapshotDriver = {
        confirmStopped: async () => {},
        inspectContainerTree: async () => {
          return {
            entries: [
              {
                path: "../escape.js",
                type: "file",
                mode: 0o644,
                nlink: 1,
                dev: 1,
                ino: 99,
                bytes: 4,
                sha256: "a".repeat(64),
              },
            ],
            allowedFileBytes: referenceBytes,
          };
        },
      };
      await snapshotFixture({
        id,
        containerId: "ctr-traversal",
        runDir: traversalRun,
        driver: traversalDriver,
        repoRoot: REPO_ROOT,
      });
      const traversalGrade = await gradeFixture({
        id,
        runDir: traversalRun,
        runner,
        repoRoot: REPO_ROOT,
      });
      expect(traversalGrade.complete).toBe(true);
      expect(traversalGrade.timedPass).toBe(false);
      expect(traversalGrade.reasonCodes).toContain("scope_violation");

      const fifoRun = join(tempRoot, "run-fifo");
      await mkdir(fifoRun, { mode: 0o700 });
      const fifoDriver: SnapshotDriver = {
        confirmStopped: async () => {},
        inspectContainerTree: async () => {
          return {
            entries: [
              {
                path: "src/pipe",
                type: "fifo",
                mode: 0o644,
                nlink: 1,
                dev: 1,
                ino: 100,
              },
            ],
            allowedFileBytes: undefined,
          };
        },
      };
      await snapshotFixture({
        id,
        containerId: "ctr-fifo",
        runDir: fifoRun,
        driver: fifoDriver,
        repoRoot: REPO_ROOT,
      });
      const fifoGrade = await gradeFixture({
        id,
        runDir: fifoRun,
        runner,
        repoRoot: REPO_ROOT,
      });
      expect(fifoGrade.complete).toBe(true);
      expect(fifoGrade.timedPass).toBe(false);
      expect(fifoGrade.reasonCodes).toContain("scope_violation");
      expect(containerInvocations).toBe(0);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
